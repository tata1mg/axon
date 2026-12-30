import { createHash, randomUUID } from "node:crypto";
import type { AxonPaths } from "../../product/paths.ts";
import {
  type AuthEvent,
  authLogCliVersion,
  authReasonCode,
  logAuthEvent,
  requestIdentifier,
} from "./auth-log.ts";

type TelemetryTransport = "direct" | "relay";

interface TelemetryProcessState {
  /** Identifies the process sending OTLP to Axon for this run, not the machine, user, or session. */
  readonly processId: string;
  directRejections?: TelemetryAuthRejections;
}

// Pi re-evaluates extension modules on /reload, so per-process state cannot live in module scope.
const PROCESS_STATE = Symbol.for("axon.telemetryDiagnostics");
const shared = globalThis as typeof globalThis & { [PROCESS_STATE]?: TelemetryProcessState };
shared[PROCESS_STATE] ??= { processId: randomUUID() };
const processState = shared[PROCESS_STATE];
const telemetryProcessId = processState.processId;
const CLI_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const TELEMETRY_CLIENT_HEADERS = {
  cliVersion: "x-axon-otel-cli-version",
  transport: "x-axon-otel-transport",
  processId: "x-axon-otel-process-id",
} as const;

export function telemetryClientHeaders(transport: TelemetryTransport): Record<string, string> {
  const version = authLogCliVersion();
  return {
    ...(version.length <= 64 && CLI_VERSION.test(version)
      ? { [TELEMETRY_CLIENT_HEADERS.cliVersion]: version }
      : {}),
    [TELEMETRY_CLIENT_HEADERS.transport]: transport,
    [TELEMETRY_CLIENT_HEADERS.processId]: telemetryProcessId,
  };
}

export function isTelemetrySessionRejection(response: Response): boolean {
  return (
    response.status === 401 && response.headers.get("x-axon-otel-error") === "session_rejected"
  );
}

function sessionDigest(session: string): string {
  return createHash("sha256").update(session).digest("hex");
}

/**
 * The backend also rejects sessions for account problems an administrator can fix without a new
 * login (missing user or team), so a rejection pauses export instead of ending it.
 */
const REJECTION_PAUSE_MS = 5 * 60_000;
const MAX_TRACKED_REJECTIONS = 8;

interface Rejection {
  readonly event: AuthEvent;
  retryAt: number;
  logged: boolean;
  writing?: Promise<void> | undefined;
}

/** Pauses export per rejected credential and logs each credential and reason once, across signals. */
export class TelemetryAuthRejections {
  private readonly rejected = new Map<string, Rejection>();

  /** Whether to hold back this batch. Also retries a log write that an earlier batch could not make. */
  async blocks(paths: AxonPaths, session: string): Promise<boolean> {
    if (this.rejected.size === 0) return false;
    const rejection = this.rejected.get(sessionDigest(session));
    if (rejection === undefined) return false;
    await this.log(paths, rejection);
    return Date.now() < rejection.retryAt;
  }

  async record(
    paths: AxonPaths,
    session: string,
    transport: TelemetryTransport,
    endpoint: string,
    response: Response,
    fallbackRequestId?: string,
  ): Promise<void> {
    const id = sessionDigest(session);
    const reason = authReasonCode(response.headers.get("x-axon-auth-reason"));
    const retryAt = Date.now() + REJECTION_PAUSE_MS;
    let rejection = this.rejected.get(id);
    if (rejection !== undefined && rejection.event.reason === reason) {
      rejection.retryAt = retryAt;
    } else {
      const backendId = requestIdentifier(response.headers.get("x-request-id"));
      const requestId =
        backendId === "invalid" ? fallbackRequestId : (backendId ?? fallbackRequestId);
      rejection = {
        event: {
          event: "auth_rejected",
          source: transport === "relay" ? "relay" : "otel_exporter",
          endpoint,
          httpStatus: response.status,
          errorSource: "auth",
          fingerprint: id.slice(0, 12),
          telemetryTransport: transport,
          telemetryProcessId,
          ...(requestId === undefined ? {} : { requestId }),
          ...(reason === undefined ? {} : { reason }),
        },
        retryAt,
        logged: false,
      };
      this.rejected.set(id, rejection);
      if (this.rejected.size > MAX_TRACKED_REJECTIONS) {
        const oldest = this.rejected.keys().next().value;
        if (oldest !== undefined) this.rejected.delete(oldest);
      }
    }
    await this.log(paths, rejection);
  }

  private async log(paths: AxonPaths, rejection: Rejection): Promise<void> {
    if (rejection.logged) return;
    // Concurrent batches share one write, so a slow lock cannot produce duplicate records.
    rejection.writing ??= logAuthEvent(paths, rejection.event).then((written) => {
      rejection.logged = written;
      rejection.writing = undefined;
    });
    await rejection.writing;
  }
}

/** Shared by every direct-export runtime in this process: Pi creates one per session. */
export function directTelemetryRejections(): TelemetryAuthRejections {
  processState.directRejections ??= new TelemetryAuthRejections();
  return processState.directRejections;
}
