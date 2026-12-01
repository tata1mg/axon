import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

export const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const PROCESS_DIRECTORY = /^pid_(\d+)$/;
const PRELOAD_FILE = /^[0-9a-f]{64}\.cjs$/;

export interface LogPruneOptions {
  readonly now?: number;
  readonly maxAgeMs?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
}

export interface LogPruneResult {
  readonly removed: readonly string[];
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the PID exists but belongs to another user.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

/**
 * Removes per-process log directories and runtime preloads that have not been written for the
 * retention period. Directories of live processes are kept regardless of age, because a
 * long-running session appends to its log without updating the directory timestamp.
 */
export async function pruneExpiredLogs(
  logsDirectory: string,
  options: LogPruneOptions = {},
): Promise<LogPruneResult> {
  const cutoff = (options.now ?? Date.now()) - (options.maxAgeMs ?? LOG_RETENTION_MS);
  const alive = options.isProcessAlive ?? isProcessAlive;
  const removed: string[] = [];

  for (const name of await listEntries(logsDirectory)) {
    const match = PROCESS_DIRECTORY.exec(name);
    if (match === null) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || alive(pid)) continue;
    const path = join(logsDirectory, name);
    if (!(await isOwnedEntry(path, "directory"))) continue;
    const lastWrite = await newestModification([
      path,
      join(path, "debug.log"),
      join(path, "debug.log.1"),
    ]);
    if (lastWrite >= cutoff) continue;
    await rm(path, { recursive: true, force: true });
    removed.push(path);
  }

  // The launcher refreshes the active preload's timestamp each time it hands it to Pi.
  const runtimeDirectory = join(logsDirectory, "runtime");
  for (const name of await listEntries(runtimeDirectory)) {
    if (!PRELOAD_FILE.test(name)) continue;
    const path = join(runtimeDirectory, name);
    if (!(await isOwnedEntry(path, "file"))) continue;
    if ((await newestModification([path])) >= cutoff) continue;
    await rm(path, { force: true });
    removed.push(path);
  }

  return { removed };
}

async function listEntries(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

async function isOwnedEntry(path: string, kind: "directory" | "file"): Promise<boolean> {
  try {
    // lstat: never follow a symlink out of the logs directory.
    const status = await lstat(path);
    const kindMatches = kind === "directory" ? status.isDirectory() : status.isFile();
    return kindMatches && (process.getuid === undefined || status.uid === process.getuid());
  } catch {
    return false;
  }
}

async function newestModification(paths: readonly string[]): Promise<number> {
  let newest = 0;
  for (const path of paths) {
    try {
      newest = Math.max(newest, (await lstat(path)).mtimeMs);
    } catch {}
  }
  return newest;
}
