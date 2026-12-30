import { randomUUID } from "node:crypto";
import { closeSync, constants, openSync } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

import { withAxonSafehouseSession } from "../../axon-safehouse/session.ts";
import { BUILD_INFO } from "../../build-info.ts";
import { createPiAdapter } from "../../harnesses/pi/adapter.ts";
import { managedPiDirectory, resolveConfiguredPiVersion } from "../../harnesses/pi/installation.ts";
import { isPiOffline } from "../../harnesses/pi/setup/packages/invocation.ts";
import { resolveHarnessRegistration } from "../../harnesses/registry.ts";
import type { AxonSafehouseSession, LaunchContext, LaunchSpec } from "../../launcher/contracts.ts";
import { isTrue } from "../../launcher/debug-preview.ts";
import { LauncherError } from "../../launcher/errors.ts";
import { resolveCommandOnPath } from "../../launcher/executable.ts";
import { LAUNCHER_EXIT_STATUS } from "../../launcher/exit-status.ts";
import { type AxonPaths, resolveAxonPaths } from "../../product/paths.ts";
import { ensureAuthenticatedSession } from "../auth/ensure-session.ts";
import {
  HEARTBEAT_INTERVAL_MS,
  listRunRecords,
  ownerLiveness,
  type RunRecord,
  readRunRecord,
  readRunResult,
  resolveRunRecord,
  runDirectory,
  takeRunRequest,
  writeRunRecord,
  writeRunRequest,
  writeRunResult,
} from "./custom-run-registry.ts";

const MAX_TASK_BYTES = 64 * 1024;
const MAX_BUDGET_BYTES = 128 * 1024;
const MAX_CONTEXT_FILE_BYTES = 64 * 1024;
const MAX_CONTEXT_TOTAL_BYTES = 256 * 1024;
const MAX_CONTEXT_FILES = 16;
const MAX_SCHEMA_BYTES = 64 * 1024;
const MAX_INPUT_BYTES = 256 * 1024;
const NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const TOOL_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
const MODEL_PATTERN = /^[^\s/:]+\/[^\s:]+$/;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];
const BOOLEAN_FLAGS = new Set([
  "--yes",
  "--dry-run",
  "--help",
  "--task-stdin",
  "--background",
  "--allow-host-steps",
  "--confirm-budget",
]);
const VALUE_FLAGS = new Set([
  "--task",
  "--task-file",
  "--cwd",
  "--output",
  "--timeout",
  "--agent-timeout",
  "--agent-retries",
  "--concurrency",
  "--budget-file",
  "--model",
  "--thinking",
  "--tools",
  "--exclude-tools",
  "--output-schema-file",
  "--input-json",
  "--input-file",
]);
const REPEATABLE_FLAGS = new Set([
  "--agent-model",
  "--agent-thinking",
  "--agent-tools",
  "--context-file",
]);
const AGENT_ONLY_FLAGS = ["--model", "--thinking", "--tools", "--exclude-tools"];
const WORKFLOW_ONLY_FLAGS = [
  "--concurrency",
  "--budget-file",
  "--agent-model",
  "--agent-thinking",
  "--agent-tools",
  "--input-json",
  "--input-file",
  "--allow-host-steps",
];

export type RunBudget = Record<string, { soft?: number; hard?: number }>;
export interface AgentOverrideRequest {
  readonly model?: string;
  readonly thinking?: string;
  readonly tools?: readonly string[];
}
export interface ContextFile {
  /** Display path relative to the invocation directory. */
  readonly path: string;
  readonly content: string;
}
export interface CustomRunRequest {
  readonly targetType: "agent" | "workflow";
  readonly name: string;
  readonly cwd: string;
  readonly task: string;
  readonly output: "text" | "json" | "jsonl";
  readonly dryRun: boolean;
  readonly timeoutMs?: number;
  /** Launcher-owned wall deadline; never accepted as a CLI option. */
  readonly deadlineAt?: number;
  readonly agentTimeoutMs?: number;
  readonly agentRetries: number;
  readonly concurrency?: number;
  readonly budget?: RunBudget;
  readonly mode?: "run" | "retry" | "resume";
  readonly background?: boolean;
  /** Consent for script and tool steps listed by --dry-run; never a command approval. */
  readonly allowHostSteps?: boolean;
  readonly model?: string;
  readonly thinking?: string;
  readonly tools?: readonly string[];
  readonly excludeTools?: readonly string[];
  readonly agentOverrides?: Readonly<Record<string, AgentOverrideRequest>>;
  readonly contextFiles?: readonly ContextFile[];
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly inputs?: Readonly<Record<string, unknown>>;
  /** Launcher-assigned Pi session; recovery reopens the original one. */
  readonly sessionId?: string;
  readonly engineRunId?: string;
  readonly expectedDefinitionHash?: string;
  /** The user's --confirm-budget for this resume's budget patch; never implied by --yes. */
  readonly budgetConfirmed?: boolean;
}

export const CUSTOM_RUN_HELP = `Usage: axon pi run <subagent|workflow> <name> ["task"] [options]
       axon pi workflow <list|status|stop|retry|resume> [run-id] [options]

Exactly one task source: positional text, --task <text>, --task-file <path>, or --task-stdin.
Options: --cwd <directory>, --yes, --dry-run, --output <text|json|jsonl>, --background,
         --timeout <duration>, --agent-timeout <duration>, --agent-retries <count>,
         --context-file <path> (repeatable), --output-schema-file <path>, --help.
Subagent only: --model <provider/model>, --thinking <level>, --tools <a,b>, --exclude-tools <a,b>.
Custom subagents run independently; custom workflows can reuse the same saved subagents.
Workflow only: --concurrency <1-16>, --budget-file <path>, --input-json <json> | --input-file <path>,
         --agent-model <agent>=<provider/model>, --agent-thinking <agent>=<level>,
         --agent-tools <agent>=<a,b> (repeatable), --allow-host-steps.
Overrides only narrow saved tools or select available models; they never widen permissions.
--allow-host-steps consents to the workflow's script and tool steps shown by --dry-run; the
terminal policy still blocks or requires approval for each command.
Management: list (this project), status <id>, stop <id>, retry <id> --yes,
         resume <id> --yes [--budget-file <path> --confirm-budget].
Durations: positive integers followed by ms, s, m, or h. Paths resolve from your invocation directory.
--yes consents to launch only; it never approves tools, checkpoints, budgets, or permissions.
Dry-run validates the plan without task work, model calls, or setup scripts; runtime/auth checks require online access.
Exit codes: 0 success/dry-run; 1 failed; 2 approval blocked; 3 budget exhausted;
4 partial/recovery; 120 usage; 121-125 launcher/setup; 124 timeout; 130 SIGINT; 143 SIGTERM; 129 SIGHUP.
Cancellation does not roll back completed side effects. Retries can repeat side effects.`;

function usage(message: string): never {
  throw new LauncherError(message, LAUNCHER_EXIT_STATUS.usage);
}

export function parseDuration(value: string): number {
  const match = /^([1-9]\d*)(ms|s|m|h)$/.exec(value);
  if (!match) return usage("Durations must be positive integers with ms, s, m, or h.");
  const multiplier = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2] ?? ""];
  const duration = Number(match[1]) * (multiplier ?? 0);
  if (!Number.isSafeInteger(duration) || duration <= 0 || duration > 2_147_483_647) {
    return usage("Duration exceeds the supported timer range.");
  }
  return duration;
}

function integer(value: string, minimum: number, maximum: number, flag: string): number {
  const parsed = Number(value);
  if (
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(parsed) ||
    parsed < minimum ||
    parsed > maximum
  ) {
    return usage(`${flag} must be an integer between ${minimum} and ${maximum}.`);
  }
  return parsed;
}

export function validateRunBudget(value: unknown): RunBudget {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return usage("Budget must be a JSON object.");
  for (const [dimension, limits] of Object.entries(value)) {
    if (
      !["tokens", "costUsd", "durationMs", "agentLaunches"].includes(dimension) ||
      !limits ||
      typeof limits !== "object" ||
      Array.isArray(limits) ||
      Object.keys(limits).length === 0
    ) {
      return usage("Budget contains an unknown dimension or invalid limits.");
    }
    for (const [kind, limit] of Object.entries(limits)) {
      if (
        !["soft", "hard"].includes(kind) ||
        typeof limit !== "number" ||
        !Number.isFinite(limit) ||
        limit < 0 ||
        (dimension !== "costUsd" && !Number.isSafeInteger(limit))
      ) {
        return usage(
          "Budget limits must be non-negative finite numbers (whole numbers except costUsd).",
        );
      }
    }
    const { soft, hard } = limits as { soft?: number; hard?: number };
    if (soft !== undefined && hard !== undefined && soft >= hard)
      return usage("Budget soft limits must be below hard limits.");
  }
  return value as RunBudget;
}

export async function readBoundedUtf8(
  input: AsyncIterable<Uint8Array>,
  maximumBytes: number,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of input) {
    total += chunk.byteLength;
    if (total > maximumBytes) return usage(`Input exceeds ${maximumBytes} UTF-8 bytes.`);
    chunks.push(chunk);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return usage("Input must be valid UTF-8.");
  }
}

async function textFile(path: string, limit: number): Promise<string> {
  // Nonblocking regular-file reads avoid hanging forever on FIFOs/devices.
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit)
      return usage("Input must be a bounded regular UTF-8 file.");
    return await readBoundedUtf8(handle.createReadStream({ autoClose: false }), limit);
  } finally {
    await handle.close();
  }
}

function jsonObject(text: string, label: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return usage(`${label} must contain valid JSON.`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    return usage(`${label} must be a JSON object.`);
  return value as Record<string, unknown>;
}

function toolList(value: string, flag: string): string[] {
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.some((name) => !TOOL_PATTERN.test(name)) || new Set(names).size !== names.length) {
    return usage(`${flag} takes distinct exact tool names separated by commas.`);
  }
  return names;
}

function checkModel(value: string, flag: string): string {
  if (!MODEL_PATTERN.test(value))
    return usage(`${flag} takes provider/model; set thinking with its own flag.`);
  return value;
}

function checkThinking(value: string, flag: string): string {
  if (!THINKING_LEVELS.includes(value))
    return usage(`${flag} must be one of ${THINKING_LEVELS.join(", ")}.`);
  return value;
}

function agentAssignment(value: string, flag: string): [string, string] {
  const index = value.indexOf("=");
  const agent = value.slice(0, index);
  if (index <= 0 || !NAME_PATTERN.test(agent)) return usage(`${flag} takes <agent>=<value>.`);
  return [agent, value.slice(index + 1)];
}

interface ParsedFlags {
  readonly flags: Map<string, string | true>;
  readonly repeated: Map<string, string[]>;
  readonly positional: string[];
}

function parseFlags(tokens: readonly string[]): ParsedFlags {
  const flags = new Map<string, string | true>();
  const repeated = new Map<string, string[]>();
  const positional: string[] = [];
  let literal = false;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] as string;
    if (!literal && token === "--") {
      literal = true;
      continue;
    }
    if (!literal && token.startsWith("-")) {
      if (!BOOLEAN_FLAGS.has(token) && !VALUE_FLAGS.has(token) && !REPEATABLE_FLAGS.has(token)) {
        return usage("Unknown or unsupported run option.");
      }
      if (flags.has(token)) return usage(`Duplicate option ${token}.`);
      if (BOOLEAN_FLAGS.has(token)) {
        flags.set(token, true);
        continue;
      }
      const value = tokens[++index];
      if (value === undefined || (value.startsWith("--") && token !== "--task"))
        return usage(`Missing value for ${token}.`);
      if (REPEATABLE_FLAGS.has(token)) repeated.set(token, [...(repeated.get(token) ?? []), value]);
      else flags.set(token, value);
    } else positional.push(token);
  }
  return { flags, repeated, positional };
}

async function effectiveDirectory(
  invocationDirectory: string,
  value: string | true | undefined,
): Promise<string> {
  const cwd = await realpath(resolve(invocationDirectory, typeof value === "string" ? value : "."));
  if (!(await stat(cwd)).isDirectory()) return usage("--cwd must be an existing directory.");
  return cwd;
}

async function contextFiles(
  paths: readonly string[],
  invocationDirectory: string,
): Promise<ContextFile[]> {
  if (paths.length > MAX_CONTEXT_FILES)
    return usage(`At most ${MAX_CONTEXT_FILES} --context-file options are supported.`);
  let total = 0;
  const files: ContextFile[] = [];
  for (const path of paths) {
    const absolute = resolve(invocationDirectory, path);
    const content = await textFile(absolute, MAX_CONTEXT_FILE_BYTES);
    total += Buffer.byteLength(content, "utf8");
    if (total > MAX_CONTEXT_TOTAL_BYTES)
      return usage(`Context files exceed ${MAX_CONTEXT_TOTAL_BYTES} UTF-8 bytes in total.`);
    const display = relative(invocationDirectory, absolute);
    files.push({
      path: display && !display.startsWith("..") && !isAbsolute(display) ? display : absolute,
      content,
    });
  }
  return files;
}

export async function parseCustomRunArguments(
  args: readonly string[],
  invocationDirectory = process.cwd(),
  stdin: AsyncIterable<Uint8Array> = process.stdin,
): Promise<CustomRunRequest | undefined> {
  if (args.length === 1 && args[0] === "--help") return;
  const [target, name, ...tokens] = args;
  // Preserve persisted run identities and accept the former CLI spelling as an alias.
  const targetType = target === "subagent" ? "agent" : target;
  if (targetType !== "agent" && targetType !== "workflow")
    return usage("Choose run subagent or run workflow.");
  if (name === "--help" && tokens.length === 0) return;
  if (!name || name.length > 64 || !NAME_PATTERN.test(name))
    return usage("Provide a valid saved name, not a path.");
  const { flags, repeated, positional } = parseFlags(tokens);
  if (flags.has("--confirm-budget"))
    return usage("--confirm-budget applies only to axon pi workflow resume.");
  if (positional.length > 1) return usage("Quote the task as one positional argument.");
  const used = (flag: string): boolean => flags.has(flag) || repeated.has(flag);
  if (targetType === "agent") {
    const misplaced = WORKFLOW_ONLY_FLAGS.find(used);
    if (misplaced) return usage(`${misplaced} applies only to workflows.`);
  } else {
    const misplaced = AGENT_ONLY_FLAGS.find(used);
    if (misplaced)
      return usage(
        `${misplaced} applies only to single agents; use --agent-${misplaced.slice(2).replace("exclude-", "")} for workflows.`,
      );
  }
  const output = flags.get("--output") ?? "text";
  if (output !== "text" && output !== "json" && output !== "jsonl")
    return usage("--output must be text, json, or jsonl.");
  if (flags.has("--help")) return;
  const positionalTask = positional[0];
  const sourceCount =
    Number(positionalTask !== undefined) +
    ["--task", "--task-file", "--task-stdin"].filter((flag) => flags.has(flag)).length;
  if (sourceCount !== 1)
    return usage("Provide exactly one explicit task source; stdin is never read implicitly.");
  const dryRun = flags.has("--dry-run");
  const background = flags.has("--background");
  if (!dryRun && !flags.has("--yes"))
    return usage("Execution requires --yes (launch consent only).");
  if (background && dryRun)
    return usage("--background starts a run; it cannot be combined with --dry-run.");
  if (flags.has("--input-json") && flags.has("--input-file"))
    return usage("Use either --input-json or --input-file.");
  const cwd = await effectiveDirectory(invocationDirectory, flags.get("--cwd"));
  const timeoutMs = flags.has("--timeout")
    ? parseDuration(flags.get("--timeout") as string)
    : undefined;
  const agentTimeoutMs = flags.has("--agent-timeout")
    ? parseDuration(flags.get("--agent-timeout") as string)
    : undefined;
  const agentRetries = integer(
    (flags.get("--agent-retries") as string) ?? "0",
    0,
    Number.MAX_SAFE_INTEGER,
    "--agent-retries",
  );
  const concurrency = flags.has("--concurrency")
    ? integer(flags.get("--concurrency") as string, 1, 16, "--concurrency")
    : undefined;
  let budget: RunBudget | undefined;
  if (flags.has("--budget-file")) {
    const content = await textFile(
      resolve(invocationDirectory, flags.get("--budget-file") as string),
      MAX_BUDGET_BYTES,
    );
    budget = validateRunBudget(jsonObject(content, "Budget file"));
  }
  const model = flags.has("--model")
    ? checkModel(flags.get("--model") as string, "--model")
    : undefined;
  const thinking = flags.has("--thinking")
    ? checkThinking(flags.get("--thinking") as string, "--thinking")
    : undefined;
  const tools = flags.has("--tools")
    ? toolList(flags.get("--tools") as string, "--tools")
    : undefined;
  const excludeTools = flags.has("--exclude-tools")
    ? toolList(flags.get("--exclude-tools") as string, "--exclude-tools")
    : undefined;
  if (excludeTools && excludeTools.length === 0)
    return usage("--exclude-tools needs at least one tool name.");
  const agentOverrides: Record<string, { model?: string; thinking?: string; tools?: string[] }> =
    {};
  const assign = (
    flag: string,
    key: "model" | "thinking" | "tools",
    parse: (value: string) => string | string[],
  ): void => {
    for (const value of repeated.get(flag) ?? []) {
      const [agent, raw] = agentAssignment(value, flag);
      const override = agentOverrides[agent] ?? {};
      agentOverrides[agent] = override;
      if (override[key] !== undefined) usage(`${flag} names ${agent} more than once.`);
      Object.assign(override, { [key]: parse(raw) });
    }
  };
  assign("--agent-model", "model", (value) => checkModel(value, "--agent-model"));
  assign("--agent-thinking", "thinking", (value) => checkThinking(value, "--agent-thinking"));
  assign("--agent-tools", "tools", (value) => toolList(value, "--agent-tools"));
  const context = await contextFiles(repeated.get("--context-file") ?? [], invocationDirectory);
  let outputSchema: Record<string, unknown> | undefined;
  if (flags.has("--output-schema-file")) {
    const content = await textFile(
      resolve(invocationDirectory, flags.get("--output-schema-file") as string),
      MAX_SCHEMA_BYTES,
    );
    outputSchema = jsonObject(content, "Output schema file");
  }
  let inputs: Record<string, unknown> | undefined;
  if (flags.has("--input-json")) {
    const text = flags.get("--input-json") as string;
    if (Buffer.byteLength(text, "utf8") > MAX_INPUT_BYTES)
      return usage(`--input-json exceeds ${MAX_INPUT_BYTES} UTF-8 bytes.`);
    inputs = jsonObject(text, "--input-json");
  } else if (flags.has("--input-file")) {
    inputs = jsonObject(
      await textFile(
        resolve(invocationDirectory, flags.get("--input-file") as string),
        MAX_INPUT_BYTES,
      ),
      "Input file",
    );
  }
  const task =
    positionalTask ??
    (flags.get("--task") as string | undefined) ??
    (flags.has("--task-file")
      ? await textFile(
          resolve(invocationDirectory, flags.get("--task-file") as string),
          MAX_TASK_BYTES,
        )
      : await readBoundedUtf8(stdin, MAX_TASK_BYTES));
  if (!task.trim() || Buffer.byteLength(task, "utf8") > MAX_TASK_BYTES || !task.isWellFormed()) {
    return usage("Task must be non-empty valid UTF-8 and at most 64 KiB.");
  }
  return {
    targetType,
    name,
    cwd,
    task,
    output,
    dryRun,
    agentRetries,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(agentTimeoutMs === undefined ? {} : { agentTimeoutMs }),
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(budget === undefined ? {} : { budget }),
    ...(background ? { background } : {}),
    ...(flags.has("--allow-host-steps") ? { allowHostSteps: true } : {}),
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(tools === undefined ? {} : { tools }),
    ...(excludeTools === undefined ? {} : { excludeTools }),
    ...(Object.keys(agentOverrides).length ? { agentOverrides } : {}),
    ...(context.length ? { contextFiles: context } : {}),
    ...(outputSchema === undefined ? {} : { outputSchema }),
    ...(inputs === undefined ? {} : { inputs }),
  };
}

export function runFailureEnvelope(
  targetType: unknown,
  name: unknown,
  code: string,
  message: string,
): Record<string, unknown> {
  return {
    type: "result",
    targetType: targetType ?? null,
    name: name ?? null,
    outcome: "failed",
    error: { code, message },
  };
}

/** Pi arguments for the headless worker's session; also used to build its resource list. */
export const CUSTOM_RUN_PI_ARGUMENTS: readonly string[] = Object.freeze([
  "--print",
  "--no-session",
]);
const WORKER_FILE = "custom-run.mjs";

/**
 * Split the materialized worker from the managed launch arguments. The worker is an inert
 * extension resource; it must run as the entry point, never load into its own session.
 */
export function customRunWorkerArguments(
  launchArguments: readonly string[],
): { readonly worker: string; readonly arguments: readonly string[] } | undefined {
  const index = launchArguments.findIndex(
    (argument, position) =>
      argument === "--extension" && basename(launchArguments[position + 1] ?? "") === WORKER_FILE,
  );
  const worker = index === -1 ? undefined : launchArguments[index + 1];
  if (worker === undefined) return undefined;
  return {
    worker,
    arguments: [...launchArguments.slice(0, index), ...launchArguments.slice(index + 2)],
  };
}

type SafehouseContext = LaunchContext & { readonly axonSafehouse: AxonSafehouseSession };
export interface PreparedWorker {
  readonly specification: LaunchSpec;
  dispose(): void;
}
export interface CustomRunDependencies {
  authenticate(paths: AxonPaths, signal: AbortSignal): Promise<unknown>;
  withSafehouse(
    context: LaunchContext,
    operation: (context: SafehouseContext) => Promise<void>,
  ): Promise<void>;
  prepareWorker(
    context: SafehouseContext,
    request: CustomRunRequest,
    signal: AbortSignal,
  ): Promise<PreparedWorker>;
  runWorker(
    specification: LaunchSpec,
    request: CustomRunRequest,
    options: OwnedWorkerOptions,
  ): Promise<void>;
  /** Start a detached owner for a background run that the registry already accepted. */
  spawnOwner(paths: AxonPaths, id: string, cwd: string): Promise<void>;
  /** Last resort when abandoned initialization does not unwind within the cleanup grace. */
  forceExit(code: number): void;
  readonly cleanupGraceMs: number;
  readonly paths?: AxonPaths;
  /** Grace for a stopped run to record its terminal outcome. */
  readonly stopWaitMs?: number;
}

async function prepareProtectedWorker(
  context: SafehouseContext,
  request: CustomRunRequest,
  signal: AbortSignal,
): Promise<PreparedWorker> {
  const registration = resolveHarnessRegistration("pi")!;
  const adapter = createPiAdapter();
  const userArguments = [...CUSTOM_RUN_PI_ARGUMENTS];
  const executable = await adapter.resolveExecutable!(context, registration, {
    userArguments,
    allowInstall: true,
  });
  signal.throwIfAborted();
  const launchContext = { ...context, registration, executable };
  await adapter.prepare(launchContext, userArguments);
  signal.throwIfAborted();
  const specification = await adapter.buildLaunchSpec(launchContext, userArguments);
  try {
    signal.throwIfAborted();
    const launch = customRunWorkerArguments(specification.arguments);
    const node = await resolveCommandOnPath("node", specification.environment, request.cwd);
    if (!launch || !node)
      throw new Error("Managed headless runtime unavailable. Run axon setup pi --sync-packages.");
    const sdk = join(
      managedPiDirectory(context.paths, resolveConfiguredPiVersion(process.env)),
      "node_modules/@earendil-works/pi-coding-agent/dist/index.js",
    );
    const wrapped = await context.axonSafehouse.wrap(
      {
        ...specification,
        executable: node,
        arguments: [launch.worker, sdk, ...launch.arguments],
      },
      { packageAdministration: false },
    );
    return {
      specification: wrapped,
      dispose() {
        try {
          wrapped.dispose?.();
        } finally {
          specification.dispose?.();
        }
      },
    };
  } catch (error) {
    specification.dispose?.();
    throw error;
  }
}

/** The launcher re-invokes itself for detached owners; source runs need their entry script. */
function launcherCommand(): string[] {
  return BUILD_INFO.isSourceRun
    ? [process.execPath, ...process.execArgv, process.argv[1] ?? ""]
    : [process.execPath];
}

async function spawnBackgroundOwner(paths: AxonPaths, id: string, cwd: string): Promise<void> {
  const directory = runDirectory(paths, id);
  const stdout = openSync(join(directory, "output.jsonl"), "a", 0o600);
  const stderr = openSync(join(directory, "owner.log"), "a", 0o600);
  try {
    const owner = Bun.spawn([...launcherCommand(), "pi", "run", "--background-owner", id], {
      cwd,
      env: { ...process.env, AXON_NO_UPDATE: "1" },
      detached: true,
      stdin: "ignore",
      stdout,
      stderr,
    });
    owner.unref();
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
}

const DEFAULT_DEPENDENCIES: CustomRunDependencies = {
  // Verification takes no signal; an aborted run abandons it via untilAborted.
  authenticate: (paths) =>
    ensureAuthenticatedSession(paths, {
      interactive: false,
      offline: isPiOffline(process.env, []),
    }),
  withSafehouse: (context, operation) => withAxonSafehouseSession(context, operation),
  prepareWorker: prepareProtectedWorker,
  runWorker: runOwnedWorker,
  spawnOwner: spawnBackgroundOwner,
  forceExit: (code) => process.exit(code),
  cleanupGraceMs: 5000,
};

/** Reject as soon as the signal aborts; the operation keeps unwinding independently. */
function untilAborted<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolvePromise, reject) => {
    const abort = (): void => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

type ResultWriter = (chunk: string | Uint8Array) => boolean;

interface RegistryBinding {
  readonly paths: AxonPaths;
  /** Pre-created for background owners; created on engine launch for foreground runs. */
  readonly record?: RunRecord;
  readonly retryOf?: string;
  readonly resumeOf?: string;
}

/** Records the run once the engine accepts it, keeps a heartbeat, and stores the terminal result. */
function registryRecorder(request: CustomRunRequest, binding: RegistryBinding) {
  let record = binding.record;
  let pendingHash: string | undefined;
  let writes: Promise<unknown> = Promise.resolve();
  const persist = (next: RunRecord): void => {
    record = next;
    writes = writes.then(() => writeRunRecord(binding.paths, next)).catch(() => undefined);
  };
  if (record)
    persist({ ...record, state: "running", ownerPid: process.pid, updatedAt: Date.now() });
  const heartbeat = setInterval(() => {
    if (record && record.state !== "finished") persist({ ...record, updatedAt: Date.now() });
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();
  return {
    annotate: (): Record<string, unknown> => (record ? { axonRunId: record.id } : {}),
    onEnvelope(value: Record<string, unknown>): void {
      const runId = typeof value["runId"] === "string" ? value["runId"] : undefined;
      const hash =
        typeof value["definitionHash"] === "string" ? value["definitionHash"] : undefined;
      if (hash) pendingHash = hash;
      if (!record && runId) {
        const now = Date.now();
        persist({
          schemaVersion: 1,
          id: randomUUID(),
          targetType: request.targetType,
          name: request.name,
          cwd: request.cwd,
          uid: process.getuid?.() ?? null,
          sessionId: request.sessionId ?? "",
          mode: request.mode ?? "run",
          background: false,
          createdAt: now,
          updatedAt: now,
          state: "running",
          ownerPid: process.pid,
          engineRunId: runId,
          ...(pendingHash ? { definitionHash: pendingHash } : {}),
          ...(binding.retryOf ? { retryOf: binding.retryOf } : {}),
          ...(binding.resumeOf ? { resumeOf: binding.resumeOf } : {}),
        });
      } else if (
        record &&
        ((runId && runId !== record.engineRunId) ||
          (pendingHash && pendingHash !== record.definitionHash))
      ) {
        persist({
          ...record,
          ...(runId ? { engineRunId: runId } : {}),
          ...(pendingHash ? { definitionHash: pendingHash } : {}),
          updatedAt: Date.now(),
        });
      }
    },
    async finish(terminal: Record<string, unknown> | undefined): Promise<void> {
      clearInterval(heartbeat);
      if (record) {
        const outcome = typeof terminal?.["outcome"] === "string" ? terminal["outcome"] : "failed";
        const finished = { ...record, state: "finished" as const, outcome, updatedAt: Date.now() };
        writes = writes
          .then(() =>
            writeRunResult(binding.paths, finished.id, { ...terminal, axonRunId: finished.id }),
          )
          .catch(() => undefined);
        persist(finished);
      }
      await writes;
    },
  };
}

/** Authenticate, set up, and run one protected worker, bounded by the request deadline. */
async function executeProtected(
  request: CustomRunRequest,
  dependencies: CustomRunDependencies,
  writeResult: ResultWriter,
  binding?: Omit<RegistryBinding, "paths">,
): Promise<{ abandoned?: Promise<unknown> }> {
  const initialization = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  if (request.deadlineAt !== undefined) {
    deadline = setTimeout(
      () =>
        initialization.abort(
          new DOMException("The run deadline expired during initialization.", "TimeoutError"),
        ),
      Math.max(0, request.deadlineAt - Date.now()),
    );
  }
  const signal = initialization.signal;
  let safehouse: AxonSafehouseSession | undefined;
  // Disposal stops owned installer/setup process groups and fails later Safehouse steps.
  signal.addEventListener("abort", () => safehouse?.dispose(), { once: true });
  const paths = dependencies.paths ?? resolveAxonPaths();
  const recorded = {
    ...request,
    sessionId: request.sessionId ?? binding?.record?.sessionId ?? randomUUID(),
  };
  const protectedRun = (async () => {
    await dependencies.authenticate(paths, signal);
    signal.throwIfAborted();
    await dependencies.withSafehouse(
      { cwd: request.cwd, environment: process.env, paths },
      async (context) => {
        safehouse = context.axonSafehouse;
        signal.throwIfAborted();
        if (context.axonSafehouse.disabled)
          throw new LauncherError(
            "Custom runs require Safehouse, which your administrator's policy or a local opt-out has disabled.",
            LAUNCHER_EXIT_STATUS.profileFailure,
          );
        const prepared = await dependencies.prepareWorker(context, recorded, signal);
        try {
          signal.throwIfAborted();
          // The worker now owns the remaining deadline, including its cleanup.
          clearTimeout(deadline);
          const recorder = recorded.dryRun
            ? undefined
            : registryRecorder(recorded, { paths, ...binding });
          let terminal: Record<string, unknown> | undefined;
          try {
            await dependencies.runWorker(prepared.specification, recorded, {
              write: writeResult,
              ...(recorder
                ? {
                    annotate: recorder.annotate,
                    onEnvelope: (value: Record<string, unknown>) => recorder.onEnvelope(value),
                  }
                : {}),
              onTerminal: (value: Record<string, unknown>) => {
                terminal = value;
              },
            });
          } finally {
            await recorder?.finish(terminal);
          }
        } finally {
          prepared.dispose();
        }
      },
    );
  })();
  try {
    await untilAborted(protectedRun, signal);
    return {};
  } catch (error) {
    if (!signal.aborted) throw error;
    // Abandoned initialization unwinds through its own cleanup.
    const settled = protectedRun.then(
      () => undefined,
      () => undefined,
    );
    // Unreferenced: a process with nothing left to clean up exits without waiting.
    const grace = setTimeout(() => dependencies.forceExit(124), dependencies.cleanupGraceMs);
    grace.unref?.();
    void settled.then(() => clearTimeout(grace));
    throw Object.assign(error as object, { abandoned: settled });
  } finally {
    clearTimeout(deadline);
  }
}

/**
 * Reserve stdout for results, run the body, and report failures as one envelope. Setup,
 * installers and providers may write diagnostics to stdout; those go to stderr instead.
 */
async function withResultOutput(
  identity: { readonly targetType: unknown; readonly name: unknown; readonly output: unknown },
  body: (writeResult: ResultWriter) => Promise<void>,
  onFailure?: (envelope: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  const originalWrite = process.stdout.write;
  const writeResult = originalWrite.bind(process.stdout) as ResultWriter;
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
  let restoreAfter: Promise<unknown> | undefined;
  try {
    await body(writeResult);
  } catch (error) {
    const abandoned = (error as { abandoned?: Promise<unknown> } | undefined)?.abandoned;
    if (abandoned) restoreAfter = abandoned;
    const timedOut = error instanceof DOMException && error.name === "TimeoutError";
    const status = timedOut
      ? 124
      : error instanceof LauncherError
        ? error.exitStatus
        : LAUNCHER_EXIT_STATUS.profileFailure;
    // Expected launcher errors contain safe guidance; arbitrary provider/startup exceptions do not.
    const message = timedOut
      ? "The run deadline expired during initialization."
      : error instanceof LauncherError
        ? `${error.message}${error.remediation ? ` ${error.remediation}` : ""}`
        : "Could not initialize the protected custom run. Run axon doctor pi.";
    const envelope = {
      ...runFailureEnvelope(
        identity.targetType,
        identity.name,
        timedOut ? "TIMEOUT" : status === 120 ? "USAGE" : "INITIALIZATION_FAILED",
        message,
      ),
      ...(timedOut ? { outcome: "timeout" } : {}),
    };
    await onFailure?.(envelope).catch(() => undefined);
    if (identity.output === "json" || identity.output === "jsonl")
      writeResult(`${JSON.stringify(envelope)}\n`);
    else process.stderr.write(`${message}\n`);
    process.exitCode = status;
  } finally {
    const restore = (): void => {
      process.stdout.write = originalWrite;
    };
    if (restoreAfter) void restoreAfter.then(restore);
    else restore();
  }
}

function outputSelection(args: readonly string[]): string | undefined {
  const terminator = args.indexOf("--");
  const optionTokens = terminator === -1 ? args : args.slice(0, terminator);
  const outputIndex = optionTokens.indexOf("--output");
  return outputIndex === -1 ? "text" : optionTokens[outputIndex + 1];
}

function withDeadline(request: CustomRunRequest, startedAt = Date.now()): CustomRunRequest {
  return {
    ...request,
    ...(request.timeoutMs === undefined ? {} : { deadlineAt: startedAt + request.timeoutMs }),
  };
}

/** Accept a background run: register it, hand its request to a detached owner, and return its ID. */
async function startBackground(
  request: CustomRunRequest,
  dependencies: CustomRunDependencies,
  writeResult: ResultWriter,
  links: { readonly retryOf?: string; readonly resumeOf?: string } = {},
): Promise<void> {
  const paths = dependencies.paths ?? resolveAxonPaths();
  // Fail fast on sign-in before detaching; the owner verifies again.
  await dependencies.authenticate(paths, AbortSignal.timeout(60_000));
  const now = Date.now();
  const record: RunRecord = {
    schemaVersion: 1,
    id: randomUUID(),
    targetType: request.targetType,
    name: request.name,
    cwd: request.cwd,
    uid: process.getuid?.() ?? null,
    sessionId: request.sessionId ?? randomUUID(),
    mode: request.mode ?? "run",
    background: true,
    createdAt: now,
    updatedAt: now,
    state: "starting",
    ...(links.retryOf ? { retryOf: links.retryOf } : {}),
    ...(links.resumeOf ? { resumeOf: links.resumeOf } : {}),
  };
  await writeRunRecord(paths, record);
  const { background: _background, deadlineAt: _deadline, ...stored } = request;
  await writeRunRequest(paths, record.id, {
    ...stored,
    sessionId: record.sessionId,
    output: "jsonl",
  });
  await dependencies.spawnOwner(paths, record.id, request.cwd);
  const accepted = {
    type: "accepted",
    targetType: request.targetType,
    name: request.name,
    axonRunId: record.id,
    state: "running",
  };
  if (request.output === "text") {
    writeResult(
      `Started ${request.targetType} ${request.name} in the background: ${record.id}\nCheck it with: axon pi workflow status ${record.id}\n`,
    );
  } else writeResult(`${JSON.stringify(accepted)}\n`);
}

/** Detached owner of a background run: same protected path, results go to the registry. */
async function runBackgroundOwner(
  id: string | undefined,
  dependencies: CustomRunDependencies,
  writeResult: ResultWriter,
): Promise<void> {
  const paths = dependencies.paths ?? resolveAxonPaths();
  const record = id ? await readRunRecord(paths, id) : undefined;
  if (!record || record.state !== "starting" || record.uid !== (process.getuid?.() ?? null)) {
    return usage("No background run is waiting for this owner.");
  }
  const stored = (await takeRunRequest(paths, record.id)) as CustomRunRequest | undefined;
  if (
    !stored ||
    stored.targetType !== record.targetType ||
    stored.name !== record.name ||
    stored.cwd !== record.cwd
  ) {
    return usage("The background run request is missing or does not match its record.");
  }
  await executeProtected(withDeadline(stored, record.createdAt), dependencies, writeResult, {
    record,
  });
}

export async function runCustomRun(
  args: readonly string[],
  safehouseDisabled = false,
  overrides: Partial<CustomRunDependencies> = {},
): Promise<void> {
  const dependencies = { ...DEFAULT_DEPENDENCIES, ...overrides };
  const owner = args[0] === "--background-owner";
  const paths = dependencies.paths ?? resolveAxonPaths();
  await withResultOutput(
    {
      targetType: owner ? null : args[0],
      name: owner ? null : args[1],
      output: owner ? "jsonl" : outputSelection(args),
    },
    async (writeResult) => {
      if (safehouseDisabled || process.env["AXON_DISABLE_SAFEHOUSE"] === "1") {
        return usage("Protected custom runs cannot disable Safehouse.");
      }
      if (owner) {
        await runBackgroundOwner(args[1], dependencies, writeResult);
        return;
      }
      const parsed = await parseCustomRunArguments(args);
      if (!parsed) {
        writeResult(`${CUSTOM_RUN_HELP}\n`);
        return;
      }
      if (parsed.background) {
        await startBackground(parsed, dependencies, writeResult);
        return;
      }
      await executeProtected(withDeadline(parsed), dependencies, writeResult);
    },
    // An owner that fails before its worker still records a terminal outcome.
    owner
      ? async (envelope) => {
          const record = args[1] ? await readRunRecord(paths, args[1]) : undefined;
          if (!record || record.state === "finished") return;
          await writeRunResult(paths, record.id, {
            ...envelope,
            targetType: record.targetType,
            name: record.name,
            axonRunId: record.id,
          });
          await writeRunRecord(paths, {
            ...record,
            state: "finished",
            outcome: String(envelope["outcome"]),
            updatedAt: Date.now(),
          });
        }
      : undefined,
  );
}

const RETRYABLE_OUTCOMES = new Set([
  "failed",
  "cancelled",
  "timeout",
  "recovery_required",
  "partial",
]);

function statusEnvelope(
  record: RunRecord,
  result: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const liveness = ownerLiveness(record);
  return {
    type: "status",
    axonRunId: record.id,
    targetType: record.targetType,
    name: record.name,
    cwd: record.cwd,
    state: liveness === "exited" ? "orphaned" : record.state,
    mode: record.mode,
    background: record.background,
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
    ...(record.engineRunId ? { runId: record.engineRunId } : {}),
    ...(record.outcome ? { outcome: record.outcome } : {}),
    ...(record.retryOf ? { retryOf: record.retryOf } : {}),
    ...(record.resumeOf ? { resumeOf: record.resumeOf } : {}),
    ...(result?.["result"] !== undefined ? { result: result["result"] } : {}),
    ...(result?.["usage"] !== undefined ? { usage: result["usage"] } : {}),
    ...(result?.["error"] !== undefined ? { error: result["error"] } : {}),
  };
}

function writeStatus(
  envelope: Record<string, unknown>,
  output: string,
  writeResult: ResultWriter,
): void {
  if (output !== "text") {
    writeResult(`${JSON.stringify(envelope)}\n`);
    return;
  }
  const lines = [
    `${envelope["targetType"]} ${envelope["name"]} (${envelope["axonRunId"]}): ${envelope["state"]}${envelope["outcome"] ? `, ${envelope["outcome"]}` : ""}`,
    `Project: ${envelope["cwd"]}; started ${envelope["createdAt"]}; last update ${envelope["updatedAt"]}`,
    ...(envelope["runId"] ? [`Engine run: ${envelope["runId"]}`] : []),
    ...(envelope["result"] !== undefined
      ? [
          typeof envelope["result"] === "string"
            ? envelope["result"]
            : JSON.stringify(envelope["result"], null, 2),
        ]
      : []),
  ];
  writeResult(`${lines.join("\n")}\n`);
  const error = envelope["error"] as { message?: unknown } | undefined;
  if (typeof error?.message === "string") process.stderr.write(`${error.message}\n`);
}

async function authorizedRecord(
  paths: AxonPaths,
  reference: string | undefined,
  cwd: string,
): Promise<RunRecord> {
  if (!reference) return usage("Provide a run ID from axon pi workflow list.");
  const record = await resolveRunRecord(paths, reference);
  if (!record || record.uid !== (process.getuid?.() ?? null))
    return usage(`No run ${reference} for your account.`);
  if (record.cwd !== cwd) {
    return usage(
      `Run ${record.id} belongs to ${record.cwd}. Run this command from that project or pass --cwd.`,
    );
  }
  return record;
}

/** `axon pi workflow list|status|stop|retry|resume` over the local run registry. */
export async function runCustomRunManagement(
  args: readonly string[],
  safehouseDisabled = false,
  overrides: Partial<CustomRunDependencies> = {},
): Promise<void> {
  const dependencies = { ...DEFAULT_DEPENDENCIES, ...overrides };
  const [action, ...rest] = args;
  const reference = action === "list" || rest[0]?.startsWith("-") ? undefined : rest[0];
  const tokens = reference === undefined ? rest : rest.slice(1);
  const output = outputSelection(tokens);
  await withResultOutput({ targetType: null, name: null, output }, async (writeResult) => {
    const { flags, repeated, positional } = parseFlags(tokens);
    if (positional.length > 0 || repeated.size > 0)
      return usage("Unexpected arguments; see axon pi run --help.");
    if (output !== "text" && output !== "json" && output !== "jsonl")
      return usage("--output must be text, json, or jsonl.");
    const allowed: Record<string, readonly string[]> = {
      list: ["--output", "--cwd"],
      status: ["--output", "--cwd"],
      stop: ["--output", "--cwd"],
      retry: ["--output", "--cwd", "--yes", "--background", "--timeout", "--allow-host-steps"],
      resume: [
        "--output",
        "--cwd",
        "--yes",
        "--background",
        "--timeout",
        "--allow-host-steps",
        "--budget-file",
        "--confirm-budget",
      ],
    };
    const permitted = allowed[action ?? ""];
    if (!permitted) return usage("Use axon pi workflow list, status, stop, retry, or resume.");
    const unsupported = [...flags.keys()].find((flag) => !permitted.includes(flag));
    if (unsupported) return usage(`${unsupported} does not apply to workflow ${action}.`);
    const paths = dependencies.paths ?? resolveAxonPaths();
    const cwd = await effectiveDirectory(process.cwd(), flags.get("--cwd"));
    if (action === "list") {
      const runs = (await listRunRecords(paths))
        .filter((record) => record.cwd === cwd && record.uid === (process.getuid?.() ?? null))
        .slice(0, 50);
      const envelopes = runs.map((record) => statusEnvelope(record, undefined));
      if (output !== "text")
        writeResult(`${JSON.stringify({ type: "runs", cwd, runs: envelopes })}\n`);
      else {
        writeResult(
          `${envelopes.length ? envelopes.map((run) => `${run["axonRunId"]}  ${run["targetType"]} ${run["name"]}  ${run["state"]}${run["outcome"] ? `/${run["outcome"]}` : ""}  ${run["createdAt"]}`).join("\n") : "No custom runs for this project."}\n`,
        );
      }
      return;
    }
    const record = await authorizedRecord(paths, reference, cwd);
    if (action === "status") {
      writeStatus(
        statusEnvelope(
          record,
          record.state === "finished" ? await readRunResult(paths, record.id) : undefined,
        ),
        output,
        writeResult,
      );
      return;
    }
    if (action === "stop") {
      if (record.state === "finished") {
        writeStatus(
          statusEnvelope(record, await readRunResult(paths, record.id)),
          output,
          writeResult,
        );
        return;
      }
      if (ownerLiveness(record) !== "alive" || record.ownerPid === undefined) {
        return usage(`Run ${record.id} is not active: its owner exited without finishing.`);
      }
      // The owner handles SIGTERM by cancelling its worker and recording the outcome.
      process.kill(record.ownerPid, "SIGTERM");
      const until = Date.now() + (dependencies.stopWaitMs ?? 15_000);
      let current = record;
      while (current.state !== "finished" && Date.now() < until) {
        await Bun.sleep(200);
        current = (await readRunRecord(paths, record.id)) ?? current;
      }
      writeStatus(
        statusEnvelope(
          current,
          current.state === "finished" ? await readRunResult(paths, current.id) : undefined,
        ),
        output,
        writeResult,
      );
      if (current.state !== "finished") {
        process.stderr.write("Stop requested; the run is still shutting down.\n");
        process.exitCode = 1;
      }
      return;
    }
    // Recovery replays the engine journal in the original Pi session.
    if (!flags.has("--yes"))
      return usage(`workflow ${action} requires --yes (launch consent only).`);
    if (record.state !== "finished")
      return usage(`Run ${record.id} has not finished; stop it first.`);
    if (!record.engineRunId)
      return usage(`Run ${record.id} never started an engine run; start a new run instead.`);
    let budget: RunBudget | undefined;
    if (action === "retry") {
      if (!RETRYABLE_OUTCOMES.has(record.outcome ?? "")) {
        return usage(
          `Run ${record.id} ended ${record.outcome ?? "without an outcome"}; only failed, cancelled, timed-out or partial runs can be retried.`,
        );
      }
      process.stderr.write(
        "Retrying replays completed steps from the journal; unfinished steps run again and may repeat side effects.\n",
      );
    } else {
      if (record.targetType !== "workflow" || record.outcome !== "budget_exhausted") {
        return usage(
          `Only workflows that exhausted their budget can be resumed; ${record.id} ended ${record.outcome ?? "without an outcome"}.`,
        );
      }
      if (flags.has("--budget-file")) {
        budget = validateRunBudget(
          jsonObject(
            await textFile(
              resolve(process.cwd(), flags.get("--budget-file") as string),
              MAX_BUDGET_BYTES,
            ),
            "Budget file",
          ),
        );
        // Budget increases need their own explicit consent; --yes never implies it.
        if (!flags.has("--confirm-budget"))
          return usage("Changing a run's budget requires --confirm-budget.");
        process.stderr.write(`Resuming with a changed budget: ${JSON.stringify(budget)}\n`);
      } else if (flags.has("--confirm-budget"))
        return usage("--confirm-budget needs --budget-file.");
    }
    const request: CustomRunRequest = {
      targetType: record.targetType,
      name: record.name,
      cwd: record.cwd,
      task: "",
      output: output as CustomRunRequest["output"],
      dryRun: false,
      agentRetries: 0,
      mode: action === "retry" ? "retry" : "resume",
      sessionId: record.sessionId,
      engineRunId: record.engineRunId,
      ...(record.definitionHash ? { expectedDefinitionHash: record.definitionHash } : {}),
      ...(flags.has("--allow-host-steps") ? { allowHostSteps: true } : {}),
      ...(flags.has("--timeout")
        ? { timeoutMs: parseDuration(flags.get("--timeout") as string) }
        : {}),
      ...(budget ? { budget, budgetConfirmed: true } : {}),
    };
    if (safehouseDisabled || process.env["AXON_DISABLE_SAFEHOUSE"] === "1") {
      return usage("Protected custom runs cannot disable Safehouse.");
    }
    const links = action === "retry" ? { retryOf: record.id } : { resumeOf: record.id };
    if (flags.has("--background")) {
      await startBackground(request, dependencies, writeResult, links);
      return;
    }
    await executeProtected(withDeadline(request), dependencies, writeResult, links);
  });
}

export interface OwnedWorkerOptions {
  /** Writer reserved for results; defaults to stdout. */
  readonly write?: (chunk: string | Uint8Array) => boolean;
  /** Fields added to every published envelope, such as the registry's run ID. */
  readonly annotate?: () => Record<string, unknown>;
  readonly onEnvelope?: (value: Record<string, unknown>) => void | Promise<void>;
  readonly onTerminal?: (value: Record<string, unknown>) => void;
}

function renderText(
  terminal: Record<string, unknown>,
  write: (text: string) => Promise<void>,
): Promise<void> {
  const runId = terminal["axonRunId"] ?? terminal["runId"];
  const lines = [
    `${terminal["targetType"]} ${terminal["name"]}: ${terminal["outcome"]}${runId ? ` (${String(runId)})` : ""}`,
  ];
  if (terminal["plan"] !== undefined) lines.push(JSON.stringify(terminal["plan"], null, 2));
  const result = terminal["result"];
  if (result !== undefined)
    lines.push(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  const error = terminal["error"] as { message?: unknown } | undefined;
  if (typeof error?.message === "string") process.stderr.write(`${error.message}\n`);
  return write(`${lines.join("\n")}\n`);
}

export async function runOwnedWorker(
  specification: LaunchSpec,
  request: CustomRunRequest,
  options: OwnedWorkerOptions = {},
): Promise<void> {
  const writeOutput = options.write ?? process.stdout.write.bind(process.stdout);
  const child = Bun.spawn([specification.executable, ...specification.arguments], {
    cwd: specification.cwd,
    env: specification.environment,
    detached: true,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const { output: _output, background: _background, ...workerRequest } = request;
  // AXON_DEBUG never reaches Pi; the request carries the opt-in to print unredacted failures.
  child.stdin.write(
    JSON.stringify({
      ...workerRequest,
      output: "jsonl",
      ...(isTrue(process.env["AXON_DEBUG"]) ? { debug: true } : {}),
    }),
  );
  child.stdin.end();
  let interruption: { outcome: string; code: string; exitCode: number } | undefined;
  let forcedCleanup: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let terminal: Record<string, unknown> | undefined;
  let runId: string | undefined;
  let invalidOutput = false;
  const signalGroup = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      /* Already reaped. */
    }
  };
  const cancel = (signal: NodeJS.Signals, timeout = false): void => {
    if (interruption) return;
    interruption = {
      outcome: timeout ? "timeout" : "cancelled",
      code: timeout ? "TIMEOUT" : signal,
      exitCode: timeout ? 124 : signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143,
    };
    signalGroup(signal);
    forcedCleanup = setTimeout(() => signalGroup("SIGKILL"), 5000);
  };
  const handlers = new Map<NodeJS.Signals, () => void>();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const handler = () => cancel(signal);
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  const remainingMs =
    request.deadlineAt === undefined
      ? request.timeoutMs
      : Math.max(1, request.deadlineAt - Date.now());
  if (remainingMs !== undefined) deadline = setTimeout(() => cancel("SIGTERM", true), remainingMs);
  const revoked = () => cancel("SIGTERM");
  specification.revoked?.addEventListener("abort", revoked, { once: true });
  if (specification.revoked?.aborted) revoked();
  const write = async (text: string | Uint8Array): Promise<void> => {
    if (!writeOutput(text)) {
      await new Promise<void>((resolveDrain) => process.stdout.once("drain", resolveDrain));
    }
  };
  const annotated = (value: Record<string, unknown>): Record<string, unknown> => ({
    ...value,
    ...(options.annotate?.() ?? {}),
  });
  const acceptLine = async (line: string): Promise<void> => {
    if (!line.trim()) return;
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(line) as Record<string, unknown>;
    } catch {
      invalidOutput = true;
      return;
    }
    if (!value || value["targetType"] !== request.targetType || value["name"] !== request.name) {
      invalidOutput = true;
      return;
    }
    if (typeof value["runId"] === "string") runId = value["runId"];
    await options.onEnvelope?.(value);
    if (value["type"] === "result") {
      if (terminal) invalidOutput = true;
      terminal = value;
    } else if (value["type"] === "progress") {
      // Keep an allocated ID for crash/cancellation reports in every format;
      // final JSON output still contains exactly one terminal envelope.
      if (request.output === "jsonl") await write(`${JSON.stringify(annotated(value))}\n`);
    } else {
      invalidOutput = true;
    }
  };
  // A descendant may keep stdout open after its worker exits. Reap immediately,
  // rather than waiting for EOF before cleaning up the worker's process group.
  const reaped = child.exited.then(() => signalGroup("SIGKILL"));
  let exitCode = 1;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pending = "";
    for await (const chunk of child.stdout) {
      pending += decoder.decode(chunk, { stream: true });
      if (Buffer.byteLength(pending, "utf8") > 16 * 1024 * 1024) {
        invalidOutput = true;
        cancel("SIGTERM");
        break;
      }
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        await acceptLine(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
    }
    await acceptLine(pending + decoder.decode());
    exitCode = await child.exited;
  } catch {
    invalidOutput = true;
    cancel("SIGTERM");
    exitCode = await child.exited;
  } finally {
    if (deadline) clearTimeout(deadline);
    if (forcedCleanup) clearTimeout(forcedCleanup);
    specification.revoked?.removeEventListener("abort", revoked);
    for (const [signal, handler] of handlers) process.off(signal, handler);
    // Reap the private process group even after a successful foreground result.
    signalGroup("SIGKILL");
    await reaped;
  }
  if (interruption || !terminal || invalidOutput) {
    terminal = {
      ...runFailureEnvelope(
        request.targetType,
        request.name,
        interruption?.code ?? "WORKER_EXITED",
        "Protected worker ended without a valid terminal result.",
      ),
      ...(runId ? { runId } : {}),
      outcome: interruption?.outcome ?? "failed",
    };
  }
  const successful = terminal["outcome"] === "completed" || terminal["outcome"] === "dry_run";
  if (successful && exitCode !== 0) {
    terminal = {
      ...terminal,
      outcome: "recovery_required",
      error: {
        code: "CLEANUP_FAILED",
        message: "Task completed but worker shutdown failed; inspect before retrying.",
      },
    };
  }
  options.onTerminal?.(terminal);
  terminal = annotated(terminal);
  if (request.output === "text") await renderText(terminal, write);
  else await write(`${JSON.stringify(terminal)}\n`);
  if (!successful && exitCode === 0) exitCode = 1;
  process.exitCode = interruption?.exitCode ?? exitCode;
}
