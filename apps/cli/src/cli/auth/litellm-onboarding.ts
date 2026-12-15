import { createHmac } from "node:crypto";

import { BUILD_INFO } from "../../build-info.ts";
import { openBrowser } from "../../launcher/browser.ts";
import { resolveServiceUrl, SERVICE_ENDPOINTS } from "../../product/endpoints.ts";
import type { SessionRecovery } from "./session-recovery.ts";

const CONTROL_PATH = "/_axon/litellm-onboarding";
const HEADERS = { "Cache-Control": "no-store" };
const STATUSES = new Set([
  "disabled",
  "not_started",
  "preparing",
  "pending",
  "expired",
  "complete",
  "attention_required",
  "unavailable",
]);

interface OnboardingSession {
  load(signal: AbortSignal): Promise<string | undefined>;
  refresh(
    expected: string,
    refreshed: string,
    source: "relay",
  ): Promise<"saved" | "superseded" | "account_changed">;
}

interface BackendView {
  enabled?: unknown;
  status?: unknown;
  owner_id?: unknown;
  invitation_url?: unknown;
  invitation_expires_at?: unknown;
  dashboard_url?: unknown;
  processing?: unknown;
  reason?: unknown;
}

interface OnboardingView {
  enabled: boolean;
  status: string;
  accountBinding: string | null;
  invitationUrl: string | null;
  expiresAt: string | null;
  dashboardUrl: string | null;
  processing: boolean;
  reason: string | null;
}

function reply(payload: unknown, status = 200): Response {
  return Response.json(payload, { status, headers: HEADERS });
}

function unsafeUrlCharacters(value: string): boolean {
  return /[^!-~]/u.test(value) || value.includes("\\");
}

function dashboardUrl(value: unknown): URL {
  if (typeof value !== "string" || value.length > 4096 || unsafeUrlCharacters(value)) {
    throw new Error("Invalid dashboard URL");
  }
  const url = new URL(value);
  if (
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith("/ui/") ||
    url.pathname.includes("%")
  ) {
    throw new Error("Invalid dashboard URL");
  }
  return url;
}

function invitationUrl(value: unknown, dashboard: URL): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || value.length > 8192 || unsafeUrlCharacters(value)) {
    throw new Error("Invalid invitation URL");
  }
  const url = new URL(value);
  const expected = new URL("onboarding", dashboard);
  const invitationId = url.searchParams.get("invitation_id");
  if (
    url.origin !== expected.origin ||
    url.pathname !== expected.pathname ||
    url.username ||
    url.password ||
    url.hash ||
    Array.from(url.searchParams.keys()).length !== 1 ||
    !invitationId ||
    invitationId.length > 256 ||
    /[^\x21-\x7e]/u.test(invitationId)
  ) {
    throw new Error("Invalid invitation URL");
  }
  return url.toString();
}

/** Narrow, non-logging controls. Neither private Axon sessions nor arbitrary URLs reach Pi. */
export function createOnboardingRelay(
  session: OnboardingSession,
  recovery: SessionRecovery,
  capability: string,
  protectSecret: (value: string | null | undefined) => void,
): (request: Request, url: URL) => Promise<Response | undefined> {
  const binding = (owner: string): string =>
    createHmac("sha256", capability).update(owner).digest("hex");

  const loadView = async (
    request: Request,
    ensure: boolean,
  ): Promise<OnboardingView | Response> => {
    let credential = await session.load(request.signal);
    if (!credential || recovery.isSignedOut(credential))
      return reply({ detail: "Sign in to Axon first" }, 401);
    const endpoint = ensure
      ? SERVICE_ENDPOINTS.litellm.onboardingEnsure
      : SERVICE_ENDPOINTS.litellm.onboarding;
    const upstream = await fetch(resolveServiceUrl(BUILD_INFO.serviceOrigin, endpoint), {
      method: ensure ? "POST" : "GET",
      headers: { Authorization: `Bearer ${credential}` },
      redirect: "error",
      cache: "no-store",
      // Invitation provisioning and SMTP finish inside ensure; status remains a short read.
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(ensure ? 135_000 : 10_000)]),
    });
    const rotated = upstream.headers.get("x-session-refresh-token");
    protectSecret(rotated);
    if (rotated) {
      if ((await session.refresh(credential, rotated, "relay")) !== "saved") {
        await upstream.body?.cancel();
        return reply({ detail: "Axon account changed; check setup again" }, 409);
      }
      credential = rotated;
    }
    if (!upstream.ok) {
      await upstream.body?.cancel();
      return reply(
        { detail: "Dashboard setup is unavailable" },
        [401, 403, 404].includes(upstream.status) ? upstream.status : 503,
      );
    }
    // Only our own small schema is returned; never forward an upstream body or headers verbatim.
    const reader = upstream.body?.getReader();
    if (!reader) return reply({ detail: "Dashboard setup is unavailable" }, 503);
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 16_384) {
          await reader.cancel();
          return reply({ detail: "Dashboard setup is unavailable" }, 503);
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }
    if ((await session.load(request.signal)) !== credential || recovery.isSignedOut(credential)) {
      return reply({ detail: "Axon account changed; check setup again" }, 409);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as BackendView | null;
    if (
      !payload ||
      typeof payload.enabled !== "boolean" ||
      typeof payload.status !== "string" ||
      !STATUSES.has(payload.status)
    ) {
      return reply({ detail: "Dashboard setup is unavailable" }, 503);
    }
    if (!payload.enabled) {
      return {
        enabled: false,
        status: "disabled",
        accountBinding: null,
        invitationUrl: null,
        expiresAt: null,
        dashboardUrl: null,
        processing: false,
        reason: null,
      };
    }
    if (typeof payload.owner_id !== "string" || !/^[1-9][0-9]{0,18}$/u.test(payload.owner_id)) {
      return reply({ detail: "Dashboard setup is unavailable" }, 503);
    }
    const dashboard = dashboardUrl(payload.dashboard_url);
    const invitation = invitationUrl(payload.invitation_url, dashboard);
    protectSecret(invitation);
    const expires =
      typeof payload.invitation_expires_at === "string" ? payload.invitation_expires_at : null;
    const pending =
      payload.status === "pending" && expires !== null && Date.parse(expires) > Date.now();
    return {
      enabled: true,
      status: payload.status,
      accountBinding: binding(payload.owner_id),
      invitationUrl: pending ? invitation : null,
      expiresAt: expires,
      dashboardUrl: dashboard.toString(),
      processing: payload.processing === true,
      reason:
        payload.reason === "administrator_review_required"
          ? payload.reason
          : payload.reason === "temporarily_unavailable"
            ? payload.reason
            : null,
    };
  };

  return async (request, url) => {
    if (url.pathname !== CONTROL_PATH && !url.pathname.startsWith(`${CONTROL_PATH}/`))
      return undefined;
    if (url.search || request.headers.has("origin") || request.headers.has("sec-fetch-site")) {
      return reply({ detail: "A local Pi request is required" }, 403);
    }
    try {
      if (
        (url.pathname === CONTROL_PATH && request.method === "GET") ||
        (url.pathname === `${CONTROL_PATH}/ensure` && request.method === "POST")
      ) {
        const view = await loadView(request, request.method === "POST");
        return view instanceof Response ? view : reply(view);
      }
      if (url.pathname === `${CONTROL_PATH}/open` && request.method === "POST") {
        const text = await request.text();
        if (text.length > 1024) return reply({ detail: "Invalid setup action" }, 400);
        const action = JSON.parse(text) as { accountBinding?: unknown; target?: unknown } | null;
        if (
          !action ||
          typeof action.accountBinding !== "string" ||
          !["setup", "dashboard"].includes(String(action.target))
        ) {
          return reply({ detail: "Invalid setup action" }, 400);
        }
        // Re-fetch under the live account; a cached link is never a browser-open instruction.
        const view = await loadView(request, false);
        if (view instanceof Response) return view;
        if (view.accountBinding !== action.accountBinding)
          return reply({ detail: "Axon account changed" }, 409);
        const target =
          action.target === "setup"
            ? view.invitationUrl
            : view.status === "complete"
              ? view.dashboardUrl
              : null;
        if (!target) return reply({ detail: "Check dashboard setup status again" }, 409);
        await openBrowser(target, request.signal);
        return reply({ opened: true });
      }
      return reply({ detail: "Not found" }, 404);
    } catch {
      // Native browser, fetch, and parsing exceptions can contain setup URLs.
      return reply({ detail: "Could not access dashboard setup; check status and retry" }, 503);
    }
  };
}
