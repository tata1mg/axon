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
  "invited",
  "expired",
  "accepted",
  "attention_required",
  "unavailable",
]);
const REASONS = new Set(["administrator_review_required", "temporarily_unavailable"]);

type BackendAction = "status" | "ensure" | "invitation";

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
  invitation_created_at?: unknown;
  invitation_expires_at?: unknown;
  invitation_accepted_at?: unknown;
  dashboard_url?: unknown;
  created?: unknown;
  processing?: unknown;
  reason?: unknown;
}

/** Keep in sync with the Pi extension's OnboardingView. */
interface OnboardingView {
  enabled: boolean;
  status: string;
  accountBinding: string | null;
  /** Only from ensure/invitation, and only for an unaccepted, unexpired invite. */
  invitationUrl: string | null;
  createdAt: string | null;
  expiresAt: string | null;
  acceptedAt: string | null;
  dashboardUrl: string | null;
  created: boolean;
  processing: boolean;
  reason: string | null;
}

const DISABLED: OnboardingView = Object.freeze({
  enabled: false,
  status: "disabled",
  accountBinding: null,
  invitationUrl: null,
  createdAt: null,
  expiresAt: null,
  acceptedAt: null,
  dashboardUrl: null,
  created: false,
  processing: false,
  reason: null,
});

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

/** Accept only LiteLLM's native onboarding page under the trusted dashboard origin. */
export function invitationUrl(value: unknown, dashboard: URL): string | null {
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

function timestamp(value: unknown): string | null {
  return typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value))
    ? value
    : null;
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
    action: BackendAction,
  ): Promise<OnboardingView | Response> => {
    let credential = await session.load(request.signal);
    if (!credential || recovery.isSignedOut(credential))
      return reply({ detail: "Sign in to Axon first" }, 401);
    const endpoint =
      action === "status"
        ? SERVICE_ENDPOINTS.litellm.onboarding
        : action === "ensure"
          ? SERVICE_ENDPOINTS.litellm.onboardingEnsure
          : SERVICE_ENDPOINTS.litellm.onboardingInvitation;
    const upstream = await fetch(resolveServiceUrl(BUILD_INFO.serviceOrigin, endpoint), {
      method: action === "status" ? "GET" : "POST",
      headers: { Authorization: `Bearer ${credential}` },
      redirect: "error",
      cache: "no-store",
      // Invite generation finishes inside the request; status is a short local read.
      signal: AbortSignal.any([
        request.signal,
        AbortSignal.timeout(action === "status" ? 10_000 : 135_000),
      ]),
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
    if (!payload.enabled) return DISABLED;
    if (typeof payload.owner_id !== "string" || !/^[1-9][0-9]{0,18}$/u.test(payload.owner_id)) {
      return reply({ detail: "Dashboard setup is unavailable" }, 503);
    }
    const dashboard = dashboardUrl(payload.dashboard_url);
    const invitation = invitationUrl(payload.invitation_url, dashboard);
    protectSecret(invitation);
    const expiresAt = timestamp(payload.invitation_expires_at);
    const usable =
      payload.status === "invited" && expiresAt !== null && Date.parse(expiresAt) > Date.now();
    return {
      enabled: true,
      status: payload.status,
      accountBinding: binding(payload.owner_id),
      invitationUrl: usable ? invitation : null,
      createdAt: timestamp(payload.invitation_created_at),
      expiresAt,
      acceptedAt: timestamp(payload.invitation_accepted_at),
      dashboardUrl: dashboard.toString(),
      created: usable && invitation !== null && payload.created === true,
      processing: payload.processing === true,
      reason:
        typeof payload.reason === "string" && REASONS.has(payload.reason) ? payload.reason : null,
    };
  };

  const open = async (request: Request): Promise<Response> => {
    const text = await request.text();
    if (text.length > 10_240) return reply({ detail: "Invalid setup action" }, 400);
    const action = JSON.parse(text) as {
      accountBinding?: unknown;
      target?: unknown;
      url?: unknown;
    } | null;
    if (
      !action ||
      typeof action.accountBinding !== "string" ||
      !["invitation", "dashboard"].includes(String(action.target))
    ) {
      return reply({ detail: "Invalid setup action" }, 400);
    }
    // Re-check the live account; the URL itself must match the trusted dashboard origin.
    const view = await loadView(request, "status");
    if (view instanceof Response) return view;
    if (!view.enabled || view.accountBinding !== action.accountBinding || !view.dashboardUrl)
      return reply({ detail: "Axon account changed" }, 409);
    const dashboard = new URL(view.dashboardUrl);
    const target =
      action.target === "dashboard" ? dashboard.toString() : invitationUrl(action.url, dashboard);
    if (!target) return reply({ detail: "Invalid setup action" }, 400);
    protectSecret(target);
    await openBrowser(target, request.signal);
    return reply({ opened: true });
  };

  return async (request, url) => {
    if (url.pathname !== CONTROL_PATH && !url.pathname.startsWith(`${CONTROL_PATH}/`))
      return undefined;
    if (url.search || request.headers.has("origin") || request.headers.has("sec-fetch-site")) {
      return reply({ detail: "A local Pi request is required" }, 403);
    }
    try {
      let action: BackendAction | undefined;
      if (url.pathname === CONTROL_PATH && request.method === "GET") action = "status";
      else if (url.pathname === `${CONTROL_PATH}/ensure` && request.method === "POST")
        action = "ensure";
      else if (url.pathname === `${CONTROL_PATH}/invitation` && request.method === "POST")
        action = "invitation";
      if (action) {
        const view = await loadView(request, action);
        return view instanceof Response ? view : reply(view);
      }
      if (url.pathname === `${CONTROL_PATH}/open` && request.method === "POST") {
        return await open(request);
      }
      return reply({ detail: "Not found" }, 404);
    } catch {
      // Native browser, fetch, and parsing exceptions can contain setup URLs.
      return reply({ detail: "Could not access dashboard setup; check status and retry" }, 503);
    }
  };
}
