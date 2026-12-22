import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callbackPage } from "../src/cli/auth/oidc-callback-page.ts";
import {
  browserLogin,
  deviceLogin,
  discoverProvider,
  fetchAuthConfig,
} from "../src/cli/auth/oidc-login.ts";
import type { OidcSession } from "../src/cli/auth/oidc-tokens.ts";
import {
  clearEncryptedSession,
  InvalidSessionContentError,
  loadEncryptedSession,
  saveEncryptedSession,
  saveOidcSession,
} from "../src/cli/auth/session.ts";
import { resolveAxonPaths } from "../src/product/paths.ts";

const roots: string[] = [];
const servers: { stop(force?: boolean): void }[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) server.stop(true);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function paths() {
  const userHome = await mkdtemp(join(tmpdir(), "axon-oidc-"));
  roots.push(userHome);
  return resolveAxonPaths({ AXON_HOME: join(userHome, "axon") }, userHome);
}

/** A tiny OpenID provider: discovery, authorize (auto-approves), device and token endpoints. */
function fakeProvider() {
  const state = {
    tokenRequests: [] as URLSearchParams[],
    refreshStatus: 200,
    issued: 0,
    challenge: undefined as string | undefined,
    devicePolls: 0,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const issuer: string = `http://127.0.0.1:${server.port}`;
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          device_authorization_endpoint: `${issuer}/device`,
        });
      }
      if (url.pathname === "/authorize") {
        // The "browser": approve at once and return to the CLI's loopback redirect.
        state.challenge = url.searchParams.get("code_challenge") ?? undefined;
        const back = new URL(url.searchParams.get("redirect_uri") ?? "");
        back.searchParams.set("code", "auth-code");
        back.searchParams.set("state", url.searchParams.get("state") ?? "");
        return Response.redirect(back.toString(), 302);
      }
      if (url.pathname === "/device") {
        return Response.json({
          device_code: "device-1",
          user_code: "WXYZ-1234",
          verification_uri: `${issuer}/activate`,
          interval: 1,
          expires_in: 600,
        });
      }
      if (url.pathname === "/token") {
        const form = new URLSearchParams(await request.text());
        state.tokenRequests.push(form);
        const grant = form.get("grant_type");
        if (grant === "authorization_code") {
          const verifier = form.get("code_verifier") ?? "";
          const challenge = createHash("sha256").update(verifier).digest("base64url");
          if (form.get("code") !== "auth-code" || challenge !== state.challenge) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
        } else if (grant === "refresh_token") {
          if (state.refreshStatus !== 200) {
            return Response.json({ error: "invalid_grant" }, { status: state.refreshStatus });
          }
        } else if (grant === "urn:ietf:params:oauth:grant-type:device_code") {
          state.devicePolls += 1;
          if (state.devicePolls === 1) {
            return Response.json({ error: "authorization_pending" }, { status: 400 });
          }
        }
        state.issued += 1;
        return Response.json({
          access_token: `access-${state.issued}`,
          refresh_token: `refresh-${state.issued}`,
          expires_in: 300,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(server);
  const issuer = `http://127.0.0.1:${server.port}`;
  return { issuer, state, tokenEndpoint: `${issuer}/token` };
}

function session(
  provider: { issuer: string; tokenEndpoint: string },
  overrides: Partial<OidcSession> = {},
): OidcSession {
  return {
    issuer: provider.issuer,
    clientId: "axon-cli",
    tokenEndpoint: provider.tokenEndpoint,
    accessToken: "access-0",
    refreshToken: "refresh-0",
    expiresAt: Date.now() + 10 * 60_000,
    ...overrides,
  };
}

test("a saved OIDC session yields its access token without contacting the provider", async () => {
  const provider = fakeProvider();
  const axon = await paths();
  await saveOidcSession(axon, session(provider));
  expect(await loadEncryptedSession(axon)).toBe("access-0");
  expect(provider.state.tokenRequests).toHaveLength(0);
});

test("an expiring access token is refreshed once, persisted, and shared by concurrent readers", async () => {
  const provider = fakeProvider();
  const axon = await paths();
  await saveOidcSession(axon, session(provider, { expiresAt: Date.now() + 10_000 }));
  const tokens = await Promise.all([
    loadEncryptedSession(axon),
    loadEncryptedSession(axon),
    loadEncryptedSession(axon),
  ]);
  expect(tokens).toEqual(["access-1", "access-1", "access-1"]);
  expect(provider.state.tokenRequests).toHaveLength(1);
  expect(provider.state.tokenRequests[0]?.get("refresh_token")).toBe("refresh-0");
  expect(provider.state.tokenRequests[0]?.get("client_id")).toBe("axon-cli");
  const saved = JSON.parse(await Bun.file(axon.sharedAuthFile).text());
  expect(saved.axon_oidc_session.refreshToken).toBe("refresh-1");
  // The fresh token is now far from expiry: no further refresh.
  expect(await loadEncryptedSession(axon)).toBe("access-1");
  expect(provider.state.tokenRequests).toHaveLength(1);
});

test("a rejected refresh returns the expired token so the backend asks for sign-in", async () => {
  const provider = fakeProvider();
  provider.state.refreshStatus = 400;
  const axon = await paths();
  await saveOidcSession(axon, session(provider, { expiresAt: Date.now() - 1_000 }));
  expect(await loadEncryptedSession(axon)).toBe("access-0");
  const saved = JSON.parse(await Bun.file(axon.sharedAuthFile).text());
  expect(saved.axon_oidc_session.accessToken).toBe("access-0");
});

test("a provider outage keeps a token that is still valid", async () => {
  const provider = fakeProvider();
  provider.state.refreshStatus = 503;
  const axon = await paths();
  await saveOidcSession(axon, session(provider, { expiresAt: Date.now() + 20_000 }));
  // 503 from the provider is not invalid_grant: the access token still has 20 s left.
  expect(await loadEncryptedSession(axon)).toBe("access-0");
});

test("OIDC takes precedence over DeputyDev's token; logout and axon-auth login clear it", async () => {
  const provider = fakeProvider();
  const axon = await paths();
  await saveEncryptedSession(axon, "legacy-session");
  await saveOidcSession(axon, session(provider));
  expect(await loadEncryptedSession(axon)).toBe("access-0");
  // A later axon-auth login wins again.
  await saveEncryptedSession(axon, "legacy-session-2");
  expect(await loadEncryptedSession(axon)).toBe("legacy-session-2");
  await saveOidcSession(axon, session(provider));
  expect(await clearEncryptedSession(axon)).toBe(true);
  expect(await loadEncryptedSession(axon)).toBeUndefined();
});

test("a corrupt OIDC bundle is reported as repairable content", async () => {
  const axon = await paths();
  await saveEncryptedSession(axon, "legacy");
  const file = JSON.parse(await Bun.file(axon.sharedAuthFile).text());
  await Bun.write(
    axon.sharedAuthFile,
    JSON.stringify({ ...file, axon_oidc_session: { accessToken: 1 } }),
  );
  await expect(loadEncryptedSession(axon)).rejects.toBeInstanceOf(InvalidSessionContentError);
});

test("auth config: older backends mean axon-auth; OIDC settings are validated", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/old") return new Response("missing", { status: 404 });
      if (path === "/bad")
        return Response.json({
          mode: "oidc",
          issuer: "http://evil.example",
          client_id: "x",
          scopes: [],
        });
      return Response.json({
        mode: "oidc",
        issuer: "https://idp.example.com",
        client_id: "axon-cli",
        scopes: ["openid"],
      });
    },
  });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;
  expect(await fetchAuthConfig(`${base}/old`)).toEqual({ mode: "axon_auth" });
  expect(await fetchAuthConfig(`${base}/ok`)).toEqual({
    mode: "oidc",
    issuer: "https://idp.example.com",
    clientId: "axon-cli",
    scopes: ["openid"],
  });
  await expect(fetchAuthConfig(`${base}/bad`)).rejects.toThrow("Invalid sign-in settings");
});

test("browser login completes Authorization Code + PKCE through the loopback redirect", async () => {
  const provider = fakeProvider();
  const config = {
    mode: "oidc" as const,
    issuer: provider.issuer,
    clientId: "axon-cli",
    scopes: ["openid", "offline_access"],
  };
  const metadata = await discoverProvider(provider.issuer);
  const opened: string[] = [];
  const result = await browserLogin(config, metadata, {
    signal: AbortSignal.timeout(10_000),
    announce: () => {},
    // Stand in for the browser: follow the provider's redirect back to the CLI.
    openBrowser: async (url) => {
      opened.push(url);
      void fetch(url);
    },
  });
  expect(result.accessToken).toBe("access-1");
  expect(result.refreshToken).toBe("refresh-1");
  const authorize = new URL(opened[0] ?? "");
  expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authorize.searchParams.get("redirect_uri")).toMatch(
    /^http:\/\/127\.0\.0\.1:\d+\/callback$/,
  );
  expect(provider.state.tokenRequests[0]?.get("redirect_uri")).toBe(
    authorize.searchParams.get("redirect_uri"),
  );
});

test("device login shows a code and polls until approval", async () => {
  const provider = fakeProvider();
  const config = {
    mode: "oidc" as const,
    issuer: provider.issuer,
    clientId: "axon-cli",
    scopes: ["openid"],
  };
  const metadata = await discoverProvider(provider.issuer);
  const messages: string[] = [];
  const result = await deviceLogin(config, metadata, {
    signal: AbortSignal.timeout(10_000),
    announce: (message) => messages.push(message),
    openBrowser: async () => {},
  });
  expect(result.accessToken).toBe("access-1");
  expect(messages.join("\n")).toContain("WXYZ-1234");
  expect(provider.state.devicePolls).toBe(2);
});

test("discovery refuses a document for a different issuer", async () => {
  const provider = fakeProvider();
  await expect(discoverProvider(`${provider.issuer}/other`)).rejects.toThrow();
});

test("loopback callback pages are self-contained, locked down and honest about progress", async () => {
  const approved = callbackPage("approved");
  expect(approved.status).toBe(200);
  expect(approved.headers.get("content-security-policy")).toContain("default-src 'none'");
  const html = await approved.text();
  expect(html).toContain("Sign-in approved");
  // Shown before the code is redeemed, so it must not claim the session is saved.
  expect(html).not.toContain("Signed in");
  expect(html).not.toMatch(/<script|https?:\/\//);
  const cancelled = await callbackPage("cancelled").text();
  expect(cancelled).toContain("<code>axon auth login</code>");
  expect(callbackPage("expired").status).toBe(400);
});
