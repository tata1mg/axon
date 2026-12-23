import { afterEach, expect, mock, test } from "bun:test";

import type { SessionRecovery } from "../src/cli/auth/session-recovery.ts";

const opened: string[] = [];
mock.module("../src/launcher/browser.ts", () => ({
  openBrowser: async (url: string) => {
    opened.push(url);
  },
}));
const { createOnboardingRelay } = await import("../src/cli/auth/litellm-onboarding.ts");

interface RelayView {
  enabled?: boolean;
  status?: string;
  accountBinding?: string | null;
  invitationUrl?: string | null;
  createdAt?: string | null;
  expiresAt?: string | null;
  created?: boolean;
}

const DASHBOARD = "https://axon.example/litellm-admin/ui/";
const INVITE = `${DASHBOARD}onboarding?invitation_id=private-token`;
const LATER = new Date(Date.now() + 86_400_000).toISOString();
const actualFetch = globalThis.fetch;
const calls: { method: string; path: string }[] = [];

function backend(views: Record<string, unknown>): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input.toString(), init);
    const path = new URL(request.url).pathname;
    calls.push({ method: request.method, path });
    return Response.json(views[`${request.method} ${path}`] ?? {}, {
      status: views[`${request.method} ${path}`] ? 200 : 404,
    });
  }) as typeof fetch;
}

function relay() {
  const secrets: (string | null | undefined)[] = [];
  const handler = createOnboardingRelay(
    { load: async () => "session", refresh: async () => "saved" },
    { isSignedOut: () => false } as unknown as SessionRecovery,
    "capability",
    (value) => secrets.push(value),
  );
  const call = async (method: string, path: string, body?: unknown) => {
    const url = new URL(`http://127.0.0.1${path}`);
    const response = await handler(
      new Request(url.toString(), {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      url,
    );
    return { status: response?.status, body: (await response?.json()) as RelayView };
  };
  return { call, secrets };
}

const base = { enabled: true, owner_id: "42", dashboard_url: DASHBOARD };
const created = {
  ...base,
  status: "invited",
  created: true,
  invitation_url: INVITE,
  invitation_created_at: new Date().toISOString(),
  invitation_expires_at: LATER,
};
const recorded = {
  ...base,
  status: "invited",
  invitation_created_at: created.invitation_created_at,
};

afterEach(() => {
  globalThis.fetch = actualFetch;
  calls.length = 0;
  opened.length = 0;
});

test("automatic ensure returns a generated link exactly as the backend created it", async () => {
  backend({ "POST /api/v1/litellm/onboarding/ensure": created });
  const { call, secrets } = relay();
  const { status, body } = await call("POST", "/_axon/litellm-onboarding/ensure");
  expect(status).toBe(200);
  expect(body.status).toBe("invited");
  expect(body.created).toBe(true);
  expect(body.invitationUrl).toBe(INVITE);
  expect(body.expiresAt).toBe(LATER);
  expect(typeof body.accountBinding).toBe("string");
  expect(body.accountBinding).not.toBe("42");
  expect(secrets).toContain(INVITE);
});

test("a recorded invite yields no link and the explicit route always generates", async () => {
  backend({
    "POST /api/v1/litellm/onboarding/ensure": recorded,
    "POST /api/v1/litellm/onboarding/invitation": created,
  });
  const { call } = relay();
  const automatic = await call("POST", "/_axon/litellm-onboarding/ensure");
  expect(automatic.body.invitationUrl).toBeNull();
  expect(automatic.body.created).toBe(false);
  expect(automatic.body.createdAt).toBe(created.invitation_created_at);
  const explicit = await call("POST", "/_axon/litellm-onboarding/invitation");
  expect(explicit.body.invitationUrl).toBe(INVITE);
  expect(calls.map((entry) => entry.path)).toEqual([
    "/api/v1/litellm/onboarding/ensure",
    "/api/v1/litellm/onboarding/invitation",
  ]);
});

test("expired or foreign-origin links are never returned", async () => {
  backend({
    "POST /api/v1/litellm/onboarding/ensure": {
      ...created,
      invitation_expires_at: "2000-01-01T00:00:00Z",
    },
    "POST /api/v1/litellm/onboarding/invitation": {
      ...created,
      invitation_url: "https://evil.example/ui/onboarding?invitation_id=x",
    },
  });
  const { call } = relay();
  expect((await call("POST", "/_axon/litellm-onboarding/ensure")).body.invitationUrl).toBeNull();
  expect((await call("POST", "/_axon/litellm-onboarding/invitation")).status).toBe(503);
});

test("open validates the account and the invite link origin", async () => {
  backend({ "GET /api/v1/litellm/onboarding": recorded });
  const { call } = relay();
  const { body: view } = await call("GET", "/_axon/litellm-onboarding");
  const binding = view.accountBinding;

  expect(
    (
      await call("POST", "/_axon/litellm-onboarding/open", {
        accountBinding: binding,
        target: "invitation",
        url: INVITE,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await call("POST", "/_axon/litellm-onboarding/open", {
        accountBinding: binding,
        target: "dashboard",
      })
    ).status,
  ).toBe(200);
  expect(opened).toEqual([INVITE, DASHBOARD]);

  const rejected = [
    { accountBinding: "other", target: "invitation", url: INVITE },
    {
      accountBinding: binding,
      target: "invitation",
      url: "https://evil.example/ui/onboarding?invitation_id=x",
    },
    { accountBinding: binding, target: "invitation", url: `${INVITE}&next=https://evil.example` },
    { accountBinding: binding, target: "invitation" },
    { accountBinding: binding, target: "anything" },
  ];
  for (const action of rejected) {
    expect((await call("POST", "/_axon/litellm-onboarding/open", action)).status).not.toBe(200);
  }
  expect(opened).toHaveLength(2);
});

test("disabled onboarding exposes nothing", async () => {
  backend({ "POST /api/v1/litellm/onboarding/ensure": { enabled: false, status: "disabled" } });
  const { body } = await relay().call("POST", "/_axon/litellm-onboarding/ensure");
  expect(body).toMatchObject({ enabled: false, status: "disabled", invitationUrl: null });
});

test("the invite card shows the whole link and actions at every width", async () => {
  const { inviteCard } = await import(
    "../src/harnesses/pi/resources/extensions/axon-litellm-onboarding.ts"
  );
  const { visibleWidth } = await import("@earendil-works/pi-tui");
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  const invitation = { accountBinding: "binding", url: INVITE, expiresAt: LATER };
  for (const width of [30, 44, 60, 120]) {
    const lines = inviteCard(theme as never, invitation, width);
    expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
    expect(lines.join("").replaceAll(/[│ ]/g, "")).toContain(INVITE);
    expect(lines.join(" ")).toContain("/axon-litellm");
    expect(lines.join(" ")).toContain("LiteLLM dashboard is ready");
  }
});

test("a recorded pending invite is re-offered and acceptance is reported", async () => {
  const pending = { ...created, created: false };
  const accepted = {
    ...recorded,
    status: "accepted",
    invitation_accepted_at: LATER,
    invitation_url: INVITE,
  };
  backend({ "POST /api/v1/litellm/onboarding/ensure": pending });
  const { call } = relay();
  const reoffered = await call("POST", "/_axon/litellm-onboarding/ensure");
  expect(reoffered.body).toMatchObject({
    status: "invited",
    created: false,
    invitationUrl: INVITE,
  });

  backend({ "POST /api/v1/litellm/onboarding/ensure": accepted });
  const active = await call("POST", "/_axon/litellm-onboarding/ensure");
  // An accepted invite never exposes a link, even if one were sent.
  expect(active.body).toMatchObject({ status: "accepted", acceptedAt: LATER, invitationUrl: null });

  backend({ "POST /api/v1/litellm/onboarding/ensure": { ...recorded, status: "expired" } });
  expect((await call("POST", "/_axon/litellm-onboarding/ensure")).body.status).toBe("expired");
});

test("returning-user cards list the dashboard and invite commands", async () => {
  const { statusCard, subcommandCompletions } = await import(
    "../src/harnesses/pi/resources/extensions/axon-litellm-onboarding.ts"
  );
  const { visibleWidth } = await import("@earendil-works/pi-tui");
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  for (const status of ["accepted", "expired", "invited", "other"] as const) {
    for (const width of [30, 60, 120]) {
      const lines = statusCard(theme as never, status, width);
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
      const text = lines.join(" ");
      expect(text).toContain("/axon-litellm dashboard");
      expect(text).toContain("/axon-litellm invite");
    }
  }
  expect(statusCard(theme as never, "accepted", 80).join(" ")).toContain("dashboard active");
  const review = statusCard(theme as never, "attention_required", 80).join(" ");
  expect(review).toContain("/axon-litellm dashboard");
  expect(review).not.toContain("/axon-litellm invite");
  expect(subcommandCompletions("")?.map((item) => item.value)).toEqual([
    "dashboard",
    "invite",
    "open",
    "copy",
    "dismiss",
  ]);
  expect(subcommandCompletions("d")?.map((item) => item.value)).toEqual(["dashboard", "dismiss"]);
  expect(subcommandCompletions("zzz")).toBeNull();
});
