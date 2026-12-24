import { afterEach, expect, test } from "bun:test";

import { createUsageRelay } from "../src/cli/auth/litellm-usage.ts";
import type { SessionRecovery } from "../src/cli/auth/session-recovery.ts";

const actualFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = actualFetch;
});

function relay(upstream: () => Response, refreshed: "saved" | "account_changed" = "saved") {
  const requests: Request[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(new Request(input.toString(), init));
    return upstream();
  }) as typeof fetch;
  let credential = "session";
  const handler = createUsageRelay(
    {
      load: async () => credential,
      refresh: async (_expected, next) => {
        if (refreshed === "saved") credential = next;
        return refreshed;
      },
    },
    { isSignedOut: () => false } as unknown as SessionRecovery,
    () => {},
  );
  const call = async (path = "/_axon/litellm-usage", init?: RequestInit) => {
    const url = new URL(`http://127.0.0.1${path}`);
    return handler(new Request(url.toString(), init), url);
  };
  return { call, requests };
}

const usage = { date: "2026-12-23", spend: 2.41, total_tokens: 9, requests: 3, extra: "private" };

test("returns only the date and spend, using the live session", async () => {
  const { call, requests } = relay(() => Response.json(usage));
  const response = await call();
  expect(await response?.json()).toEqual({ date: "2026-12-23", spend: 2.41 });
  expect(response?.headers.get("cache-control")).toBe("no-store");
  expect(new URL(requests[0]?.url ?? "").pathname).toEndWith("/api/v1/litellm/usage/today");
  expect(requests[0]?.headers.get("authorization")).toBe("Bearer session");
});

test("saves a rotated session, and gives nothing to a changed account", async () => {
  const rotated = () => Response.json(usage, { headers: { "x-session-refresh-token": "next" } });
  expect((await relay(rotated).call())?.status).toBe(200);
  expect((await relay(rotated, "account_changed").call())?.status).toBe(409);
});

test("rejects invalid data, failures, and non-local requests", async () => {
  for (const body of [{ ...usage, spend: "2" }, { ...usage, spend: -1 }, { spend: 1 }, null])
    expect((await relay(() => Response.json(body)).call())?.status).toBe(503);
  expect((await relay(() => new Response("secret", { status: 500 })).call())?.status).toBe(503);
  const { call, requests } = relay(() => Response.json(usage));
  expect((await call("/_axon/litellm-usage?x=1"))?.status).toBe(403);
  expect((await call(undefined, { headers: { origin: "https://evil.example" } }))?.status).toBe(
    403,
  );
  expect((await call(undefined, { method: "POST" }))?.status).toBe(404);
  expect(await call("/_axon/other")).toBeUndefined();
  expect(requests).toHaveLength(0);
});
