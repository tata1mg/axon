/**
 * OpenID Connect token bundle kept in the shared auth file, and its refresh.
 *
 * In OIDC mode the CLI holds the provider's tokens itself: it sends the short-lived access
 * token to the Axon backend and refreshes it directly with the provider's token endpoint.
 * The backend never sees the refresh token and never rotates anything.
 *
 * Bundled into Pi extensions through session.ts, so this module stays Node-compatible:
 * fetch and timers only, no Bun APIs and no build-info import.
 */

/** Refresh this long before the access token expires, so in-flight requests never carry a dead one. */
export const OIDC_REFRESH_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_TOKEN_LENGTH = 64 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;

export interface OidcSession {
  readonly issuer: string;
  readonly clientId: string;
  readonly tokenEndpoint: string;
  readonly accessToken: string;
  readonly refreshToken?: string;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
}

/** The provider refused the refresh token (invalid_grant and friends): the session is over. */
export class OidcRefreshRejectedError extends Error {
  constructor() {
    super("The identity provider rejected the saved refresh token");
    this.name = "OidcRefreshRejectedError";
  }
}

export function isToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_TOKEN_LENGTH &&
    /^[!-~]+$/.test(value)
  );
}

export function isProviderUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return (
      (url.protocol === "https:" || (url.protocol === "http:" && loopback)) &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}

/** Strictly validate a stored bundle; anything else is treated as corrupt. */
export function parseOidcSession(value: unknown): OidcSession | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const { issuer, clientId, tokenEndpoint, accessToken, refreshToken, expiresAt } = record;
  if (
    !isProviderUrl(issuer) ||
    typeof clientId !== "string" ||
    !clientId ||
    !isProviderUrl(tokenEndpoint) ||
    !isToken(accessToken) ||
    (refreshToken !== undefined && !isToken(refreshToken)) ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt)
  ) {
    return undefined;
  }
  return {
    issuer,
    clientId,
    tokenEndpoint,
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    expiresAt,
  };
}

export function needsRefresh(session: OidcSession, now = Date.now()): boolean {
  return session.expiresAt - now <= OIDC_REFRESH_SKEW_MS;
}

/** The JWT `exp` claim, read without verification: only used to schedule refreshes. */
function jwtExpiry(token: string): number | undefined {
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const exp = (claims as { exp?: unknown } | null)?.exp;
    return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

interface SessionBase {
  readonly issuer: string;
  readonly clientId: string;
  readonly tokenEndpoint: string;
}

/** Build a session from a token endpoint response, keeping the old refresh token if none was sent. */
export function sessionFromTokenResponse(
  payload: unknown,
  base: SessionBase,
  previousRefreshToken?: string,
  now = Date.now(),
): OidcSession {
  const record = (payload ?? {}) as Record<string, unknown>;
  const accessToken = record["access_token"];
  if (!isToken(accessToken)) throw new Error("Token response has no access token");
  const refreshToken = isToken(record["refresh_token"])
    ? record["refresh_token"]
    : previousRefreshToken;
  const expiresIn = record["expires_in"];
  const expiresAt =
    typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0
      ? now + expiresIn * 1000
      : (jwtExpiry(accessToken) ?? now + 5 * 60_000);
  return {
    ...base,
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    expiresAt,
  };
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length > MAX_RESPONSE_BYTES) throw new Error("Identity provider response is too large");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Identity provider returned invalid JSON");
  }
}

/** POST a form to the provider's token endpoint as a public client (no secret). */
export async function tokenRequest(
  tokenEndpoint: string,
  form: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const response = await fetch(tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams(form).toString(),
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.any([
      ...(signal === undefined ? [] : [signal]),
      AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ]),
  });
  return { status: response.status, body: await readJson(response) };
}

export function oauthError(body: unknown): string | undefined {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === "string" ? error : undefined;
}

/** Exchange the refresh token for a new access token. Never logs or echoes provider bodies. */
export async function refreshOidcSession(
  session: OidcSession,
  signal?: AbortSignal,
): Promise<OidcSession> {
  if (session.refreshToken === undefined) throw new OidcRefreshRejectedError();
  const { status, body } = await tokenRequest(
    session.tokenEndpoint,
    {
      grant_type: "refresh_token",
      refresh_token: session.refreshToken,
      client_id: session.clientId,
    },
    signal,
  );
  if (status === 400 || status === 401) {
    // invalid_grant: expired, revoked or already used. Anything else at 4xx is still fatal for this token.
    throw new OidcRefreshRejectedError();
  }
  if (status < 200 || status >= 300) {
    throw new Error(`Identity provider token refresh returned HTTP ${status}`);
  }
  return sessionFromTokenResponse(body, session, session.refreshToken);
}
