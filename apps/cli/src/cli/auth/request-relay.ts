import { timingSafeEqual } from "node:crypto";
import { createAxonSafehouseConfigurationRelay } from "../../axon-safehouse/configuration-relay.ts";
import type { AxonSafehousePolicy } from "../../axon-safehouse/policy.ts";
import { BUILD_INFO } from "../../build-info.ts";
import { litellmFeatureStates } from "../../harnesses/pi/litellm-features.ts";
import { applyPiDefaults } from "../../harnesses/pi/settings-defaults.ts";
import type { PiHub } from "../../hub/pi-hub.ts";
import type { AxonSafehouseResumeSession } from "../../launcher/contracts.ts";
import { resolveServiceUrl, SERVICE_ENDPOINTS } from "../../product/endpoints.ts";
import type { AxonPaths } from "../../product/paths.ts";
import { createBackupRelay } from "../../sessions/relay.ts";
import { emitProductEvent } from "../../telemetry/product-events.ts";
import { fetchClientConfig } from "../client-config.ts";
import { authReasonCode, fingerprint, logAuthEvent } from "./auth-log.ts";
import { createOnboardingRelay } from "./litellm-onboarding.ts";
import { createUsageRelay } from "./litellm-usage.ts";
import {
  createRelayDiagnostics,
  observeRelayResponse,
  type RelayRequestDiagnostics,
} from "./relay-diagnostics.ts";
import { relayHttpError } from "./relay-http-errors.ts";
import { loadEncryptedSession, refreshEncryptedSession } from "./session.ts";
import {
  createSessionRecovery,
  type SessionRecovery,
  type SessionRecoveryOptions,
} from "./session-recovery.ts";
import {
  isTelemetrySessionRejection,
  TELEMETRY_CLIENT_HEADERS,
  TelemetryAuthRejections,
  telemetryClientHeaders,
} from "./telemetry-diagnostics.ts";
import { type SessionVerificationStatus, verifyEncryptedSession } from "./verification.ts";
import { waitForAuthWork } from "./wait-for-auth.ts";

const MAX_RELAY_REQUEST_BODY_BYTES = 50 * 1024 * 1024;

const REMOVED_REQUEST_HEADERS = [
  "authorization",
  "api-key",
  "x-api-key",
  "cookie",
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "x-session-refresh-token",
  "x-auth-context",
  "x-encrypted-session-data",
  ...Object.values(TELEMETRY_CLIENT_HEADERS),
];
const REMOVED_RESPONSE_HEADERS = [
  "authorization",
  "api-key",
  "x-api-key",
  "set-cookie",
  "content-length",
  "content-encoding",
  "connection",
  "transfer-encoding",
  "new_session_data",
  "x-session-refresh-token",
  "x-auth-context",
  "x-encrypted-session-data",
];

export interface AuthenticatedRequestRelay {
  readonly origin: string;
  readonly capability: string;
  readonly diagnosticsLogFile: string;
  /** Home-relative location shown to users; never the absolute path. */
  readonly diagnosticsLogLabel: string;
  dispose(): void;
}

function relayError(status: number, message: string): Response {
  return Response.json(
    {
      detail: message,
      error: {
        message,
        type: status === 401 ? "authentication_error" : "gateway_error",
      },
    },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

function matchesCapability(value: string, expected: string): boolean {
  const supplied = Buffer.from(value);
  const required = Buffer.from(expected);
  return supplied.length === required.length && timingSafeEqual(supplied, required);
}

function authorizedLocalRequest(request: Request, capability: string): boolean {
  // OpenAI uses Authorization; native Anthropic requests may use x-api-key.
  const authorization = request.headers.get("authorization");
  const apiKey = request.headers.get("x-api-key");
  if (authorization === null && apiKey === null) return false;
  return (
    (authorization === null || matchesCapability(authorization, `Bearer ${capability}`)) &&
    (apiKey === null || matchesCapability(apiKey, capability))
  );
}

type RefreshOutcome = "saved" | "superseded" | "account_changed";

interface RelaySession {
  load(signal: AbortSignal): Promise<string | undefined>;
  refresh(
    expectedSession: string,
    refreshedSession: string,
    source: "relay" | "client_config",
  ): Promise<RefreshOutcome>;
  verify(encryptedSession: string): Promise<SessionVerificationStatus>;
  adoptLostRotation(rejectedSession: string): Promise<boolean>;
}

const MAX_TRACKED_ROTATIONS = 16;

/** Only credential persistence is serialized; upstream requests remain concurrent. */
function createRelaySession(
  paths: AxonPaths,
  protectSecret: (value: string | null | undefined) => void,
): RelaySession {
  let pendingRefresh = Promise.resolve();
  // Concurrent responses can each rotate the same credential, and only the first is saved.
  // Keep the others in memory in case the auth service honours only a later rotation.
  const rotations = new Map<string, string[]>();
  const predecessors = new Map<string, string>();
  const savedRotations = new Map<string, string>();
  const verifications = new Map<string, Promise<SessionVerificationStatus>>();

  function serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = pendingRefresh.then(work);
    // A failed save must fail its request, not poison later requests' refresh waits.
    pendingRefresh = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  function track(predecessor: string, rotation: string): void {
    let siblings = rotations.get(predecessor);
    if (siblings === undefined) {
      siblings = [];
      rotations.set(predecessor, siblings);
      for (const [oldest, forgotten] of rotations) {
        if (rotations.size <= MAX_TRACKED_ROTATIONS) break;
        rotations.delete(oldest);
        savedRotations.delete(oldest);
        for (const token of forgotten) predecessors.delete(token);
      }
    }
    if (!siblings.includes(rotation)) siblings.push(rotation);
    predecessors.set(rotation, predecessor);
  }

  function verify(encryptedSession: string): Promise<SessionVerificationStatus> {
    // Concurrent rejections of one credential share a single verification round trip.
    let verification = verifications.get(encryptedSession);
    if (verification === undefined) {
      verification = verifyEncryptedSession(encryptedSession, paths, {
        onCredential: protectSecret,
        source: "relay_verify",
      }).finally(() => verifications.delete(encryptedSession));
      verifications.set(encryptedSession, verification);
    }
    return verification;
  }

  return {
    async load(signal) {
      while (true) {
        const refresh = pendingRefresh;
        await waitForAuthWork(refresh, signal);
        const session = await loadEncryptedSession(paths);
        protectSecret(session);
        signal.throwIfAborted();
        // A rotation started during the read: wait for it and read the live credential again.
        if (refresh === pendingRefresh) return session;
      }
    },
    refresh(expectedSession, refreshedSession, source) {
      protectSecret(expectedSession);
      protectSecret(refreshedSession);
      track(expectedSession, refreshedSession);
      return serialized(async () => {
        if (await refreshEncryptedSession(paths, expectedSession, refreshedSession, { source })) {
          savedRotations.set(expectedSession, refreshedSession);
          return "saved";
        }
        // Losing a race to a sibling rotation is not an account switch.
        return savedRotations.has(expectedSession) ? "superseded" : "account_changed";
      });
    },
    verify,
    async adoptLostRotation(rejectedSession) {
      const predecessor = predecessors.get(rejectedSession);
      const siblings = predecessor === undefined ? undefined : rotations.get(predecessor);
      if (predecessor === undefined || siblings === undefined) return false;
      for (const candidate of siblings.filter((token) => token !== rejectedSession)) {
        // Try each lost rotation at most once so a stale family cannot loop.
        siblings.splice(siblings.indexOf(candidate), 1);
        // This credential is not the live saved session yet. A read-only probe
        // must not adopt or verify some other credential via the shared file.
        if (
          (await verifyEncryptedSession(candidate, undefined, {
            onCredential: protectSecret,
            source: "relay_verify",
          })) !== "VERIFIED"
        )
          continue;
        // Conditional persistence: never replace a credential another login already changed.
        const adopted = await serialized(() =>
          refreshEncryptedSession(paths, rejectedSession, candidate, { source: "relay" }),
        );
        if (adopted) savedRotations.set(predecessor, candidate);
        return adopted;
      }
      return false;
    },
  };
}

async function forwardManagedRequest(
  request: Request,
  paths: AxonPaths,
  url: URL,
  session: RelaySession,
  recovery: SessionRecovery,
  diagnostic: RelayRequestDiagnostics,
  logLabel: string,
  telemetryRejections?: TelemetryAuthRejections,
): Promise<Response> {
  // Only the bounded request body is replayable. Successful response/SSE bodies stay streaming.
  const body =
    request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
  if (body !== undefined && body.byteLength > MAX_RELAY_REQUEST_BODY_BYTES) {
    return relayError(413, "Axon request is too large.");
  }
  // Recommendations have their own short-lived picker. Recover on the ensuing model
  // request instead of opening a second dialog over that picker.
  const supportsRecovery = url.pathname.startsWith("/litellm/");
  const loginRequired = (): Response =>
    relayError(
      401,
      "Your Axon session is invalid or expired. Your chat is still open. Run axon auth login in another terminal, then retry here.",
    );

  for (let attempt = 0; attempt < 2; attempt += 1) {
    request.signal.throwIfAborted();
    let encryptedSession: string | undefined;
    try {
      // Read the live credential for each attempt; never expose it to Pi.
      encryptedSession = await session.load(request.signal);
    } catch (error) {
      await diagnostic.failure("session_load", error);
      return relayError(
        503,
        "Your saved Axon session could not be read safely. Check the shared authentication file and its permissions, then retry.",
      );
    }
    if (recovery.isSignedOut(encryptedSession)) {
      // Fail fast: a waiting request would hold Pi's prompt open past RPC client timeouts.
      return relayError(
        401,
        'You\'re not signed in to Axon. Choose "Login from browser" or run /axon-login in this chat, then send your message again.',
      );
    }
    if (encryptedSession === undefined) {
      if (
        attempt === 0 &&
        supportsRecovery &&
        (await recovery.recover(request.signal, "signed-out"))
      ) {
        continue;
      }
      return loginRequired();
    }

    if (await telemetryRejections?.blocks(paths, encryptedSession)) return loginRequired();
    diagnostic.attempt(attempt + 1);
    const headers = new Headers(request.headers);
    for (const name of REMOVED_REQUEST_HEADERS) headers.delete(name);
    headers.set("Authorization", `Bearer ${encryptedSession}`);
    headers.set("X-Harness-Id", "pi");
    headers.set("X-Request-Id", diagnostic.requestId);
    if (telemetryRejections) {
      for (const [name, value] of Object.entries(telemetryClientHeaders("relay"))) {
        headers.set(name, value);
      }
    }

    let upstream: Response;
    try {
      upstream = await fetch(
        resolveServiceUrl(BUILD_INFO.serviceOrigin, `${url.pathname}${url.search}`),
        {
          method: request.method,
          headers,
          body,
          redirect: "error",
          cache: "no-store",
          signal: request.signal,
        },
      );
    } catch (error) {
      await diagnostic.failure("upstream_fetch", error);
      return relayError(
        502,
        `Connection error contacting Axon. Check connectivity and retry. Relay diagnostics: ${logLabel} (request ${diagnostic.requestId}).`,
      );
    }

    diagnostic.response(upstream);
    const refreshedSession = upstream.headers.get("x-session-refresh-token");
    // Authentication may rotate the session even if the model returns an error.
    if (refreshedSession) {
      try {
        // Conditional atomic persistence prevents a late response replacing a newer login.
        const outcome = await session.refresh(encryptedSession, refreshedSession, "relay");
        emitProductEvent({
          category: "auth",
          stage: "refresh",
          outcome: outcome === "saved" ? "success" : "skipped",
          ...(outcome === "saved"
            ? {}
            : { reason: outcome === "superseded" ? "conflict" : "account_changed" }),
        });
      } catch (error) {
        await diagnostic.failure("session_refresh", error, upstream.status);
        emitProductEvent({
          category: "auth",
          stage: "refresh",
          outcome: "failed",
          reason: "rotation_failed",
        });
        await upstream.body?.cancel();
        return relayError(503, "Your refreshed Axon session could not be saved safely.");
      }
    }
    if (relayHttpError(upstream.status, upstream.headers)?.errorType === "CloudflareError") {
      await diagnostic.failure("upstream_response", undefined, upstream.status);
      // Browser challenge/denial pages are not useful API responses. Cancel rather
      // than drain them, and never let a cancellation error replace the denial.
      await upstream.body?.cancel().catch(() => {});
      const response = relayError(
        upstream.status,
        `Cloudflare returned an HTML denial or browser challenge for this API request. Contact your Axon administrator to check the security rule; signing in again may not resolve this. Relay diagnostics: ${logLabel} (request ${diagnostic.requestId}).`,
      );
      const retryAfter = upstream.headers.get("retry-after");
      if (retryAfter !== null) response.headers.set("Retry-After", retryAfter);
      return response;
    }
    if (telemetryRejections && isTelemetrySessionRejection(upstream)) {
      const record = telemetryRejections.record(
        paths,
        encryptedSession,
        "relay",
        url.pathname,
        upstream,
        diagnostic.requestId,
      );
      await upstream.body?.cancel().catch(() => {});
      await record;
      // A concurrent request may have rotated this credential. The next pass reads the live one
      // and stops there if it is still the rejected one.
      if (attempt === 0) continue;
      // Do not pass the rejection marker to Pi: its loopback capability remains valid.
      return loginRequired();
    }
    // Only the Axon backend's auth layer sets this; a model provider's 401/403 does not.
    const errorSource = authReasonCode(upstream.headers.get("x-axon-error-source")) ?? null;
    // Every 401, and 403s the auth layer reports (expired subscription, missing team).
    if (upstream.status === 401 || (upstream.status === 403 && errorSource === "auth")) {
      const authReason = authReasonCode(upstream.headers.get("x-axon-auth-reason"));
      await logAuthEvent(paths, {
        event: "auth_rejected",
        source: "relay",
        endpoint: url.pathname,
        httpStatus: upstream.status,
        errorSource,
        ...(authReason === undefined ? {} : { reason: authReason }),
        requestId: diagnostic.requestId,
        fingerprint: fingerprint(encryptedSession),
      });
    }
    if (upstream.status === 401) {
      await diagnostic.failure("upstream_response", undefined, upstream.status);
      await upstream.body?.cancel();
      if (!supportsRecovery) return loginRequired();
      try {
        // A refresh or another terminal's login may already have replaced this
        // credential. Retry once with it before offering another browser login.
        const latestSession = await session.load(request.signal);
        if (attempt === 0 && latestSession !== undefined && latestSession !== encryptedSession) {
          continue;
        }
        const verification = await session.verify(encryptedSession);
        // Another concurrent request may have rotated the token during verification.
        if (attempt === 0) {
          const currentSession = await session.load(request.signal);
          if (currentSession !== undefined && currentSession !== encryptedSession) continue;
        }
        // A model-provider 401 with a valid Axon session is not a reason to log in again.
        if (verification === "VERIFIED") {
          return relayError(
            401,
            "The model service rejected this request; your Axon session is still valid.",
          );
        }
        // The saved rotation may have lost to a concurrent sibling the auth service kept.
        if (attempt === 0 && (await session.adoptLostRotation(encryptedSession))) continue;
      } catch (error) {
        await diagnostic.failure("session_verify", error, upstream.status);
        return relayError(503, "Could not verify your Axon session. Check connectivity and retry.");
      }
      if (attempt === 0 && (await recovery.recover(request.signal))) continue;
      return loginRequired();
    }

    if (upstream.status >= 400) {
      await diagnostic.failure("upstream_response", undefined, upstream.status);
    }
    const responseHeaders = new Headers(upstream.headers);
    for (const name of REMOVED_RESPONSE_HEADERS) responseHeaders.delete(name);
    responseHeaders.set("Cache-Control", "no-store");
    return new Response(
      observeRelayResponse(
        upstream.body,
        diagnostic,
        upstream.status,
        upstream.headers.get("content-type") ?? "",
      ),
      {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: responseHeaders,
      },
    );
  }
  return loginRequired();
}

/** Refresh only the Pi defaults; credentials and filesystem writes stay in the launcher. */
async function refreshPiDefaults(
  request: Request,
  paths: AxonPaths,
  session: RelaySession,
  diagnostic: RelayRequestDiagnostics,
): Promise<Response> {
  let expectedSession = await session.load(request.signal);
  if (expectedSession === undefined) {
    await diagnostic.failure("pi_defaults_refresh", undefined, 401);
    return relayError(401, "Authentication required to refresh Pi defaults.");
  }
  // Pi owns the terminal during reload, so invalid sections are recorded, never printed.
  let piInvalid = false;
  let tuiDefaultModelInvalid = false;
  let failureLogged = false;
  diagnostic.attempt(1);
  const result = await fetchClientConfig(expectedSession, {
    onInvalidSection: (section) => {
      if (section === "pi" || section === "litellmFeatures") piInvalid = true;
      if (section === "tuiDefaultModel") tuiDefaultModelInvalid = true;
    },
    fetcher: async (input, init) => {
      try {
        const response = await fetch(input, {
          ...init,
          signal: AbortSignal.any([request.signal, ...(init?.signal ? [init.signal] : [])]),
        });
        diagnostic.response(response);
        if (!response.ok) {
          failureLogged = true;
          await diagnostic.failure("pi_defaults_refresh", undefined, response.status);
        }
        return response;
      } catch (error) {
        failureLogged = true;
        await diagnostic.failure("pi_defaults_refresh", error);
        throw error;
      }
    },
  });
  // Preserve safe rotations even when the config body is invalid, just as at startup.
  if (result.sessionRefreshToken) {
    const outcome = await session.refresh(
      expectedSession,
      result.sessionRefreshToken,
      "client_config",
    );
    if (outcome !== "saved") {
      await diagnostic.failure("pi_defaults_refresh", undefined, 409);
      return relayError(409, "Pi defaults refresh was superseded.");
    }
    expectedSession = result.sessionRefreshToken;
  }
  const beforeWrite = async () => {
    request.signal.throwIfAborted();
    if ((await session.load(request.signal)) !== expectedSession) {
      throw new Error("Pi defaults account changed during refresh");
    }
  };
  await beforeWrite();
  // An invalid pi or litellmFeatures section is a failed refresh, not "the backend has no defaults".
  if (!result.config || piInvalid) {
    if (!failureLogged) {
      await diagnostic.failure(
        "pi_defaults_refresh",
        new Error("Pi defaults unavailable or invalid"),
        503,
      );
    }
    return relayError(503, "Could not refresh Pi defaults; current settings were preserved.");
  }
  if (result.config.pi) await applyPiDefaults(paths, result.config.pi, { beforeWrite });
  return Response.json(
    {
      applied: result.config.pi !== undefined,
      // Pi applies these to the LITELLM_ENABLE_* variables Axon manages before extensions reload.
      litellmFeatures: litellmFeatureStates(result.config.litellmFeatures),
      // Null clears the TUI default; an invalid section is omitted so Pi keeps the current one.
      ...(tuiDefaultModelInvalid ? {} : { tuiDefaultModel: result.config.tuiDefaultModel ?? null }),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/** A per-launch, capability-protected loopback transport owned by axon, not a provider fork. */
export function startAuthenticatedRequestRelay(
  paths: AxonPaths,
  options: {
    readonly allowPiConfigRefresh?: boolean;
    readonly allowTelemetry?: boolean;
    /** TUI can open the terminal settings editor; RPC reviews are answered on the parent RPC pipe. */
    readonly axonSafehouseUi?: "tui" | "rpc";
    /** Required for filesystem approvals and settings saves; validates the compiled policy. */
    readonly axonSafehouseConfigurationPolicy?: () => Promise<AxonSafehousePolicy>;
    /** Display only: lets /safehouse show administrator grants without refetching. */
    readonly axonSafehouseStartupPolicy?: AxonSafehousePolicy;
    readonly prepareAxonSafehouseRestart?: (session: AxonSafehouseResumeSession) => () => void;
    readonly axonSafehouseOperation?: (request: Request) => Promise<Response>;
    readonly cwd?: string;
    readonly piHub?: PiHub;
    readonly signedOut?: SessionRecoveryOptions["signedOut"];
  } = {},
): AuthenticatedRequestRelay {
  const capability = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const recovery = createSessionRecovery(
    paths,
    options.signedOut === undefined ? {} : { signedOut: options.signedOut },
  );
  const diagnostics = createRelayDiagnostics(paths);
  diagnostics.protectSecret(capability);
  const session = createRelaySession(paths, diagnostics.protectSecret);
  const telemetryRejections = new TelemetryAuthRejections();
  const backupRelay = createBackupRelay(paths);
  // Both interactive surfaces need the access relay. Only TUI may open the terminal editor.
  // Without the invocation's policy check neither surface may offer grants.
  const axonSafehouseConfiguration =
    options.axonSafehouseUi && options.axonSafehouseConfigurationPolicy
      ? createAxonSafehouseConfigurationRelay(
          paths,
          options.cwd ?? process.cwd(),
          options.axonSafehouseConfigurationPolicy,
          options.axonSafehouseUi === "tui" ? options.prepareAxonSafehouseRestart : undefined,
          options.axonSafehouseStartupPolicy,
        )
      : undefined;
  const onboarding = createOnboardingRelay(
    session,
    recovery,
    capability,
    diagnostics.protectSecret,
  );
  const usage = createUsageRelay(session, recovery, diagnostics.protectSecret);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    development: false,
    idleTimeout: 0,
    maxRequestBodySize: MAX_RELAY_REQUEST_BODY_BYTES,
    async error(error) {
      await diagnostics.serverFailure(error);
      return relayError(503, "Axon could not process this request safely");
    },
    async fetch(request, server) {
      if (!authorizedLocalRequest(request, capability)) {
        return relayError(401, "Invalid local Axon request credential");
      }
      const url = new URL(request.url);
      // This is a launcher control call, not a browser endpoint or an upstream route.
      if (url.pathname === "/_axon/hub/open") {
        if (!options.piHub || request.method !== "POST" || url.search) {
          return relayError(404, "Axon endpoint is not available");
        }
        if (
          url.origin !== server.url.origin ||
          request.headers.get("host") !== server.url.host ||
          request.headers.has("origin") ||
          request.headers.has("sec-fetch-site")
        ) {
          return relayError(403, "A local Pi request is required");
        }
        try {
          const launchUrl = await options.piHub.open();
          const headers = { "Cache-Control": "no-store" };
          return launchUrl === undefined
            ? new Response(null, { status: 204, headers })
            : Response.json({ launchUrl }, { headers });
        } catch {
          // Never log or serialize a browser error containing a private link.
          return relayError(503, "Could not open Axon Hub");
        }
      }
      // Setup links bypass request diagnostics and body previews entirely.
      // Capability authentication above still applies to every control request.
      if (
        url.pathname === "/_axon/litellm-usage" ||
        url.pathname === "/_axon/litellm-onboarding" ||
        url.pathname.startsWith("/_axon/litellm-onboarding/")
      ) {
        if (url.origin !== server.url.origin || request.headers.get("host") !== server.url.host) {
          return relayError(403, "A local Pi request is required");
        }
        const response = (await usage(request, url)) ?? (await onboarding(request, url));
        return response ?? relayError(404, "Axon endpoint is not available");
      }
      const diagnostic = diagnostics.start(request, url);
      try {
        // Control calls never wait for authentication work so Pi can approve a pending login.
        const controlResponse = await recovery.handle(request, url);
        if (controlResponse !== undefined) return controlResponse;
        if (url.pathname === "/_axon/axon-safehouse/execute") {
          if (!options.axonSafehouseOperation || request.method !== "POST" || url.search !== "")
            return relayError(404, "Axon endpoint is not available");
          return await options.axonSafehouseOperation(request);
        }
        if (url.pathname.startsWith("/_axon/axon-safehouse/")) {
          if (!axonSafehouseConfiguration) return relayError(404, "Axon endpoint is not available");
          return await axonSafehouseConfiguration.handle(request, url);
        }
        if (url.pathname === "/_axon/pi-defaults/refresh") {
          if (!options.allowPiConfigRefresh || request.method !== "POST" || url.search !== "") {
            return relayError(404, "Axon endpoint is not available");
          }
          try {
            return await refreshPiDefaults(request, paths, session, diagnostic);
          } catch (error) {
            await diagnostic.failure("pi_defaults_refresh", error);
            return relayError(
              503,
              "Could not refresh Pi defaults; current settings were preserved.",
            );
          }
        }
        const backupResponse = await backupRelay(request, url);
        if (backupResponse !== undefined) return backupResponse;
        const telemetryAllowed =
          options.allowTelemetry === true &&
          request.method === "POST" &&
          url.search === "" &&
          /^\/api\/v1\/otel\/v1\/(traces|metrics|logs)$/.test(url.pathname);
        const allowed =
          telemetryAllowed ||
          url.pathname.startsWith("/litellm/") ||
          (url.pathname === SERVICE_ENDPOINTS.models.recommendations && request.method === "POST");
        if (!allowed) return relayError(404, "Axon endpoint is not available");

        return await forwardManagedRequest(
          request,
          paths,
          url,
          session,
          recovery,
          diagnostic,
          diagnostics.logLabel,
          telemetryAllowed ? telemetryRejections : undefined,
        );
      } catch (error) {
        await diagnostic.failure("relay_handler", error);
        // Do not let Bun's development error page disclose request headers or locals.
        return relayError(503, "Axon could not process this request safely");
      }
    },
  });

  return Object.freeze({
    origin: server.url.origin,
    capability,
    diagnosticsLogFile: diagnostics.logFile,
    diagnosticsLogLabel: diagnostics.logLabel,
    dispose: () => {
      axonSafehouseConfiguration?.dispose();
      options.piHub?.dispose();
      recovery.dispose();
      void server.stop(true);
    },
  });
}
