import { createHash } from "node:crypto";
import { join } from "node:path";

import { detectLaunchHost } from "../../harnesses/pi/launch-host.ts";
import type { AxonPaths } from "../../product/paths.ts";
import { appendBoundedLog } from "./bounded-log.ts";

/**
 * Local, append-only history of the shared credential, so a forced logout can be reconstructed:
 * which process rotated, dropped or cleared which credential, and what the server said.
 *
 * This module is bundled into Pi extensions (session backups, OTel exporter), so it must stay
 * Node-compatible and must not import build-info: that module validates the service origin at
 * load time, which could break an extension that never needed it.
 */

declare const BUILD_VERSION: string;

export type AuthEventSource =
  | "relay"
  | "relay_verify"
  | "verify"
  | "client_config"
  | "pi_startup"
  | "telemetry_init"
  | "catalog"
  | "sessions_api"
  | "otel_exporter"
  | "login"
  | "logout"
  | "unknown";

export type AuthEventName =
  | "rotation_saved"
  | "rotation_conflict"
  | "rotation_dropped"
  | "login_saved"
  | "session_cleared"
  | "verify_result"
  | "auth_rejected";

export interface AuthEvent {
  readonly event: AuthEventName;
  readonly source: AuthEventSource;
  /** Always a value from {@link fingerprint}, never a credential. */
  readonly fingerprint?: string | null;
  readonly previousFingerprint?: string | null;
  /** The credential in the shared file when a conditional rotation lost. */
  readonly currentFingerprint?: string | null;
  readonly outcome?: string;
  readonly httpStatus?: number;
  /** Already validated with {@link authReasonCode}. */
  readonly reason?: string;
  readonly requestId?: string;
  /** URL path only, never a query string. */
  readonly endpoint?: string;
  readonly errorSource?: string | null;
  readonly telemetryTransport?: "direct" | "relay";
  readonly telemetryProcessId?: string;
}

const MAX_AUTH_LOG_BYTES = 1024 * 1024;
const REASON_PATTERN = /^[a-z0-9_]{1,64}$/;
// Matches the backend's SAFE_IDENTIFIER, so every ID it echoes is kept.
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:/-]{1,128}$/;

/** First 12 hex characters of SHA-256: correlates credentials without revealing any part of them. */
export function fingerprint(token: string | null | undefined): string | null {
  if (typeof token !== "string" || token.length === 0) return null;
  return createHash("sha256").update(token).digest("hex").slice(0, 12);
}

/** A server-provided machine-readable code, or `"invalid"` for anything else (never echoed). */
export function authReasonCode(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  return REASON_PATTERN.test(value) ? value : "invalid";
}

/** A server-provided request identifier, or `"invalid"` for anything that could carry other data. */
export function requestIdentifier(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  return REQUEST_ID_PATTERN.test(value) ? value : "invalid";
}

export function authLogCliVersion(): string {
  // Compiled launchers define BUILD_VERSION; Pi extensions inherit the launcher's version.
  if (typeof BUILD_VERSION !== "undefined") return BUILD_VERSION;
  return process.env["PI_AXON_CLI_VERSION"] || "0.1.0-dev";
}

/**
 * Best effort: never throws and waits at most a short lock timeout.
 * Resolves to whether the event was written.
 */
export async function logAuthEvent(paths: AxonPaths, event: AuthEvent): Promise<boolean> {
  try {
    const record: Record<string, unknown> = {
      schemaVersion: 1,
      timestamp: new Date().toISOString(),
      pid: process.pid,
      cliVersion: authLogCliVersion().slice(0, 64),
      host: detectLaunchHost(),
    };
    for (const [key, value] of Object.entries(event)) {
      if (value === undefined) continue;
      record[key] = key === "endpoint" && typeof value === "string" ? value.slice(0, 512) : value;
    }
    return await appendBoundedLog(
      join(paths.locks, "auth-log.lock"),
      join(paths.logs, "auth.log"),
      `${JSON.stringify(record)}\n`,
      { maxBytes: MAX_AUTH_LOG_BYTES, timeoutMs: 150, retryDelayMs: 10 },
    );
  } catch {
    // Diagnostics must never affect authentication.
    return false;
  }
}

/** A server-issued rotation was discarded: a non-2xx response carried it, or saving it failed. */
export async function logDroppedRotation(
  paths: AxonPaths,
  source: AuthEventSource,
  usedSession: string,
  details: { readonly outcome: "http_error" | "save_failed"; readonly httpStatus?: number },
): Promise<void> {
  await logAuthEvent(paths, {
    event: "rotation_dropped",
    source,
    fingerprint: fingerprint(usedSession),
    ...details,
  });
}
