import { BUILD_INFO } from "../../build-info.ts";
import { type EndpointPath, resolveServiceUrl } from "../../product/endpoints.ts";
import type { SessionRecovery } from "./session-recovery.ts";

const MAX_RESPONSE_BYTES = 16_384;

export interface AccountSession {
  load(signal: AbortSignal): Promise<string | undefined>;
  refresh(
    expected: string,
    refreshed: string,
    source: "relay",
  ): Promise<"saved" | "superseded" | "account_changed">;
}

export interface AccountRequest {
  readonly endpoint: EndpointPath;
  readonly method: "GET" | "POST";
  readonly timeoutMs: number;
  /** The only detail Pi sees when the backend fails. */
  readonly unavailable: string;
}

export function reply(payload: unknown, status = 200): Response {
  return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * Fetch a small JSON document for the signed-in account, saving any session rotation first.
 * Returns a ready error response instead when the account is signed out, changed, or unavailable.
 */
export async function requestAccountJson(
  request: Request,
  session: AccountSession,
  recovery: SessionRecovery,
  protectSecret: (value: string | null | undefined) => void,
  options: AccountRequest,
): Promise<{ readonly payload: unknown } | Response> {
  let credential = await session.load(request.signal);
  if (!credential || recovery.isSignedOut(credential))
    return reply({ detail: "Sign in to Axon first" }, 401);
  const upstream = await fetch(resolveServiceUrl(BUILD_INFO.serviceOrigin, options.endpoint), {
    method: options.method,
    headers: { Authorization: `Bearer ${credential}` },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(options.timeoutMs)]),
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
      { detail: options.unavailable },
      [401, 403, 404].includes(upstream.status) ? upstream.status : 503,
    );
  }
  // Callers return only their own small schema; never forward an upstream body or headers verbatim.
  const reader = upstream.body?.getReader();
  if (!reader) return reply({ detail: options.unavailable }, 503);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return reply({ detail: options.unavailable }, 503);
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  if ((await session.load(request.signal)) !== credential || recovery.isSignedOut(credential)) {
    return reply({ detail: "Axon account changed; check setup again" }, 409);
  }
  return { payload: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
}
