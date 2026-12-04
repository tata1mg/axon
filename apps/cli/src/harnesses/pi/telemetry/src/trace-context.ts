import type { SpanContext } from "@opentelemetry/api";

/**
 * How Axon's other extensions and child processes join this extension's traces.
 *
 * - In process: at `session_start` the telemetry extension publishes a {@link TraceContextAccessor}
 *   on {@link TRACE_CONTEXT_CHANNEL}. Request context uses it to point LiteLLM's Langfuse
 *   generations at the interaction (agent) and tool spans, so the backend's Langfuse copy and the
 *   gateway's generations form one tree.
 * - Across processes: while a tool runs, {@link TRACEPARENT_ENV} holds a W3C traceparent for that
 *   tool's span. A subagent Pi started by the tool continues the trace under it. A private name,
 *   not `TRACEPARENT`, so arbitrary instrumented programs a tool runs never pick it up.
 */
export const TRACE_CONTEXT_CHANNEL = "axon:trace-context";
export const TRACEPARENT_ENV = "AXON_TRACEPARENT";
/** Overrides the agent span's Langfuse name for a top-level session. */
export const AGENT_NAME_ENV = "PI_AXON_AGENT_NAME";
/** Overrides the agent span's Langfuse name for a subagent session. */
export const SUBAGENT_NAME_ENV = "PI_AXON_SUBAGENT_NAME";

/**
 * Set by the launcher when the backend forwards agent and tool spans to Langfuse. Request context
 * then points LiteLLM's Langfuse generations at those spans instead of nesting them under each
 * other.
 */
export const LANGFUSE_LINK_ENV = "PI_AXON_LANGFUSE_LINK";
/** W3C sampled flag (`TraceFlags.SAMPLED`), inlined so importers need no OpenTelemetry runtime. */
const SAMPLED = 0x1;
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export interface AgentIds {
  readonly traceId: string;
  readonly spanId: string;
  /** Started by another Pi process's tool: it must never rewrite that process's trace. */
  readonly subagent: boolean;
}

export interface TraceContextAccessor {
  /**
   * The open interaction, or ids the next one will start with (`reserve`). Undefined while
   * telemetry is off or not ready, and for traces that are not exported.
   */
  agent(options?: { readonly reserve?: boolean }): AgentIds | undefined;
  /** A running tool's span, for requests that tool makes. */
  toolSpanId(toolCallId: string): string | undefined;
  /**
   * The open compaction's span, for its summary request. Its trace is the running prompt's, or
   * its own for a compaction between prompts.
   */
  compaction(): SpanIds | undefined;
}

export interface SpanIds {
  readonly traceId: string;
  readonly spanId: string;
}

export function isTraceContextAccessor(value: unknown): value is TraceContextAccessor {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<TraceContextAccessor>).agent === "function" &&
    typeof (value as Partial<TraceContextAccessor>).toolSpanId === "function" &&
    typeof (value as Partial<TraceContextAccessor>).compaction === "function"
  );
}

export function formatTraceparent(context: SpanContext): string {
  const flags = (context.traceFlags & 0xff).toString(16).padStart(2, "0");
  return `00-${context.traceId}-${context.spanId}-${flags}`;
}

/** A remote parent from {@link TRACEPARENT_ENV}; malformed or all-zero ids are ignored. */
export function parseTraceparent(value: string | undefined): SpanContext | undefined {
  const match = TRACEPARENT.exec(value?.trim() ?? "");
  if (!match) return undefined;
  const [, traceId = "", spanId = "", flags = "00"] = match;
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return undefined;
  return {
    traceId,
    spanId,
    traceFlags: Number.parseInt(flags, 16) & SAMPLED,
    isRemote: true,
  };
}

/** A configured agent name, when it is a valid one. */
export function configuredAgentName(
  environment: Readonly<Record<string, string | undefined>>,
  subagent: boolean,
): string | undefined {
  const name = environment[subagent ? SUBAGENT_NAME_ENV : AGENT_NAME_ENV]?.trim();
  return name && AGENT_NAME.test(name) ? name : undefined;
}
