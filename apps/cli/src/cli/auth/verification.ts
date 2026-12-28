import { BUILD_INFO } from "../../build-info.ts";
import { LauncherError } from "../../launcher/errors.ts";
import { LAUNCHER_EXIT_STATUS } from "../../launcher/exit-status.ts";
import { withFileLock } from "../../launcher/file-lock.ts";
import { resolveServiceUrl, SERVICE_ENDPOINTS } from "../../product/endpoints.ts";
import type { AxonPaths } from "../../product/paths.ts";
import { emitProductEvent } from "../../telemetry/product-events.ts";
import {
  type AuthEvent,
  authReasonCode,
  fingerprint,
  logAuthEvent,
  logDroppedRotation,
  requestIdentifier,
} from "./auth-log.ts";
import { createRelayRedactor, relayErrorDetails } from "./relay-error-details.ts";
import { isEncryptedSession, loadEncryptedSession, refreshEncryptedSession } from "./session.ts";

export type SessionVerificationStatus = "VERIFIED" | "NOT_VERIFIED" | "EXPIRED";

export interface SessionVerificationResult {
  readonly status: SessionVerificationStatus;
  /** The server's validated machine-readable reason for a rejected session, when it sent one. */
  readonly reason?: string;
  /** The server's request ID for the deciding verification response, when it sent one. */
  readonly requestId?: string;
}

export interface SessionVerificationOptions {
  readonly onCredential?: (value: string) => void;
  /** Which code path asked, for the local auth log. */
  readonly source?: "verify" | "relay_verify";
  /** Abandons online verification, including its cross-process lock wait, when aborted. */
  readonly signal?: AbortSignal;
}

/** Supplying paths opts into refresh and saves rotations before accepting the session. */
export async function verifyEncryptedSession(
  encryptedSession: string,
  paths?: AxonPaths,
  options: SessionVerificationOptions = {},
): Promise<SessionVerificationStatus> {
  return (await verifyEncryptedSessionDetailed(encryptedSession, paths, options)).status;
}

/** {@link verifyEncryptedSession}, plus the server's reason and request ID for diagnostics. */
export async function verifyEncryptedSessionDetailed(
  encryptedSession: string,
  paths?: AxonPaths,
  options: SessionVerificationOptions = {},
): Promise<SessionVerificationResult> {
  const startedAt = Date.now();
  const source = options.source ?? "verify";
  // Read-only probes pass no paths (and so no log location); only persisted verifications log.
  const logVerification = async (event: Omit<AuthEvent, "event" | "source">) => {
    if (paths) await logAuthEvent(paths, { event: "verify_result", source, ...event });
  };
  // LauncherError causes may also be printed by AXON_DEBUG outside the relay.
  // Preserve a sanitized snapshot, never an original exception holding a token.
  const redactor = createRelayRedactor();
  const protectCredential = (value: string) => {
    redactor.protectSecret(value);
    options.onCredential?.(value);
  };
  const verify = async (): Promise<SessionVerificationResult> => {
    // A concurrent login/refresh must be verified, never overwritten or treated as expired.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      options.signal?.throwIfAborted();
      protectCredential(encryptedSession);
      if (paths) {
        // Check before contacting auth: refreshing an obsolete ancestor can revoke
        // the whole Supabase session, even if a later conditional write is skipped.
        const currentSession = await loadEncryptedSession(paths);
        if (currentSession === undefined)
          throw new Error("Saved session changed during verification");
        encryptedSession = currentSession;
        protectCredential(encryptedSession);
      }
      const response = await fetch(
        resolveServiceUrl(
          BUILD_INFO.serviceOrigin,
          SERVICE_ENDPOINTS.auth.verifyToken,
          paths ? { refresh_expired: true } : undefined,
        ),
        {
          method: "POST",
          headers: { Authorization: `Bearer ${encryptedSession}` },
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.any([
            AbortSignal.timeout(10_000),
            ...(options.signal === undefined ? [] : [options.signal]),
          ]),
        },
      );
      const refreshedSession = response.headers.get("x-session-refresh-token");
      if (refreshedSession !== null) protectCredential(refreshedSession);
      const requestId = requestIdentifier(response.headers.get("x-request-id"));
      let reason = authReasonCode(response.headers.get("x-axon-auth-reason"));
      let status: SessionVerificationStatus | undefined;
      let invalidResponse = false;
      const rejected = response.status === 401 || response.status === 403;
      const unavailable = !response.ok && !rejected;
      if (!response.ok) {
        // A failed lookup can still carry a valid rotation. Discard the body without
        // delaying the credential save below or treating the response as verified.
        void response.body?.cancel().catch(() => {});
        if (rejected) status = "NOT_VERIFIED";
      } else {
        try {
          const payload: unknown = await response.json();
          const value = (payload as { status?: unknown } | null)?.status;
          if (value !== "VERIFIED" && value !== "NOT_VERIFIED" && value !== "EXPIRED") {
            throw new Error("Invalid verification response");
          }
          status = value;
          const bodyReason = (payload as { reason?: unknown }).reason;
          if (status !== "VERIFIED" && bodyReason !== undefined && bodyReason !== null) {
            reason = authReasonCode(typeof bodyReason === "string" ? bodyReason : "");
          }
        } catch {
          // A broken body must not discard a rotation already issued by our backend.
          // Preserve the safe header below, but still fail verification for this request.
          invalidResponse = true;
        }
      }
      if (status === "VERIFIED") reason = undefined;
      const verifyEvent = {
        outcome: status ?? (unavailable ? "unavailable" : "invalid_response"),
        httpStatus: response.status,
        fingerprint: fingerprint(encryptedSession),
        ...(reason === undefined ? {} : { reason }),
        ...(requestId === undefined ? {} : { requestId }),
      };
      // Save a server-issued rotation before any diagnostics I/O: a process killed while
      // logging (host apps SIGTERM short-lived probes) must not lose the rotation.
      if (!paths || refreshedSession === null) await logVerification(verifyEvent);

      if (paths) {
        if (refreshedSession !== null) {
          if (
            (response.ok && status !== undefined && status !== "VERIFIED") ||
            !isEncryptedSession(refreshedSession)
          ) {
            await logVerification(verifyEvent);
            throw new Error("Invalid session refresh response");
          }
          let saved: boolean;
          try {
            saved = await refreshEncryptedSession(paths, encryptedSession, refreshedSession, {
              source,
            });
          } catch (error) {
            // axon-auth has already consumed the old refresh token: this is the
            // forced-logout case the auth log exists to explain.
            await logDroppedRotation(paths, source, encryptedSession, { outcome: "save_failed" });
            await logVerification(verifyEvent);
            emitProductEvent({
              category: "auth",
              stage: "refresh",
              outcome: "failed",
              reason: "rotation_failed",
            });
            throw new LauncherError(
              "Your refreshed Axon session could not be saved safely",
              LAUNCHER_EXIT_STATUS.profileFailure,
              {
                cause: relayErrorDetails(error, redactor).error,
                remediation: "Check permissions on the shared authentication file, then retry.",
              },
            );
          }
          emitProductEvent({
            category: "auth",
            stage: "refresh",
            outcome: saved ? "success" : "skipped",
            ...(saved ? {} : { reason: "conflict" }),
          });
          await logVerification(verifyEvent);
          if (saved) encryptedSession = refreshedSession;
        }
        const currentSession = await loadEncryptedSession(paths);
        if (currentSession !== undefined) protectCredential(currentSession);
        if (currentSession !== encryptedSession) {
          if (currentSession === undefined)
            throw new Error("Saved session changed during verification");
          encryptedSession = currentSession;
          continue;
        }
      }

      if (unavailable) throw new Error("Verification service is unavailable");
      if (invalidResponse || status === undefined) {
        throw new Error("Invalid verification response");
      }
      emitProductEvent({
        category: "auth",
        stage: "verify",
        outcome: status === "VERIFIED" ? "success" : "failed",
        ...(status === "VERIFIED"
          ? {}
          : { reason: status === "EXPIRED" ? "expired" : "invalid_session" }),
        durationMs: Date.now() - startedAt,
      });
      return {
        status,
        ...(reason === undefined ? {} : { reason }),
        ...(requestId === undefined ? {} : { requestId }),
      };
    }
    throw new Error("Saved session kept changing during verification");
  };
  try {
    // Startup checks and recovery in different Axon processes share the same
    // refresh-capable verification lock, independently of the short write lock.
    return paths
      ? await withFileLock(`${paths.sharedAuthLock}.verify`, verify, {
          timeoutMs: 60_000,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
      : await verify();
  } catch (error) {
    emitProductEvent({
      category: "auth",
      stage: "verify",
      outcome: "failed",
      reason: "unavailable",
      durationMs: Date.now() - startedAt,
    });
    if (error instanceof LauncherError) throw error;
    // An outage is not an invalid credential: do not ask users to log in repeatedly.
    throw new LauncherError(
      "Could not verify your Axon session",
      LAUNCHER_EXIT_STATUS.profileFailure,
      {
        cause: relayErrorDetails(error, redactor).error,
        remediation: "Check connectivity and the auth service, then retry.",
      },
    );
  }
}
