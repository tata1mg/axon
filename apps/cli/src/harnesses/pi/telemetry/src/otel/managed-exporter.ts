import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

import {
  createOtlpNetworkExportDelegate,
  ExporterMetrics,
  type ExportResponse,
  type IExporterTransport,
  OTLPExporterBase,
} from "@opentelemetry/otlp-exporter-base";
import {
  type IExporterMetricsHelper,
  type ISerializer,
  LogsExporterMetricsHelper,
  MetricsExporterMetricsHelper,
  ProtobufLogsSerializer,
  ProtobufMetricsSerializer,
  ProtobufTraceSerializer,
  TraceExporterMetricsHelper,
} from "@opentelemetry/otlp-transformer";
import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import type { ResourceMetrics } from "@opentelemetry/sdk-metrics";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";

import { logDroppedRotation } from "../../../../../cli/auth/auth-log.ts";
import { loadEncryptedSession, refreshEncryptedSession } from "../../../../../cli/auth/session.ts";
import {
  isTelemetrySessionRejection,
  TelemetryAuthRejections,
  telemetryClientHeaders,
} from "../../../../../cli/auth/telemetry-diagnostics.ts";
import { SERVICE_ENDPOINTS } from "../../../../../product/endpoints.ts";
import { resolveAxonPaths } from "../../../../../product/paths.ts";
import { parseServiceOrigin } from "../../../../../product/service-origin.ts";

const MAX_RESPONSE_BYTES = 65536;
/** Smaller batches gain nothing from compression; captured content compresses several-fold. */
const GZIP_MINIMUM_BYTES = 1024;
const gzipAsync = promisify(gzip);
const RETRYABLE = new Set([429, 502, 503, 504]);

async function boundedBody(response: Response, signal: AbortSignal): Promise<Uint8Array> {
  signal.throwIfAborted();
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES)
    throw new Error("Managed telemetry response too large");
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const abort = (): void => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const item = await reader.read();
      signal.throwIfAborted();
      if (item.done) break;
      length += item.value.byteLength;
      if (length > MAX_RESPONSE_BYTES) throw new Error("Managed telemetry response too large");
      chunks.push(item.value);
    }
  } finally {
    signal.removeEventListener("abort", abort);
    void reader.cancel().catch(() => {});
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** Fixed destination, live session reads, CAS rotation and bounded retries. */
export class ManagedOtlpTransport implements IExporterTransport {
  private readonly stop = new AbortController();
  private readonly paths;

  constructor(
    private readonly url: string,
    home: string,
    private readonly rejections = new TelemetryAuthRejections(),
  ) {
    this.paths = resolveAxonPaths({ AXON_HOME: home });
  }

  async send(data: Uint8Array, timeoutMillis: number): Promise<ExportResponse> {
    const deadline = Date.now() + timeoutMillis;
    const signal = AbortSignal.any([
      this.stop.signal,
      AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMillis))),
    ]);
    let abort: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      return await Promise.race([
        this.sendOperation(data, deadline, signal),
        new Promise<ExportResponse>((resolve) => {
          abort = () =>
            resolve({ status: "failure", error: new Error("Managed telemetry export failed") });
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
        }),
      ]);
    } catch {
      // An already-aborted deadline is an SDK export failure, not a successful batch.
      return { status: "failure", error: new Error("Managed telemetry export failed") };
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
    }
  }

  private async sendOperation(
    data: Uint8Array,
    deadline: number,
    signal: AbortSignal,
  ): Promise<ExportResponse> {
    try {
      // Compressed once for every attempt; the backend accepts gzip and bounds what it inflates.
      const compressed = data.byteLength >= GZIP_MINIMUM_BYTES;
      const body = compressed ? await gzipAsync(data) : Buffer.from(data);
      for (let attempt = 0; attempt < 3; attempt++) {
        signal.throwIfAborted();
        const relayOrigin = process.env["PI_AXON_AUTH_RELAY_URL"];
        const relayKey = process.env["PI_AXON_AUTH_RELAY_KEY"];
        const viaRelay = Boolean(
          relayOrigin && relayKey && new URL(this.url).origin === relayOrigin,
        );
        const session = viaRelay ? relayKey : await loadEncryptedSession(this.paths);
        signal.throwIfAborted();
        if (!session) throw new Error("Missing managed session");
        if (!viaRelay && (await this.rejections.blocks(this.paths, session)))
          throw new Error("Rejected managed session");
        const response = await fetch(this.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${session}`,
            "Content-Type": "application/x-protobuf",
            ...(compressed ? { "Content-Encoding": "gzip" } : {}),
            ...(viaRelay ? {} : telemetryClientHeaders("direct")),
          },
          body,
          redirect: "error",
          cache: "no-store",
          signal,
        });
        try {
          // Only our trusted backend is contacted. A stale batch cannot overwrite a new login.
          const refreshed = response.headers.get("x-session-refresh-token");
          if (
            !viaRelay &&
            refreshed &&
            refreshed.length <= 16384 &&
            /^[\x21-\x7e]+$/.test(refreshed)
          ) {
            // The backend already accepted this batch, and a retry reloads whichever
            // session is stored, so a failed save must not fail the export.
            await refreshEncryptedSession(this.paths, session, refreshed, {
              signal,
              source: "otel_exporter",
            }).catch(async () => {
              await logDroppedRotation(this.paths, "otel_exporter", session, {
                outcome: "save_failed",
              });
              return false;
            });
          }
          if (response.status === 200) {
            return { status: "success", data: await boundedBody(response, signal) };
          }
          // The relay owns its saved session; never suppress a loopback capability after re-login.
          if (!viaRelay && isTelemetrySessionRejection(response)) {
            await this.rejections.record(
              this.paths,
              session,
              "direct",
              new URL(this.url).pathname,
              response,
            );
          }
          if (!RETRYABLE.has(response.status) || attempt === 2) {
            return {
              status: "failure",
              error: new Error(`Managed telemetry returned HTTP ${response.status}`),
            };
          }
          const retryHeader = response.headers.get("retry-after");
          let delay = 250 * 2 ** attempt;
          if (retryHeader !== null) {
            const seconds = Number(retryHeader);
            delay = Number.isFinite(seconds)
              ? Math.max(0, seconds * 1000)
              : Math.max(0, Date.parse(retryHeader) - Date.now());
            if (!Number.isFinite(delay)) delay = 250 * 2 ** attempt;
          }
          if (delay >= deadline - Date.now())
            return {
              status: "failure",
              error: new Error("Managed telemetry retry exceeds deadline"),
            };
          void response.body?.cancel().catch(() => {});
          await sleep(delay, undefined, { signal });
        } finally {
          void response.body?.cancel().catch(() => {});
        }
      }
    } catch {
      // Underlying fetch/filesystem errors can contain credentials or private paths.
      return { status: "failure", error: new Error("Managed telemetry export failed") };
    }
    return { status: "failure", error: new Error("Managed telemetry export failed") };
  }

  shutdown(): void {
    this.stop.abort();
  }
}

export interface ManagedDestinationOptions {
  readonly endpoint: string;
  readonly home: string;
}

function managedDestination(
  signal: string,
  options?: ManagedDestinationOptions,
): { url: string; home: string } | undefined {
  const endpoint = options?.endpoint ?? process.env["PI_ORG_OTEL_MANAGED_ENDPOINT"];
  const home = options?.home ?? process.env["PI_ORG_OTEL_MANAGED_HOME"];
  if (!endpoint && !home) return undefined;
  if (!endpoint || !home || !isAbsolute(home))
    throw new Error("Invalid managed telemetry configuration");
  const suffix = SERVICE_ENDPOINTS.otel.base;
  try {
    if (!endpoint.endsWith(suffix)) throw new Error("Invalid proxy path");
    // The fixed proxy path may live below a deployment mount, never at an
    // arbitrary collector URL. Reuse the CLI base-path safety checks.
    parseServiceOrigin(endpoint.slice(0, -suffix.length), { allowLoopbackHttp: true });
  } catch {
    throw new Error("Invalid managed telemetry destination");
  }
  return { url: `${endpoint}/v1/${signal}`, home };
}

export interface ManagedExporterOptions {
  readonly destination: ManagedDestinationOptions | undefined;
  readonly rejections: TelemetryAuthRejections;
}

function exporter<Internal, Result>(
  signal: string,
  serializer: ISerializer<Internal, Result>,
  metricsHelper: IExporterMetricsHelper<Internal>,
  timeoutMillis: number,
  registerAbort: (abort: () => void) => void,
  options: ManagedExporterOptions,
): OTLPExporterBase<Internal> | undefined {
  const destination = managedDestination(signal, options.destination);
  if (!destination) return undefined;
  const metrics = new ExporterMetrics({
    componentType: "otlp_http",
    metricsHelper,
    url: destination.url,
    meterProvider: undefined,
    responseAttributesFromError: () => ({}),
  });
  const transport = new ManagedOtlpTransport(destination.url, destination.home, options.rejections);
  registerAbort(() => transport.shutdown());
  return new OTLPExporterBase(
    createOtlpNetworkExportDelegate(
      { timeoutMillis, concurrencyLimit: 2, compression: "none" },
      serializer,
      metrics,
      transport,
    ),
  );
}

export function managedTraceExporter(
  timeout: number,
  registerAbort: (abort: () => void) => void,
  options: ManagedExporterOptions,
): OTLPExporterBase<ReadableSpan[]> | undefined {
  return exporter(
    "traces",
    ProtobufTraceSerializer,
    TraceExporterMetricsHelper,
    timeout,
    registerAbort,
    options,
  );
}

export function managedMetricExporter(
  timeout: number,
  registerAbort: (abort: () => void) => void,
  options: ManagedExporterOptions,
): OTLPExporterBase<ResourceMetrics> | undefined {
  return exporter(
    "metrics",
    ProtobufMetricsSerializer,
    MetricsExporterMetricsHelper,
    timeout,
    registerAbort,
    options,
  );
}

export function managedLogExporter(
  timeout: number,
  registerAbort: (abort: () => void) => void,
  options: ManagedExporterOptions,
): OTLPExporterBase<ReadableLogRecord[]> | undefined {
  return exporter(
    "logs",
    ProtobufLogsSerializer,
    LogsExporterMetricsHelper,
    timeout,
    registerAbort,
    options,
  );
}
