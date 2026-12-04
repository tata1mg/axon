import { readdir, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { type ExtensionAPI, VERSION } from "@earendil-works/pi-coding-agent";
import { detectLaunchHost } from "../../launch-host.ts";
import {
  type AgentIds,
  isTraceContextAccessor,
  LANGFUSE_LINK_ENV,
  TRACE_CONTEXT_CHANNEL,
  type TraceContextAccessor,
} from "../../telemetry/src/trace-context.ts";
import { normalizeWorkflowName, WORKFLOW_ENV } from "../../workflow.ts";

/**
 * Tags and spend-log metadata on every LiteLLM request, so LiteLLM request logs and Langfuse
 * traces can be split by workflow, repo, Axon version, and the app that launched Axon. Every request a prompt causes shares
 * one Langfuse trace id; without it LiteLLM logs each request as its own trace. Git is read once
 * per session (repo, directory) and in the background when a prompt starts and ends (branch,
 * commit). Git wrappers can add latency, so only a session's first request waits for Git;
 * later requests use the newest finished read.
 *
 * Requests that bypass Pi's header hook (web search, Axon compaction) read the context from
 * REQUEST_CONTEXT_CHANNEL. Keep that contract in sync with web-search.ts and compaction.ts.
 *
 * Within a trace, observations nest: each Pi LLM call gets its own Langfuse generation id, and
 * a tool's requests (web search) hang under the generation that asked for the tool. Subagents
 * are separate Pi processes started by a tool, so the parent hands the trace and the asking
 * generation down through the environment; a subagent appends to that trace under that
 * generation instead of starting its own.
 *
 * When the backend forwards the telemetry extension's agent and tool spans to Langfuse
 * (LANGFUSE_LINK_ENV), the tree changes shape: requests use that extension's trace, LLM calls
 * hang under the prompt's agent span, a tool's requests under that tool's span, and a subagent's
 * agent under the tool that started it. Only agent-turn calls of a top-level session write the
 * trace's input and output.
 */
export const REQUEST_CONTEXT_CHANNEL = "axon:request-context";
/** Synchronously publishes an async context accessor at session_start, before Git completes. */
export const REQUEST_CONTEXT_READY_CHANNEL = "axon:request-context-ready";

export type CallKind = "main" | "compaction" | "web_search";

export interface RequestContext {
  tags(callKind: CallKind): string;
  metadata(callKind: CallKind): Readonly<Record<string, string>>;
  /**
   * Pass the tool call a request serves so it nests under the work that made the call, and
   * `compaction` for a compaction summary so it nests under the compaction.
   */
  traceHeaders(toolCallId?: string, callKind?: CallKind): Readonly<Record<string, string>>;
}

interface Session {
  readonly repo?: string | undefined;
  readonly repoDir?: string | undefined;
  readonly piMode?: string | undefined;
}

interface Revision {
  readonly branch?: string | undefined;
  readonly commit?: string | undefined;
}

const LITELLM_PROVIDER = "litellm";
const TAGS_HEADER = "x-litellm-tags";
const METADATA_HEADER = "x-litellm-spend-logs-metadata";
const LANGFUSE_TRACE_ID_HEADER = "langfuse_trace_id";
const LANGFUSE_TRACE_NAME_HEADER = "langfuse_trace_name";
const LANGFUSE_TRACE_NAME = "axon-prompt";
const LANGFUSE_EXISTING_TRACE_ID_HEADER = "langfuse_existing_trace_id";
const LANGFUSE_PARENT_OBSERVATION_ID_HEADER = "langfuse_parent_observation_id";
const LANGFUSE_GENERATION_ID_HEADER = "langfuse_generation_id";
const LANGFUSE_GENERATION_NAME_HEADER = "langfuse_generation_name";
/** Generation names when Axon sends the agent view; the agent node carries who made the call. */
const LLM_CALL_GENERATION_NAME = "llm-call";
const COMPACTION_GENERATION_NAME = "compaction";
/** Set while a tool runs, so a subagent process it starts continues this trace. */
export const TRACE_ID_ENV = "AXON_LANGFUSE_TRACE_ID";
export const PARENT_OBSERVATION_ID_ENV = "AXON_LANGFUSE_PARENT_OBSERVATION_ID";
const TRACE_ID = /^[0-9a-f]{32}$/;
const OBSERVATION_ID = /^[0-9a-f]{16}$/;
const SESSION_ID = /^[A-Za-z0-9._:/-]{1,128}$/;
const GIT_TIMEOUT_MS = 1000;
const MAX_VALUE_LENGTH = 200;
const CLI_VERSION = /^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,79}$/;
const REPO_PATH = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)+$/;
const SCP_REMOTE = /^(?:[^/@:]+@)?[^/:]+:(?!\/\/)(.+)$/;
const COMMIT = /^[0-9a-f]{4,64}$/;
const TICKET = /(?:^|[^A-Za-z0-9])([A-Z][A-Z0-9]{1,9}-\d{1,7})(?![A-Za-z0-9])/;

/** Header values must stay printable ASCII; anything else becomes "_". */
function printable(value: string | undefined): string | undefined {
  const cleaned = value
    ?.replace(/[^\x20-\x7e]/g, "_")
    .trim()
    .slice(0, MAX_VALUE_LENGTH);
  return cleaned || undefined;
}

function urlPath(remote: string): string | undefined {
  try {
    const url = new URL(remote);
    return url.protocol === "file:" ? undefined : url.pathname;
  } catch (error) {
    // A malformed remote URL has no exportable identity; other parsing failures must propagate.
    if (!(error instanceof TypeError)) throw error;
    return undefined;
  }
}

/** `org/repo` from an SSH or HTTPS remote; host and credentials are never kept. */
export function repoFromRemote(remote: string): string | undefined {
  const trimmed = remote.trim();
  // A file: URL also matches SCP syntax; reject it before either parser can export local paths.
  if (/^file:/i.test(trimmed) || /^(?:[A-Za-z]:[\\/]|[/~]|\.\.?[\\/])/.test(trimmed)) {
    return undefined;
  }
  const path = SCP_REMOTE.exec(trimmed)?.[1] ?? urlPath(trimmed);
  const slug = path
    ?.replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/, "")
    .toLowerCase();
  return slug && slug.length <= MAX_VALUE_LENGTH && REPO_PATH.test(slug) ? slug : undefined;
}

/** Only upper-case keys such as `DD-520`, so version-like branch parts (`cli-1`) never match. */
export function ticketFromBranch(branch: string | undefined): string | undefined {
  return branch === undefined ? undefined : TICKET.exec(branch)?.[1];
}

/** Git uses exit 128 for both absence and fatal errors, so establish absence without executing it. */
async function hasRepository(cwd: string): Promise<boolean> {
  if (process.env["GIT_DIR"]) return true;
  let directory = await realpath(cwd);
  for (;;) {
    const entries = await readdir(directory);
    // .git may be a worktree/submodule gitfile. A bare repo has HEAD and objects instead.
    if (entries.includes(".git") || (entries.includes("HEAD") && entries.includes("objects"))) {
      return true;
    }
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

async function git(
  pi: ExtensionAPI,
  cwd: string,
  args: readonly string[],
  absentCode?: number,
): Promise<string> {
  const result = await pi.exec("git", ["-C", cwd, ...args], { timeout: GIT_TIMEOUT_MS });
  if (result.killed || result.truncated || (result.code !== 0 && result.code !== absentCode)) {
    throw new Error(
      `git ${args.join(" ")} failed (exit ${result.code}, killed=${result.killed}, truncated=${result.truncated})`,
    );
  }
  return result.code === 0 ? result.stdout.trim() : "";
}

async function readSession(pi: ExtensionAPI, cwd: string, piMode: string): Promise<Session> {
  if (!(await hasRepository(cwd))) return { piMode };
  const [prefix, remote] = await Promise.all([
    git(pi, cwd, ["rev-parse", "--show-prefix"]),
    // get-url documents exit 2 for a missing remote.
    git(pi, cwd, ["remote", "get-url", "origin"], 2),
  ]);
  return {
    piMode,
    repo: remote ? repoFromRemote(remote) : undefined,
    repoDir: printable(prefix.replace(/\/$/, "") || "."),
  };
}

async function readRevision(pi: ExtensionAPI, cwd: string): Promise<Revision> {
  const [branch, commit] = await Promise.all([
    // Detached HEAD and an unborn HEAD are expected absence, not Git execution failures.
    git(pi, cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], 1),
    git(pi, cwd, ["rev-parse", "--verify", "--quiet", "--short", "HEAD"], 1),
  ]);
  return {
    branch: printable(branch),
    commit: commit && COMMIT.test(commit) ? commit : undefined,
  };
}

function definedEntries(fields: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

/** Langfuse requires 32 lowercase hex characters, which a UUID without dashes is. */
function newPromptTraceId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

/** Langfuse observation ids are OpenTelemetry span ids: 16 lowercase hex, never all zero. */
function newObservationId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  bytes[0] = (bytes[0] ?? 0) | 1;
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface InheritedTrace {
  readonly traceId: string;
  readonly parentObservationId: string;
}

/** The trace a parent Pi handed to this process; both ids or neither. */
export function inheritedTrace(
  environment: Readonly<Record<string, string | undefined>>,
): InheritedTrace | undefined {
  const traceId = environment[TRACE_ID_ENV]?.trim();
  const parentObservationId = environment[PARENT_OBSERVATION_ID_ENV]?.trim();
  return traceId &&
    parentObservationId &&
    TRACE_ID.test(traceId) &&
    OBSERVATION_ID.test(parentObservationId)
    ? Object.freeze({ traceId, parentObservationId })
    : undefined;
}

export function buildRequestContext(
  session: Session,
  revision: Revision,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  traceHeaders: (
    toolCallId?: string,
    callKind?: CallKind,
  ) => Readonly<Record<string, string>> = () => ({}),
): RequestContext {
  const workflow = normalizeWorkflowName(environment[WORKFLOW_ENV]);
  const rawVersion = environment["PI_AXON_CLI_VERSION"];
  const axonVersion = rawVersion && CLI_VERSION.test(rawVersion) ? rawVersion : undefined;
  const launchHost = detectLaunchHost(environment);
  const base = definedEntries({
    axon_version: axonVersion,
    pi_version: printable(VERSION),
    axon_workflow: workflow,
    repo: session.repo,
    repo_dir: session.repoDir,
    branch: revision.branch,
    commit: revision.commit,
    ticket: ticketFromBranch(revision.branch),
    pi_mode: session.piMode,
    launch_host: launchHost,
  });
  const baseTags = Object.entries(
    definedEntries({
      axon_workflow: workflow,
      axon_version: axonVersion,
      repo: session.repo,
      pi_mode: session.piMode,
      launch_host: launchHost,
    }),
  ).map(([name, value]) => `${name}:${value}`);
  return Object.freeze({
    tags: (callKind: CallKind) => [...baseTags, `call_kind:${callKind}`].join(","),
    metadata: (callKind: CallKind) => Object.freeze({ ...base, call_kind: callKind }),
    traceHeaders: (toolCallId?: string, callKind?: CallKind) => traceHeaders(toolCallId, callKind),
  });
}

export default function requestContext(pi: ExtensionAPI): void {
  let session: Promise<Session> | undefined;
  let piMode = "print";
  let sessionContext: Promise<PromiseSettledResult<RequestContext>> | undefined;
  let latest: PromiseSettledResult<RequestContext> | undefined;
  let started = 0;
  let published = 0;
  let callKind: CallKind = "main";
  let promptTraceId: string | undefined;
  // Read once: this process's own tools overwrite these variables for the subagents they start.
  const inherited = inheritedTrace(process.env);
  let subagentName: string | undefined;
  let latestGenerationId: string | undefined;
  const toolParents = new Map<string, string>();

  // The backend forwards the telemetry extension's agent and tool spans to Langfuse; LiteLLM's
  // generations then hang under them instead of under each other.
  const linkLangfuse = process.env[LANGFUSE_LINK_ENV] === "true";
  let traceContext: TraceContextAccessor | undefined;
  pi.events?.on(TRACE_CONTEXT_CHANNEL, (data) => {
    if (isTraceContextAccessor(data)) traceContext = data;
  });
  /** The latest agent of this session; requests after its prompt settles still belong to it. */
  let lastAgent: AgentIds | undefined;
  /**
   * The agent span a request belongs to, while linked: the running prompt, else the latest one.
   * A session's first request can come before its first prompt (session naming runs on Pi's
   * `input` event): the telemetry extension then reserves the ids that prompt will start with.
   * Undefined while telemetry is off or not ready, and for traces that are not exported; requests
   * then keep the LiteLLM-only nesting below.
   */
  const linkedAgent = (): AgentIds | undefined => {
    if (!linkLangfuse || traceContext === undefined) return undefined;
    const current = traceContext.agent();
    if (current !== undefined) lastAgent = current;
    return lastAgent ?? traceContext.agent({ reserve: true });
  };

  const traceHeaders = (toolCallId?: string, kind?: CallKind): Readonly<Record<string, string>> => {
    const agent = linkedAgent();
    if (agent !== undefined) {
      // LiteLLM appends here; ownedByLiteLLM lets only agent-turn calls write the trace.
      if (kind === "compaction") {
        // The compaction span sits under the running prompt, or is its own trace between prompts.
        const compaction = traceContext?.compaction();
        return Object.freeze({
          [LANGFUSE_EXISTING_TRACE_ID_HEADER]: compaction?.traceId ?? agent.traceId,
          [LANGFUSE_PARENT_OBSERVATION_ID_HEADER]: compaction?.spanId ?? agent.spanId,
          [LANGFUSE_GENERATION_NAME_HEADER]: COMPACTION_GENERATION_NAME,
        });
      }
      const toolSpan = toolCallId === undefined ? undefined : traceContext?.toolSpanId(toolCallId);
      return Object.freeze({
        [LANGFUSE_EXISTING_TRACE_ID_HEADER]: agent.traceId,
        [LANGFUSE_PARENT_OBSERVATION_ID_HEADER]: toolSpan ?? agent.spanId,
      });
    }
    const toolParent = toolCallId === undefined ? undefined : toolParents.get(toolCallId);
    const parent = toolParent ?? inherited?.parentObservationId;
    const nesting = parent === undefined ? {} : { [LANGFUSE_PARENT_OBSERVATION_ID_HEADER]: parent };
    // A subagent appends to its parent's trace; a trace id would let it rename and rewrite it.
    if (inherited !== undefined) {
      return Object.freeze({
        [LANGFUSE_EXISTING_TRACE_ID_HEADER]: inherited.traceId,
        ...nesting,
      });
    }
    if (promptTraceId === undefined) return Object.freeze({});
    return Object.freeze({
      [LANGFUSE_TRACE_ID_HEADER]: promptTraceId,
      [LANGFUSE_TRACE_NAME_HEADER]: LANGFUSE_TRACE_NAME,
      ...nesting,
    });
  };
  /** Between tool runs, processes started from here get only what this process inherited. */
  const restoreTraceEnvironment = (): void => {
    if (inherited === undefined) {
      delete process.env[TRACE_ID_ENV];
      delete process.env[PARENT_OBSERVATION_ID_ENV];
    } else {
      process.env[TRACE_ID_ENV] = inherited.traceId;
      process.env[PARENT_OBSERVATION_ID_ENV] = inherited.parentObservationId;
    }
  };
  const resetNesting = (): void => {
    latestGenerationId = undefined;
    toolParents.clear();
    restoreTraceEnvironment();
  };
  /**
   * While linked, a top-level session's agent-turn LLM calls write the trace
   * (`langfuse_trace_id`), so LiteLLM sets its input and output from the full conversation; the
   * last call wins, which is the prompt's final answer. Every other request only appends, so a
   * web search, compaction or session-title call never replaces them. A subagent never writes
   * its parent's trace.
   */
  const ownedByLiteLLM = (
    trace: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>> => {
    const traceId = trace[LANGFUSE_EXISTING_TRACE_ID_HEADER];
    const agent = linkedAgent();
    if (agent === undefined || agent.subagent || callKind !== "main" || !traceId) return trace;
    const { [LANGFUSE_EXISTING_TRACE_ID_HEADER]: _appendOnly, ...nesting } = trace;
    return Object.freeze({
      [LANGFUSE_TRACE_ID_HEADER]: traceId,
      [LANGFUSE_TRACE_NAME_HEADER]: LANGFUSE_TRACE_NAME,
      ...nesting,
    });
  };

  /** Reads can finish out of order; an older read never replaces a newer one. */
  const refresh = (cwd: string): Promise<PromiseSettledResult<RequestContext>> => {
    const generation = ++started;
    session ??= readSession(pi, cwd, piMode);
    const sessionRead = session;
    const read = sessionRead.then(async (resolved) =>
      buildRequestContext(
        resolved,
        resolved.repoDir === undefined ? {} : await readRevision(pi, cwd),
        process.env,
        traceHeaders,
      ),
    );
    // This is the background-I/O boundary: retain failures as explicit results, then rethrow
    // at the request boundary below. Never turn an unexpected failure into missing/stale tags.
    return read.then(
      (context) => {
        const result = { status: "fulfilled", value: context } as const;
        if (generation > published) {
          published = generation;
          latest = result;
          pi.events.emit(REQUEST_CONTEXT_CHANNEL, context);
        }
        return result;
      },
      (reason: unknown) => {
        if (session === sessionRead) session = undefined;
        const result = { status: "rejected", reason } as const;
        if (generation > published) {
          published = generation;
          latest = result;
        }
        return result;
      },
    );
  };
  const getContext = async (): Promise<RequestContext> => {
    if (latest === undefined) await sessionContext;
    const result = latest;
    if (result === undefined) throw new Error("Request context has not been initialized");
    if (result.status === "rejected") {
      throw new Error("Could not read Git request context", { cause: result.reason });
    }
    return result.value;
  };
  const resetCallKind = (): void => {
    callKind = "main";
  };

  pi.on("session_start", (_event, ctx) => {
    lastAgent = undefined;
    resetCallKind();
    promptTraceId = undefined;
    resetNesting();
    const sessionId = ctx.sessionManager?.getSessionId();
    subagentName =
      inherited !== undefined && sessionId !== undefined && SESSION_ID.test(sessionId)
        ? `axon-subagent:${sessionId}`
        : undefined;
    latest = undefined;
    published = started;
    session = undefined;
    piMode = ctx.mode;
    sessionContext = refresh(ctx.cwd);
    pi.events.emit(REQUEST_CONTEXT_READY_CHANNEL, getContext);
  });
  pi.on("before_agent_start", (_event, ctx) => {
    // A prompt whose trace is not exported has no agent to link; never fall back to the previous
    // prompt's, or LiteLLM would rewrite that trace with this prompt's conversation.
    lastAgent = undefined;
    resetCallKind();
    promptTraceId = newPromptTraceId();
    resetNesting();
    void refresh(ctx.cwd);
  });
  pi.on("agent_end", (_event, ctx) => {
    resetNesting();
    void refresh(ctx.cwd);
  });
  pi.on("session_shutdown", resetNesting);
  // Pi emits this before it runs the tool, so a subagent the tool spawns sees the variables.
  pi.on("tool_execution_start", (event) => {
    const agent = linkedAgent();
    if (agent !== undefined) {
      // The telemetry extension hands its tool span to subagents (AXON_TRACEPARENT). These are the
      // fallback for a subagent that cannot link (telemetry off there): it still appends to this
      // trace, under the tool span when telemetry has opened it already, else under the agent.
      process.env[TRACE_ID_ENV] = agent.traceId;
      process.env[PARENT_OBSERVATION_ID_ENV] =
        traceContext?.toolSpanId(event.toolCallId) ?? agent.spanId;
      return;
    }
    const traceId = inherited?.traceId ?? promptTraceId;
    if (latestGenerationId === undefined || traceId === undefined) return;
    toolParents.set(event.toolCallId, latestGenerationId);
    process.env[TRACE_ID_ENV] = traceId;
    process.env[PARENT_OBSERVATION_ID_ENV] = latestGenerationId;
  });
  // Pi's own compaction runs through the agent stream, so its requests reach the header hook.
  pi.on("session_before_compact", () => {
    callKind = "compaction";
  });
  pi.on("session_compact", resetCallKind);
  pi.on("session_compact_failed", resetCallKind);
  pi.on("turn_start", resetCallKind);

  pi.on("before_provider_headers", async (event, ctx) => {
    if (ctx.model?.provider !== LITELLM_PROVIDER || sessionContext === undefined) return;
    const context = await getContext();
    const tags = context.tags(callKind);
    const existingTags = event.headers[TAGS_HEADER];
    event.headers[TAGS_HEADER] = existingTags ? `${existingTags},${tags}` : tags;
    event.headers[METADATA_HEADER] ??= JSON.stringify(context.metadata(callKind));
    const trace = ownedByLiteLLM(context.traceHeaders(undefined, callKind));
    if (Object.keys(trace).length === 0) return;
    for (const [name, value] of Object.entries(trace)) event.headers[name] ??= value;
    // A new id per attempt: a retried request is its own generation.
    event.headers[LANGFUSE_GENERATION_ID_HEADER] ??= newObservationId();
    if (linkedAgent() !== undefined) {
      // The agent span says who made the call; the generation says what kind of call it was.
      // Compaction headers already name theirs.
      event.headers[LANGFUSE_GENERATION_NAME_HEADER] ??= LLM_CALL_GENERATION_NAME;
    } else if (subagentName !== undefined && callKind === "main")
      event.headers[LANGFUSE_GENERATION_NAME_HEADER] ??= subagentName;
    // Only an agent turn's call can ask for tools; compaction never does.
    if (callKind === "main") latestGenerationId = event.headers[LANGFUSE_GENERATION_ID_HEADER];
  });
}
