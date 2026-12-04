import { constants } from "node:fs";
import { open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import type { AxonPaths } from "../../product/paths.ts";
import { atomicJson, privateDirectory } from "../../sessions/files.ts";

/** Owner heartbeats arrive every few seconds; older records belong to an exited owner. */
export const HEARTBEAT_INTERVAL_MS = 5_000;
export const OWNER_STALE_AFTER_MS = 20_000;
const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RECORD_LIMIT_BYTES = 64 * 1024;
const RESULT_LIMIT_BYTES = 16 * 1024 * 1024;
const REQUEST_LIMIT_BYTES = 2 * 1024 * 1024;

export type RunRecordState = "starting" | "running" | "finished";
export interface RunRecord {
  readonly schemaVersion: 1;
  /** Axon's management handle; engine run IDs are recorded separately. */
  readonly id: string;
  readonly targetType: "agent" | "workflow";
  readonly name: string;
  /** Project the run belongs to; management commands require the same project. */
  readonly cwd: string;
  readonly uid: number | null;
  /** Pi session that owns the engine run, reused by retry and resume. */
  readonly sessionId: string;
  readonly mode: "run" | "retry" | "resume";
  readonly background: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly state: RunRecordState;
  readonly ownerPid?: number;
  readonly engineRunId?: string;
  readonly definitionHash?: string;
  readonly outcome?: string;
  readonly retryOf?: string;
  readonly resumeOf?: string;
}

export function isRunId(value: string): boolean {
  return RUN_ID_PATTERN.test(value);
}

export function runsDirectory(paths: AxonPaths): string {
  return join(paths.home, "custom-runs");
}

export function runDirectory(paths: AxonPaths, id: string): string {
  if (!isRunId(id)) throw new Error("Invalid run ID");
  return join(runsDirectory(paths), id);
}

async function readPrivateJson(path: string, limit: number): Promise<unknown> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw new Error("Could not safely read run state");
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit || (process.getuid && info.uid !== process.getuid())) {
      throw new Error("Unsafe run state file");
    }
    return JSON.parse(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

function isRecord(value: unknown): value is RunRecord {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record["schemaVersion"] === 1 &&
    typeof record["id"] === "string" &&
    isRunId(record["id"]) &&
    (record["targetType"] === "agent" || record["targetType"] === "workflow") &&
    typeof record["name"] === "string" &&
    typeof record["cwd"] === "string" &&
    typeof record["sessionId"] === "string" &&
    ["starting", "running", "finished"].includes(record["state"] as string) &&
    typeof record["createdAt"] === "number" &&
    typeof record["updatedAt"] === "number"
  );
}

export async function writeRunRecord(paths: AxonPaths, record: RunRecord): Promise<void> {
  await privateDirectory(runsDirectory(paths));
  await atomicJson(join(runDirectory(paths, record.id), "record.json"), record);
}

export async function readRunRecord(paths: AxonPaths, id: string): Promise<RunRecord | undefined> {
  if (!isRunId(id)) return undefined;
  const value = await readPrivateJson(
    join(runDirectory(paths, id), "record.json"),
    RECORD_LIMIT_BYTES,
  );
  return isRecord(value) && value.id === id ? value : undefined;
}

export async function writeRunResult(
  paths: AxonPaths,
  id: string,
  envelope: unknown,
): Promise<void> {
  await atomicJson(join(runDirectory(paths, id), "result.json"), envelope);
}

export async function readRunResult(
  paths: AxonPaths,
  id: string,
): Promise<Record<string, unknown> | undefined> {
  const value = await readPrivateJson(
    join(runDirectory(paths, id), "result.json"),
    RESULT_LIMIT_BYTES,
  );
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Background requests carry task text, so the owner removes them as soon as it reads them. */
export async function writeRunRequest(
  paths: AxonPaths,
  id: string,
  request: unknown,
): Promise<void> {
  await atomicJson(join(runDirectory(paths, id), "request.json"), request);
}

export async function takeRunRequest(paths: AxonPaths, id: string): Promise<unknown> {
  const path = join(runDirectory(paths, id), "request.json");
  try {
    return await readPrivateJson(path, REQUEST_LIMIT_BYTES);
  } finally {
    await rm(path, { force: true });
  }
}

export async function listRunRecords(paths: AxonPaths): Promise<RunRecord[]> {
  let names: string[];
  try {
    names = await readdir(runsDirectory(paths));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  const records = await Promise.all(
    names.filter(isRunId).map((name) => readRunRecord(paths, name).catch(() => undefined)),
  );
  return records
    .filter((record): record is RunRecord => record !== undefined)
    .sort((left, right) => right.createdAt - left.createdAt);
}

/** Accept the Axon run ID or the engine run ID reported in result envelopes. */
export async function resolveRunRecord(
  paths: AxonPaths,
  reference: string,
): Promise<RunRecord | undefined> {
  const direct = await readRunRecord(paths, reference);
  if (direct) return direct;
  return (await listRunRecords(paths)).find((record) => record.engineRunId === reference);
}

export function ownerLiveness(
  record: RunRecord,
  now = Date.now(),
): "finished" | "alive" | "exited" {
  if (record.state === "finished") return "finished";
  if (record.ownerPid === undefined || now - record.updatedAt > OWNER_STALE_AFTER_MS)
    return "exited";
  try {
    process.kill(record.ownerPid, 0);
    return "alive";
  } catch {
    return "exited";
  }
}
