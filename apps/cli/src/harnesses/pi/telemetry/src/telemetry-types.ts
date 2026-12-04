import type { Attributes, Context, Tracer } from "@opentelemetry/api";

export type LogSeverity = "debug" | "info" | "warn" | "error";

export interface MetricSink {
  count(name: string, value?: number, attributes?: Attributes, unit?: string): void;
  record(name: string, value: number, unit: string, attributes?: Attributes): void;
}

export interface LogSink {
  emit(
    severity: LogSeverity,
    eventName: string,
    body: string,
    attributes?: Attributes,
    context?: Context,
  ): void;
}

/**
 * Lets the next span take ids handed out before it started. A request sent ahead of a prompt
 * (session naming runs on `input`, before the interaction span exists) names its parent with
 * reserved ids; the interaction then starts with exactly those ids.
 */
export interface SpanIdReservation {
  /** Use these ids for the next span created; `traceId` only applies to a root span. */
  prime(ids: { readonly traceId?: string; readonly spanId: string }): void;
  clear(): void;
}

export interface TelemetryRuntime {
  readonly tracer: Tracer;
  /** Absent on test doubles; reserved ids are then never handed out. */
  readonly ids?: SpanIdReservation;
  /** Whether a new root trace is always sampled, so reserved ids are certain to be exported. */
  readonly sampleAll?: boolean;
  readonly metrics: MetricSink;
  readonly logs: LogSink;
  readonly commonAttributes: Attributes;
  shutdown(): Promise<void>;
}
