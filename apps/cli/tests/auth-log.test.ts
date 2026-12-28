import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  authReasonCode,
  fingerprint,
  logAuthEvent,
  requestIdentifier,
} from "../src/cli/auth/auth-log.ts";
import { rejectedSessionMessage } from "../src/cli/auth/ensure-session.ts";
import {
  clearEncryptedSession,
  loadEncryptedSession,
  refreshEncryptedSession,
  saveEncryptedSession,
} from "../src/cli/auth/session.ts";
import { verifyEncryptedSessionDetailed } from "../src/cli/auth/verification.ts";
import { fetchClientConfig } from "../src/cli/client-config.ts";
import { fetchPublishedCatalog } from "../src/hub/catalog-client.ts";
import { type AxonPaths, resolveAxonPaths } from "../src/product/paths.ts";

const roots: string[] = [];
async function fixture(): Promise<AxonPaths> {
  const userHome = await mkdtemp(join(tmpdir(), "axon-auth-log-"));
  roots.push(userHome);
  return resolveAxonPaths({ AXON_HOME: join(userHome, ".axon") }, userHome);
}

async function records(paths: AxonPaths): Promise<Record<string, unknown>[]> {
  const text = await Bun.file(join(paths.logs, "auth.log")).text();
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("fingerprints are the first 12 hex characters of SHA-256", () => {
  const expected = createHash("sha256").update("some-token").digest("hex").slice(0, 12);
  expect(fingerprint("some-token")).toBe(expected);
  expect(fingerprint(undefined)).toBeNull();
  expect(fingerprint("")).toBeNull();
});

test("server-provided reasons and request IDs are validated before logging", () => {
  expect(authReasonCode("refresh_token_already_used")).toBe("refresh_token_already_used");
  expect(authReasonCode("Bearer abc.def")).toBe("invalid");
  expect(authReasonCode("a".repeat(65))).toBe("invalid");
  expect(authReasonCode(null)).toBeUndefined();
  expect(requestIdentifier("1a2b-3c")).toBe("1a2b-3c");
  // The backend accepts and echoes "/" in request IDs too.
  expect(requestIdentifier("svc/abc-123")).toBe("svc/abc-123");
  expect(requestIdentifier("id with spaces")).toBe("invalid");
  expect(requestIdentifier(null)).toBeUndefined();
});

test("writes owner-only JSONL records with process context", async () => {
  const paths = await fixture();
  await logAuthEvent(paths, {
    event: "rotation_dropped",
    source: "catalog",
    outcome: "http_error",
    httpStatus: 502,
    fingerprint: "0123456789ab",
  });
  const [record] = await records(paths);
  expect(record).toMatchObject({
    schemaVersion: 1,
    pid: process.pid,
    event: "rotation_dropped",
    source: "catalog",
    outcome: "http_error",
    httpStatus: 502,
    fingerprint: "0123456789ab",
  });
  expect(typeof record?.["timestamp"]).toBe("string");
  expect(typeof record?.["cliVersion"]).toBe("string");
  expect(typeof record?.["host"]).toBe("string");
  expect((await stat(join(paths.logs, "auth.log"))).mode & 0o777).toBe(0o600);
  expect((await stat(paths.logs)).mode & 0o777).toBe(0o700);
});

test("rotates a full log to a single .1 generation", async () => {
  const paths = await fixture();
  const logFile = join(paths.logs, "auth.log");
  await mkdir(paths.logs, { recursive: true, mode: 0o700 });
  await writeFile(logFile, `${"x".repeat(1024 * 1024 - 10)}\n`, { mode: 0o600 });
  await logAuthEvent(paths, { event: "session_cleared", source: "logout" });
  expect((await stat(`${logFile}.1`)).size).toBe(1024 * 1024 - 9);
  expect((await records(paths)).map((record) => record["event"])).toEqual(["session_cleared"]);
});

test("never throws when the log cannot be written", async () => {
  const paths = await fixture();
  // A regular file where the log directory should be.
  await mkdir(paths.home, { recursive: true });
  await writeFile(paths.logs, "not a directory");
  await logAuthEvent(paths, { event: "session_cleared", source: "logout" });
  await logAuthEvent({} as AxonPaths, { event: "session_cleared", source: "logout" });
  // A symlinked log is refused rather than followed.
  const other = await fixture();
  await mkdir(other.logs, { recursive: true, mode: 0o700 });
  await Bun.write(join(other.home, "target"), "");
  await Bun.$`ln -s ${join(other.home, "target")} ${join(other.logs, "auth.log")}`.quiet();
  await logAuthEvent(other, { event: "session_cleared", source: "logout" });
  expect(await Bun.file(join(other.home, "target")).text()).toBe("");
});

test("session writes record login, rotation, conflict and clear without any token", async () => {
  const paths = await fixture();
  const login = "login-SECRET-token-0001";
  const rotated = "rotated-SECRET-token-0002";
  const lateSibling = "sibling-SECRET-token-0003";
  await saveEncryptedSession(paths, login, undefined, { source: "login" });
  expect(await refreshEncryptedSession(paths, login, rotated, { source: "relay" })).toBe(true);
  // A second rotation of the same predecessor loses to the one already saved.
  expect(await refreshEncryptedSession(paths, login, lateSibling, { source: "catalog" })).toBe(
    false,
  );
  expect(await clearEncryptedSession(paths, { source: "logout" })).toBe(true);
  // Nothing to clear: no record.
  expect(await clearEncryptedSession(paths, { source: "logout" })).toBe(false);

  const text = await Bun.file(join(paths.logs, "auth.log")).text();
  for (const token of [login, rotated, lateSibling]) expect(text).not.toContain(token);
  expect(text).not.toContain("SECRET");
  expect(text).not.toContain(paths.sharedAuthFile);

  const events = (await records(paths)).map(
    ({ schemaVersion, timestamp, pid, cliVersion, host, ...event }) => event,
  );
  expect(events).toEqual([
    {
      event: "login_saved",
      source: "login",
      fingerprint: fingerprint(login),
      previousFingerprint: null,
    },
    {
      event: "rotation_saved",
      source: "relay",
      fingerprint: fingerprint(rotated),
      previousFingerprint: fingerprint(login),
    },
    {
      event: "rotation_conflict",
      source: "catalog",
      fingerprint: fingerprint(lateSibling),
      previousFingerprint: fingerprint(login),
      currentFingerprint: fingerprint(rotated),
    },
    { event: "session_cleared", source: "logout", previousFingerprint: fingerprint(rotated) },
  ]);
});

test("a legacy positional abort signal still rotates and logs an unknown source", async () => {
  const paths = await fixture();
  await saveEncryptedSession(paths, "first-session");
  expect(
    await refreshEncryptedSession(
      paths,
      "first-session",
      "second-session",
      AbortSignal.timeout(5_000),
    ),
  ).toBe(true);
  expect((await records(paths)).map((record) => [record["event"], record["source"]])).toEqual([
    ["login_saved", "unknown"],
    ["rotation_saved", "unknown"],
  ]);
});

test("verification records the server's reason and request ID and exposes them", async () => {
  const paths = await fixture();
  await saveEncryptedSession(paths, "verified-session");
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = Object.assign(
      async () =>
        Response.json(
          { status: "NOT_VERIFIED", reason: "refresh_token_already_used" },
          { headers: { "x-request-id": "1a2b3c" } },
        ),
      { preconnect: originalFetch.preconnect },
    );
    const rejected = await verifyEncryptedSessionDetailed("verified-session", paths);
    expect(rejected).toEqual({
      status: "NOT_VERIFIED",
      reason: "refresh_token_already_used",
      requestId: "1a2b3c",
    });
    expect(rejectedSessionMessage(rejected)).toBe(
      "Your Axon session is invalid (reason: refresh_token_already_used, request 1a2b3c).",
    );

    globalThis.fetch = Object.assign(
      async () =>
        new Response(null, {
          status: 401,
          headers: { "x-axon-auth-reason": "Bearer leaked.token", "x-axon-error-source": "auth" },
        }),
      { preconnect: originalFetch.preconnect },
    );
    const unauthorized = await verifyEncryptedSessionDetailed("verified-session", paths, {
      source: "relay_verify",
    });
    expect(unauthorized).toEqual({ status: "NOT_VERIFIED", reason: "invalid" });

    globalThis.fetch = Object.assign(async () => Response.json({ status: "EXPIRED" }), {
      preconnect: originalFetch.preconnect,
    });
    const expired = await verifyEncryptedSessionDetailed("verified-session", paths);
    expect(rejectedSessionMessage(expired)).toBe("Your Axon session has expired.");
  } finally {
    globalThis.fetch = originalFetch;
  }

  const verifications = (await records(paths)).filter(
    (record) => record["event"] === "verify_result",
  );
  expect(verifications).toMatchObject([
    {
      source: "verify",
      outcome: "NOT_VERIFIED",
      httpStatus: 200,
      reason: "refresh_token_already_used",
      requestId: "1a2b3c",
      fingerprint: fingerprint("verified-session"),
    },
    { source: "relay_verify", outcome: "NOT_VERIFIED", httpStatus: 401, reason: "invalid" },
    { source: "verify", outcome: "EXPIRED", httpStatus: 200 },
  ]);
  expect(JSON.stringify(verifications)).not.toContain("leaked");
  expect(JSON.stringify(verifications)).not.toContain("verified-session");
});

test.each([
  { status: 401, outcome: "NOT_VERIFIED" },
  { status: 403, outcome: "NOT_VERIFIED" },
  { status: 503, outcome: "unavailable" },
])("verification saves rotations from HTTP $status errors", async ({ status, outcome }) => {
  const paths = await fixture();
  const previous = "fixture-previous-session";
  const rotated = "fixture-rotated-session";
  await saveEncryptedSession(paths, previous);
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = Object.assign(
      async () =>
        new Response(null, {
          status,
          headers: { "x-session-refresh-token": rotated, "x-request-id": "verify-error" },
        }),
      { preconnect: originalFetch.preconnect },
    );
    const result = verifyEncryptedSessionDetailed(previous, paths);
    if (outcome === "unavailable") {
      await expect(result).rejects.toThrow("Could not verify your Axon session");
    } else {
      expect(await result).toEqual({ status: "NOT_VERIFIED", requestId: "verify-error" });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }

  expect(await loadEncryptedSession(paths)).toBe(rotated);
  const events = await records(paths);
  expect(events.slice(-2)).toMatchObject([
    {
      event: "rotation_saved",
      source: "verify",
      fingerprint: fingerprint(rotated),
      previousFingerprint: fingerprint(previous),
    },
    { event: "verify_result", outcome, httpStatus: status, requestId: "verify-error" },
  ]);
  expect(JSON.stringify(events)).not.toContain(rotated);
});

test("rotations on non-2xx responses are preserved without logging credentials", async () => {
  const paths = await fixture();
  await saveEncryptedSession(paths, "used-session");
  const rotatingFailure = async () =>
    new Response("busy", { status: 503, headers: { "x-session-refresh-token": "lost-rotation" } });
  expect(
    await fetchClientConfig("used-session", {
      serviceOrigin: "http://127.0.0.1:1",
      fetcher: rotatingFailure,
    }),
  ).toEqual({ sessionRefreshToken: "lost-rotation" });
  const catalog = await fetchPublishedCatalog(paths, {
    kinds: { mcp: 1 },
    serviceOrigin: "http://127.0.0.1:1",
    fetcher: rotatingFailure,
  });
  expect(catalog.status).toBe("unavailable");
  expect(await loadEncryptedSession(paths)).toBe("lost-rotation");
  // Without a rotation header the failed response cannot change the session.
  await fetchClientConfig("used-session", {
    serviceOrigin: "http://127.0.0.1:1",
    fetcher: async () => new Response(null, { status: 500 }),
  });

  expect(await loadEncryptedSession(paths)).toBe("lost-rotation");
  const events = await records(paths);
  expect(events.filter((record) => record["event"] === "rotation_dropped")).toHaveLength(0);
  expect(events).toContainEqual(
    expect.objectContaining({
      event: "rotation_saved",
      source: "catalog",
      fingerprint: fingerprint("lost-rotation"),
      previousFingerprint: fingerprint("used-session"),
    }),
  );
  expect(JSON.stringify(events)).not.toContain("lost-rotation");
});
