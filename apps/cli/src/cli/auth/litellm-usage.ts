import { SERVICE_ENDPOINTS } from "../../product/endpoints.ts";
import { type AccountSession, reply, requestAccountJson } from "./account-request.ts";
import type { SessionRecovery } from "./session-recovery.ts";

const USAGE_PATH = "/_axon/litellm-usage";
const UNAVAILABLE = "Usage is unavailable";

/** Give Pi only today's spend for the signed-in account; `spend` is null when it is unknown. */
export function createUsageRelay(
  session: AccountSession,
  recovery: SessionRecovery,
  protectSecret: (value: string | null | undefined) => void,
): (request: Request, url: URL) => Promise<Response | undefined> {
  return async (request, url) => {
    if (url.pathname !== USAGE_PATH) return undefined;
    if (url.search || request.headers.has("origin") || request.headers.has("sec-fetch-site")) {
      return reply({ detail: "A local Pi request is required" }, 403);
    }
    if (request.method !== "GET") return reply({ detail: "Not found" }, 404);
    try {
      const result = await requestAccountJson(request, session, recovery, protectSecret, {
        endpoint: SERVICE_ENDPOINTS.litellm.usageToday,
        method: "GET",
        timeoutMs: 15_000,
        unavailable: UNAVAILABLE,
      });
      if (result instanceof Response) return result;
      const { date, spend } = (result.payload ?? {}) as { date?: unknown; spend?: unknown };
      if (
        typeof date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        (spend !== null && (typeof spend !== "number" || !Number.isFinite(spend) || spend < 0))
      ) {
        return reply({ detail: UNAVAILABLE }, 503);
      }
      return reply({ date, spend });
    } catch {
      return reply({ detail: UNAVAILABLE }, 503);
    }
  };
}
