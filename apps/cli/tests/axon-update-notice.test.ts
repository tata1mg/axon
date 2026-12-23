import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { BUILD_INFO } from "../src/build-info.ts";
import axonUpdateNotice, {
  compareVersions,
  readUpdateNotice,
} from "../src/harnesses/pi/resources/extensions/axon-update-notice.ts";
import {
  createUpdateNoticeOverrides,
  UPDATE_NOTICE_REMOVALS,
  UPDATE_NOTICE_VARIABLES,
} from "../src/harnesses/pi/update-notice-environment.ts";
import { resolveAxonPaths } from "../src/product/paths.ts";
import { binaryIdentity, recordUpdateStatus } from "../src/updater/status.ts";

let root: string;
let paths: ReturnType<typeof resolveAxonPaths>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "axon-update-notice-"));
  paths = resolveAxonPaths({}, root);
  await Bun.write(paths.managedBinary, "running build");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function launchEnvironment(running = "1.2.1"): Promise<NodeJS.ProcessEnv> {
  return {
    PI_AXON_CLI_VERSION: running,
    [UPDATE_NOTICE_VARIABLES.status]: paths.updateStatus,
    [UPDATE_NOTICE_VARIABLES.binary]: paths.managedBinary,
    [UPDATE_NOTICE_VARIABLES.binaryId]: await binaryIdentity(paths.managedBinary),
  };
}

/** What the updater does: a new file renamed over the managed path. */
async function replaceBinary(): Promise<void> {
  const staged = join(paths.bin, "staged");
  await writeFile(staged, "new build");
  await rename(staged, paths.managedBinary);
}

describe("update notice detection", () => {
  test("nothing to announce while the launched binary is current", async () => {
    const environment = await launchEnvironment();
    expect(await readUpdateNotice(environment)).toBeUndefined();
    await recordUpdateStatus(paths, "1.2.1", "1.2.1");
    expect(await readUpdateNotice(environment)).toBeUndefined();
  });

  test("an update installed after launch asks for a restart, with its version", async () => {
    const environment = await launchEnvironment();
    await replaceBinary();
    await recordUpdateStatus(paths, "1.2.2", "1.2.2");
    expect(await readUpdateNotice(environment)).toEqual({ kind: "installed", version: "1.2.2" });
  });

  test("a binary replaced outside the updater is announced without a version", async () => {
    const environment = await launchEnvironment();
    // The status describes the old file, so it must not label the new one.
    await recordUpdateStatus(paths, "1.2.1", "1.2.1");
    await replaceBinary();
    expect(await readUpdateNotice(environment)).toEqual({ kind: "installed", version: undefined });
  });

  test("a rollback or reinstall of the same or an older version asks for nothing", async () => {
    const environment = await launchEnvironment("1.2.1");
    await replaceBinary();
    await recordUpdateStatus(paths, "1.2.0", "1.2.1");
    expect(await readUpdateNotice(environment)).toBeUndefined();
  });

  test("a release the updater could not install is available", async () => {
    const environment = await launchEnvironment();
    await recordUpdateStatus(paths, "1.2.1", "1.3.0-rc.1");
    expect(await readUpdateNotice(environment)).toEqual({
      kind: "available",
      version: "1.3.0-rc.1",
    });
  });

  test("ignores missing variables, a removed binary, and invalid or unsafe status", async () => {
    const environment = await launchEnvironment();
    expect(await readUpdateNotice({ ...environment, PI_AXON_CLI_VERSION: "dev" })).toBeUndefined();
    expect(
      await readUpdateNotice({ ...environment, [UPDATE_NOTICE_VARIABLES.binaryId]: undefined }),
    ).toBeUndefined();

    await writeFile(paths.updateStatus, "{not json");
    expect(await readUpdateNotice(environment)).toBeUndefined();
    await writeFile(
      paths.updateStatus,
      JSON.stringify({
        schemaVersion: 2,
        installedVersion: "1.2.1",
        latestVersion: "9.0.0",
        binary: environment[UPDATE_NOTICE_VARIABLES.binaryId],
      }),
    );
    expect(await readUpdateNotice(environment)).toBeUndefined();

    await rm(paths.managedBinary);
    expect(await readUpdateNotice(environment)).toBeUndefined();
  });

  test("orders versions by SemVer precedence", () => {
    expect(compareVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.2.2-rc.1", "1.2.2")).toBeLessThan(0);
    expect(compareVersions("1.2.2-rc.2", "1.2.2-rc.10")).toBeLessThan(0);
    expect(compareVersions("1.2.2+build", "1.2.2")).toBe(0);
  });
});

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

function fakeSession(options: { mode?: ExtensionContext["mode"]; idle?: () => boolean } = {}) {
  const handlers = new Map<string, Handler>();
  const statuses: (string | undefined)[] = [];
  const notifications: { message: string; type: string | undefined }[] = [];
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => {};
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: options.mode ?? "tui",
    hasUI: true,
    isIdle: options.idle ?? (() => true),
    ui: {
      theme: { fg: (_color: string, text: string) => text },
      setStatus: (key: string, text: string | undefined) => {
        expect(key).toBe("axon-update");
        statuses.push(text);
      },
      notify: (message: string, type?: string) => notifications.push({ message, type }),
    },
  } as unknown as ExtensionContext;
  const emit = async (event: string) => handlers.get(event)?.({ type: event }, ctx);
  return { pi, emit, statuses, notifications };
}

describe("update notice extension", () => {
  test("shows a footer status and one notification per release, between turns", async () => {
    const environment = await launchEnvironment();
    let idle = false;
    const session = fakeSession({ idle: () => idle });
    axonUpdateNotice(session.pi, { environment, intervalMs: 60_000 });

    await session.emit("session_start");
    expect(session.statuses).toEqual([undefined]);

    await replaceBinary();
    await recordUpdateStatus(paths, "1.2.2", "1.2.2");
    // Mid-turn: the footer changes, the notification waits.
    await session.emit("agent_settled");
    expect(session.statuses.at(-1)).toBe("↑ Axon 1.2.2 installed · restart to use");
    expect(session.notifications).toEqual([]);

    idle = true;
    await session.emit("agent_settled");
    await session.emit("agent_settled");
    expect(session.notifications).toHaveLength(1);
    expect(session.notifications[0]?.message).toContain("Axon 1.2.2 is installed");
    expect(session.notifications[0]?.type).toBe("info");

    // /new and /resume restart the session but not the process: no repeated toast.
    await session.emit("session_shutdown");
    await session.emit("session_start");
    expect(session.statuses.at(-1)).toBe("↑ Axon 1.2.2 installed · restart to use");
    expect(session.notifications).toHaveLength(1);
    await session.emit("session_shutdown");
  });

  test("polls while the session is idle", async () => {
    const environment = await launchEnvironment();
    const session = fakeSession();
    axonUpdateNotice(session.pi, { environment, intervalMs: 5 });
    await session.emit("session_start");
    expect(session.notifications).toEqual([]);

    await recordUpdateStatus(paths, "1.2.1", "1.2.2");
    // Wait for the poll itself: file reads can be slow while other tests run in parallel.
    const deadline = Date.now() + 10_000;
    while (session.notifications.length === 0 && Date.now() < deadline) await Bun.sleep(5);
    expect(session.statuses.at(-1)).toBe("Axon 1.2.2 available · run axon update");
    expect(session.notifications.map(({ type }) => type)).toEqual(["warning"]);
    await session.emit("session_shutdown");
  });

  test("stays silent outside the terminal UI and without launch variables", async () => {
    const environment = await launchEnvironment();
    await replaceBinary();
    for (const [mode, env] of [
      ["rpc", environment],
      ["tui", { ...environment, [UPDATE_NOTICE_VARIABLES.binaryId]: undefined }],
    ] as const) {
      const session = fakeSession({ mode });
      axonUpdateNotice(session.pi, { environment: env, intervalMs: 5 });
      await session.emit("session_start");
      await session.emit("agent_settled");
      await Bun.sleep(20);
      expect(session.statuses).toEqual([]);
      expect(session.notifications).toEqual([]);
      await session.emit("session_shutdown");
    }
  });
});

describe("update notice launch environment", () => {
  const binary = { ...BUILD_INFO, kind: "binary" as const };

  test("interactive launches of the managed binary describe it to Pi", async () => {
    expect(
      await createUpdateNoticeOverrides(paths, {
        interactive: true,
        build: binary,
        isManagedBinary: async () => true,
      }),
    ).toEqual({
      PI_AXON_UPDATE_STATUS_FILE: paths.updateStatus,
      PI_AXON_MANAGED_BINARY: paths.managedBinary,
      PI_AXON_MANAGED_BINARY_ID: await binaryIdentity(paths.managedBinary),
    });
  });

  test("other launches clear any inherited values", async () => {
    for (const options of [
      { interactive: false, build: binary, isManagedBinary: async () => true },
      {
        interactive: true,
        build: { ...binary, kind: "dev" as const },
        isManagedBinary: async () => true,
      },
      { interactive: true, build: binary, isManagedBinary: async () => false },
    ]) {
      expect(await createUpdateNoticeOverrides(paths, options)).toEqual(UPDATE_NOTICE_REMOVALS);
    }
    expect(Object.values(UPDATE_NOTICE_REMOVALS)).toEqual([undefined, undefined, undefined]);
  });
});
