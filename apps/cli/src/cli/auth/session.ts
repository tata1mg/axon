import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { withFileLock } from "../../launcher/file-lock.ts";
import { PRODUCT_IDENTITY } from "../../product/identity.ts";
import type { AxonPaths } from "../../product/paths.ts";
import { type AuthEventSource, fingerprint, logAuthEvent } from "./auth-log.ts";
import {
  needsRefresh,
  OidcRefreshRejectedError,
  type OidcSession,
  parseOidcSession,
  refreshOidcSession,
} from "./oidc-tokens.ts";

const AUTH_TOKEN_KEY = "extension_auth_token";
/** OIDC mode: the provider's token bundle. Takes precedence over the axon-auth session. */
const OIDC_SESSION_KEY = "axon_oidc_session";
// A refresh holds the shared lock across one provider round trip (bounded at 10 s).
const OIDC_REFRESH_LOCK_TIMEOUT_MS = 25_000;
export const SESSION_FILE_NAME = PRODUCT_IDENTITY.sharedAuthFileName;
const MAX_SESSION_FILE_BYTES = 1024 * 1024;

/** Repairable file contents, distinct from unsafe entries and filesystem failures. */
export class InvalidSessionContentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidSessionContentError";
  }
}

function sessionPath(paths: AxonPaths): string {
  return paths.sharedAuthFile;
}

async function assertRegularDirectory(directory: string): Promise<void> {
  const directoryStatus = await lstat(directory);
  if (!directoryStatus.isDirectory() || directoryStatus.isSymbolicLink()) {
    throw new Error("Shared authentication directory is not a regular directory");
  }
}

export function isEncryptedSession(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length < MAX_SESSION_FILE_BYTES &&
    /^[!-~]+$/.test(value)
  );
}

async function readSessionFile(
  destination: string,
  recoverInvalidJson = false,
): Promise<Record<string, unknown> | undefined> {
  try {
    const fileStatus = await lstat(destination);
    if (
      !fileStatus.isFile() ||
      fileStatus.isSymbolicLink() ||
      fileStatus.size > MAX_SESSION_FILE_BYTES
    ) {
      throw new Error("Saved session is not a regular file");
    }
    const serialized = await readFile(destination, "utf8");
    let payload: unknown;
    try {
      payload = JSON.parse(serialized);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      if (recoverInvalidJson) return {};
      // Do not retain the parser error: it may contain private session content.
      throw new InvalidSessionContentError("Saved session file is not valid JSON");
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      if (recoverInvalidJson) return {};
      throw new InvalidSessionContentError("Saved session file is not a JSON object");
    }
    return payload as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

async function writeSessionData(destination: string, data: Record<string, unknown>): Promise<void> {
  const serialized = `${JSON.stringify(data)}\n`;
  if (Buffer.byteLength(serialized) > MAX_SESSION_FILE_BYTES) {
    throw new Error("Saved session is too large");
  }
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, serialized, { flag: "wx", mode: 0o600 });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

// Concurrent callers in one process share a single refresh of the same token.
const pendingOidcRefreshes = new Map<string, Promise<string | undefined>>();

/** The saved OIDC bundle's access token, refreshed with the provider shortly before it expires. */
async function oidcAccessToken(paths: AxonPaths, saved: OidcSession): Promise<string | undefined> {
  if (!needsRefresh(saved) || saved.refreshToken === undefined) return saved.accessToken;
  let pending = pendingOidcRefreshes.get(saved.refreshToken);
  if (pending === undefined) {
    pending = refreshSavedOidcSession(paths, saved).finally(() =>
      pendingOidcRefreshes.delete(saved.refreshToken ?? ""),
    );
    pendingOidcRefreshes.set(saved.refreshToken, pending);
  }
  return pending;
}

async function refreshSavedOidcSession(
  paths: AxonPaths,
  stale: OidcSession,
): Promise<string | undefined> {
  const destination = sessionPath(paths);
  let outcome: { readonly previous: OidcSession; readonly next?: OidcSession } | undefined;
  const token = await withFileLock(
    paths.sharedAuthLock,
    async () => {
      // Another process may have refreshed, logged in again or logged out while we waited.
      const data = await readSessionFile(destination);
      const current = parseOidcSession(data?.[OIDC_SESSION_KEY]);
      if (data === undefined || current === undefined) return undefined;
      if (current.accessToken !== stale.accessToken && !needsRefresh(current)) {
        return current.accessToken;
      }
      let next: OidcSession;
      try {
        next = await refreshOidcSession(current);
      } catch (error) {
        // A dead refresh token: hand back the expired access token so the backend answers
        // EXPIRED and the usual sign-in prompt follows. A provider outage keeps a still-valid token.
        if (error instanceof OidcRefreshRejectedError || Date.now() < current.expiresAt) {
          outcome = { previous: current };
          return current.accessToken;
        }
        throw error;
      }
      await writeSessionData(destination, { ...data, [OIDC_SESSION_KEY]: next });
      outcome = { previous: current, next };
      return next.accessToken;
    },
    { timeoutMs: OIDC_REFRESH_LOCK_TIMEOUT_MS },
  );
  // Logged after the shared credential lock is released, so diagnostics never extend it.
  if (outcome !== undefined) {
    await logAuthEvent(paths, {
      event: outcome.next === undefined ? "rotation_dropped" : "rotation_saved",
      source: "oidc_refresh",
      previousFingerprint: fingerprint(outcome.previous.accessToken),
      ...(outcome.next === undefined
        ? { outcome: "refresh_failed" }
        : { fingerprint: fingerprint(outcome.next.accessToken) }),
    });
  }
  return token;
}

/** Save a fresh OIDC sign-in. The axon-auth token, shared with DeputyDev, is left in place. */
export async function saveOidcSession(
  paths: AxonPaths,
  session: OidcSession,
  options: SessionWriteOptions = {},
): Promise<void> {
  const destination = sessionPath(paths);
  await mkdir(paths.sharedAuthDirectory, { recursive: true, mode: 0o700 });
  await assertRegularDirectory(paths.sharedAuthDirectory);
  let previous: OidcSession | undefined;
  await withFileLock(
    paths.sharedAuthLock,
    async () => {
      // A login can repair corrupt JSON, but never unsafe filesystem entries.
      const existing = (await readSessionFile(destination, true)) ?? {};
      previous = parseOidcSession(existing[OIDC_SESSION_KEY]);
      options.signal?.throwIfAborted();
      await writeSessionData(destination, { ...existing, [OIDC_SESSION_KEY]: session });
    },
    options.signal ? { signal: options.signal } : {},
  );
  await logAuthEvent(paths, {
    event: "login_saved",
    source: options.source ?? "login",
    fingerprint: fingerprint(session.accessToken),
    previousFingerprint: fingerprint(previous?.accessToken),
  });
}

/**
 * Read the live credential without exposing it in CLI output or Pi history: the OIDC access
 * token when signed in through an identity provider (refreshed as needed), otherwise
 * DeputyDev's axon-auth extension token.
 */
export async function loadEncryptedSession(paths: AxonPaths): Promise<string | undefined> {
  const destination = sessionPath(paths);
  try {
    await assertRegularDirectory(dirname(destination));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  // The VS Code binary may own this shared file with different permissions.
  const payload = await readSessionFile(destination);
  if (payload !== undefined && Object.hasOwn(payload, OIDC_SESSION_KEY)) {
    const oidc = parseOidcSession(payload[OIDC_SESSION_KEY]);
    if (oidc === undefined) throw new InvalidSessionContentError("Saved OIDC session is invalid");
    return oidcAccessToken(paths, oidc);
  }
  const encryptedSession = payload?.[AUTH_TOKEN_KEY];
  if (encryptedSession === undefined) return undefined;
  if (!isEncryptedSession(encryptedSession)) {
    throw new InvalidSessionContentError("Saved session token is invalid");
  }
  return encryptedSession;
}

export interface SessionWriteOptions {
  readonly signal?: AbortSignal;
  /** Which code path wrote the credential, for the local auth log. */
  readonly source?: AuthEventSource;
}

function storedSession(data: Record<string, unknown> | undefined): string | undefined {
  const value = data?.[AUTH_TOKEN_KEY];
  return typeof value === "string" ? value : undefined;
}

/** Merge only our token into the shared session file and atomically set owner-only permissions. */
async function persistEncryptedSession(
  paths: AxonPaths,
  encryptedSession: string,
  expectedSession: string | undefined,
  options: SessionWriteOptions,
): Promise<boolean> {
  if (!isEncryptedSession(encryptedSession)) throw new Error("Invalid encrypted session");
  const { signal } = options;
  const destination = sessionPath(paths);
  await mkdir(paths.sharedAuthDirectory, { recursive: true, mode: 0o700 });
  await assertRegularDirectory(paths.sharedAuthDirectory);

  let previousSession: string | undefined;
  const saved = await withFileLock(
    paths.sharedAuthLock,
    async () => {
      // A selected browser login can repair corrupt JSON, but never unsafe filesystem entries.
      const existingData = await readSessionFile(destination, expectedSession === undefined);
      previousSession = storedSession(existingData);
      // A late response must not overwrite a newer login or another process's refresh.
      if (expectedSession !== undefined && existingData?.[AUTH_TOKEN_KEY] !== expectedSession) {
        return false;
      }
      signal?.throwIfAborted();
      const data: Record<string, unknown> = { ...existingData, [AUTH_TOKEN_KEY]: encryptedSession };
      // A new axon-auth login replaces any OIDC sign-in, which would otherwise take precedence.
      if (expectedSession === undefined) delete data[OIDC_SESSION_KEY];
      const serialized = `${JSON.stringify(data)}\n`;
      if (Buffer.byteLength(serialized) > MAX_SESSION_FILE_BYTES) {
        throw new Error("Saved session is too large");
      }
      const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
      try {
        await writeFile(temporary, serialized, { flag: "wx", mode: 0o600 });
        signal?.throwIfAborted();
        await rename(temporary, destination);
      } finally {
        await rm(temporary, { force: true });
      }
      return true;
    },
    signal ? { signal } : {},
  );
  // Logged after the shared credential lock is released, so diagnostics never extend it.
  const source = options.source ?? "unknown";
  await logAuthEvent(
    paths,
    expectedSession === undefined
      ? {
          event: "login_saved",
          source,
          fingerprint: fingerprint(encryptedSession),
          previousFingerprint: fingerprint(previousSession),
        }
      : {
          event: saved ? "rotation_saved" : "rotation_conflict",
          source,
          fingerprint: fingerprint(encryptedSession),
          previousFingerprint: fingerprint(expectedSession),
          ...(saved ? {} : { currentFingerprint: fingerprint(previousSession) }),
        },
  );
  return saved;
}

export async function saveEncryptedSession(
  paths: AxonPaths,
  encryptedSession: string,
  expectedSession?: string,
  options: SessionWriteOptions = {},
): Promise<void> {
  await persistEncryptedSession(paths, encryptedSession, expectedSession, options);
}

/** Clear the shared local credential, preserving DeputyDev's unrelated settings. */
export async function clearEncryptedSession(
  paths: AxonPaths,
  options: Pick<SessionWriteOptions, "source"> = {},
): Promise<boolean> {
  const destination = sessionPath(paths);
  try {
    await assertRegularDirectory(paths.sharedAuthDirectory);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }

  let clearedSession: string | undefined;
  const cleared = await withFileLock(paths.sharedAuthLock, async () => {
    const data = await readSessionFile(destination);
    if (!data || (!Object.hasOwn(data, AUTH_TOKEN_KEY) && !Object.hasOwn(data, OIDC_SESSION_KEY))) {
      return false;
    }
    clearedSession = storedSession(data) ?? parseOidcSession(data[OIDC_SESSION_KEY])?.accessToken;
    delete data[AUTH_TOKEN_KEY];
    delete data[OIDC_SESSION_KEY];
    const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(data)}\n`, { flag: "wx", mode: 0o600 });
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
    return true;
  });
  if (cleared) {
    await logAuthEvent(paths, {
      event: "session_cleared",
      source: options.source ?? "unknown",
      previousFingerprint: fingerprint(clearedSession),
    });
  }
  return cleared;
}

/** Rotate only the credential that produced this response, never a newer login. */
export async function refreshEncryptedSession(
  paths: AxonPaths,
  expectedSession: string,
  refreshedSession: string,
  options: AbortSignal | SessionWriteOptions = {},
): Promise<boolean> {
  return persistEncryptedSession(
    paths,
    refreshedSession,
    expectedSession,
    options instanceof AbortSignal ? { signal: options } : options,
  );
}
