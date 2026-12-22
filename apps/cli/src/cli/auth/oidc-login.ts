/**
 * Interactive OpenID Connect sign-in for the launcher (Bun only; never bundled into Pi).
 *
 * - Browser (default): Authorization Code + PKCE with a one-shot loopback redirect
 *   (RFC 8252). Same experience as before: the browser opens, the user approves, done.
 * - Device code (`--device`, RFC 8628): for SSH sessions and machines without a browser.
 *   The user opens a URL on any device and enters a short code.
 *
 * The backend publishes which provider and public client to use at /api/v1/auth/config.
 */

import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { callbackPage } from "./oidc-callback-page.ts";
import {
  isProviderUrl,
  type OidcSession,
  oauthError,
  sessionFromTokenResponse,
  tokenRequest,
} from "./oidc-tokens.ts";

const REQUEST_TIMEOUT_MS = 10_000;
const CALLBACK_PATH = "/callback";

export interface AuthConfig {
  readonly mode: "axon_auth" | "oidc";
  readonly issuer?: string;
  readonly clientId?: string;
  readonly scopes?: readonly string[];
}

export interface ProviderMetadata {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly deviceAuthorizationEndpoint?: string;
}

export interface OidcLoginOptions {
  readonly signal: AbortSignal;
  /** Show progress and the device code on the terminal. */
  readonly announce: (message: string) => void;
  readonly openBrowser: (url: string) => Promise<void>;
}

function timeoutSignal(signal?: AbortSignal): AbortSignal {
  return AbortSignal.any([
    ...(signal === undefined ? [] : [signal]),
    AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  ]);
}

async function getJson(
  url: string,
  signal?: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, {
    redirect: "error",
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal: timeoutSignal(signal),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status, body: undefined };
  }
  return { status: response.status, body: await response.json() };
}

/** Ask the backend how to sign in. A backend without the route predates OIDC: axon-auth. */
export async function fetchAuthConfig(endpoint: string, signal?: AbortSignal): Promise<AuthConfig> {
  const { status, body } = await getJson(endpoint, signal);
  if (status === 404) return { mode: "axon_auth" };
  if (status !== 200 || !body || typeof body !== "object") {
    throw new Error(`Sign-in settings request returned HTTP ${status}`);
  }
  const record = body as Record<string, unknown>;
  if (record["mode"] === "axon_auth") return { mode: "axon_auth" };
  const { issuer, client_id: clientId, scopes } = record;
  if (
    record["mode"] !== "oidc" ||
    !isProviderUrl(issuer) ||
    typeof clientId !== "string" ||
    !clientId ||
    !Array.isArray(scopes) ||
    !scopes.every((scope) => typeof scope === "string" && /^[!-~]+$/.test(scope))
  ) {
    throw new Error("Invalid sign-in settings");
  }
  return { mode: "oidc", issuer, clientId, scopes };
}

/** Read the provider's discovery document; its issuer must match exactly (OIDC Discovery 4.3). */
export async function discoverProvider(
  issuer: string,
  signal?: AbortSignal,
): Promise<ProviderMetadata> {
  const { status, body } = await getJson(
    `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
    signal,
  );
  const record = (body ?? {}) as Record<string, unknown>;
  const authorizationEndpoint = record["authorization_endpoint"];
  const tokenEndpoint = record["token_endpoint"];
  const deviceEndpoint = record["device_authorization_endpoint"];
  if (
    status !== 200 ||
    record["issuer"] !== issuer ||
    !isProviderUrl(authorizationEndpoint) ||
    !isProviderUrl(tokenEndpoint) ||
    (deviceEndpoint !== undefined && !isProviderUrl(deviceEndpoint))
  ) {
    throw new Error("Invalid identity provider discovery document");
  }
  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    ...(deviceEndpoint === undefined ? {} : { deviceAuthorizationEndpoint: deviceEndpoint }),
  };
}

function randomUrlSafe(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

function sessionBase(config: AuthConfig, provider: ProviderMetadata) {
  return {
    issuer: provider.issuer,
    clientId: config.clientId ?? "",
    tokenEndpoint: provider.tokenEndpoint,
  };
}

/** Authorization Code + PKCE with a loopback redirect on an ephemeral 127.0.0.1 port. */
export async function browserLogin(
  config: AuthConfig,
  provider: ProviderMetadata,
  options: OidcLoginOptions,
): Promise<OidcSession> {
  const state = randomUrlSafe();
  const verifier = randomUrlSafe(48);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  let settle!: (result: { code: string } | { error: Error }) => void;
  const callback = new Promise<{ code: string } | { error: Error }>((resolve) => {
    settle = resolve;
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== CALLBACK_PATH || request.method !== "GET") {
        return new Response("Not found", { status: 404 });
      }
      // A stray or replayed request without our state is ignored, not fatal.
      if (url.searchParams.get("state") !== state) {
        return callbackPage("expired");
      }
      const code = url.searchParams.get("code");
      if (url.searchParams.get("error") || !code) {
        settle({ error: new Error("Sign-in was cancelled or denied in the browser") });
        return callbackPage("cancelled");
      }
      settle({ code });
      return callbackPage("approved");
    },
  });
  try {
    const redirectUri = `http://127.0.0.1:${server.port}${CALLBACK_PATH}`;
    const authorize = new URL(provider.authorizationEndpoint);
    for (const [name, value] of Object.entries({
      response_type: "code",
      client_id: config.clientId ?? "",
      redirect_uri: redirectUri,
      scope: (config.scopes ?? ["openid"]).join(" "),
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    })) {
      authorize.searchParams.set(name, value);
    }
    try {
      await options.openBrowser(authorize.toString());
      options.announce("Complete sign-in in your browser; waiting for approval...");
    } catch {
      options.announce(`Open this URL in a browser on this machine to sign in:\n  ${authorize}`);
    }
    const aborted = new Promise<never>((_, reject) => {
      if (options.signal.aborted) reject(options.signal.reason);
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    });
    const result = await Promise.race([callback, aborted]);
    if ("error" in result) throw result.error;
    const { status, body } = await tokenRequest(
      provider.tokenEndpoint,
      {
        grant_type: "authorization_code",
        code: result.code,
        redirect_uri: redirectUri,
        client_id: config.clientId ?? "",
        code_verifier: verifier,
      },
      options.signal,
    );
    if (status !== 200) throw new Error(`Token exchange returned HTTP ${status}`);
    return sessionFromTokenResponse(body, sessionBase(config, provider));
  } finally {
    server.stop(true);
  }
}

/** RFC 8628 device authorization: show a code, poll until the user approves elsewhere. */
export async function deviceLogin(
  config: AuthConfig,
  provider: ProviderMetadata,
  options: OidcLoginOptions,
): Promise<OidcSession> {
  if (provider.deviceAuthorizationEndpoint === undefined) {
    throw new Error("This identity provider does not support device sign-in");
  }
  const response = await fetch(provider.deviceAuthorizationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      client_id: config.clientId ?? "",
      scope: (config.scopes ?? ["openid"]).join(" "),
    }).toString(),
    redirect: "error",
    signal: timeoutSignal(options.signal),
  });
  if (!response.ok) throw new Error(`Device sign-in request returned HTTP ${response.status}`);
  const grant = (await response.json()) as Record<string, unknown>;
  const deviceCode = grant["device_code"];
  const userCode = grant["user_code"];
  const verificationUri = grant["verification_uri"];
  const verificationUriComplete = grant["verification_uri_complete"];
  if (
    typeof deviceCode !== "string" ||
    typeof userCode !== "string" ||
    !/^[A-Za-z0-9 -]{1,32}$/.test(userCode) ||
    !isProviderUrl(verificationUri)
  ) {
    throw new Error("Invalid device sign-in response");
  }
  let interval = typeof grant["interval"] === "number" ? Math.max(1, grant["interval"]) : 5;
  options.announce(
    `To sign in, open ${verificationUri} on any device and enter the code:\n\n    ${userCode}\n`,
  );
  if (isProviderUrl(verificationUriComplete)) {
    // Best effort on a desktop; over SSH the printed code is the path.
    await options.openBrowser(verificationUriComplete).catch(() => {});
  }

  while (true) {
    await sleep(interval * 1000, undefined, { signal: options.signal });
    let poll: { status: number; body: unknown };
    try {
      poll = await tokenRequest(
        provider.tokenEndpoint,
        {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: deviceCode,
          client_id: config.clientId ?? "",
        },
        options.signal,
      );
    } catch (error) {
      if (options.signal.aborted) throw error;
      continue; // a transient network failure; keep polling until the overall deadline
    }
    if (poll.status === 200)
      return sessionFromTokenResponse(poll.body, sessionBase(config, provider));
    const error = oauthError(poll.body);
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      interval += 5;
      continue;
    }
    if (error === "access_denied") throw new Error("Sign-in was denied");
    if (error === "expired_token") throw new Error("The sign-in code expired");
    if (poll.status >= 500) continue;
    throw new Error(`Device sign-in returned HTTP ${poll.status}`);
  }
}
