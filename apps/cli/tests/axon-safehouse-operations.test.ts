import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registerFilesystemAccessReviewer } from "../src/axon-safehouse/access-relay.ts";
import {
  type AccessDecision,
  runFilesystemAccessPrompt,
} from "../src/axon-safehouse/access-requests.ts";
import type { AxonSafehousePolicy } from "../src/axon-safehouse/contracts.ts";
import {
  editFilesystemPreferences,
  readFilesystemPreferences,
  saveFilesystemPreferences,
} from "../src/axon-safehouse/filesystem.ts";
import { createAxonSafehouseOperations } from "../src/axon-safehouse/operations.ts";
import { createAxonSafehouseSession } from "../src/axon-safehouse/session.ts";
import { startAuthenticatedRequestRelay } from "../src/cli/auth/request-relay.ts";
import type { AxonSafehouseMenuUI } from "../src/cli/commands/axon-safehouse.ts";
import { createAxonSafehouseShellOperations } from "../src/harnesses/pi/resources/extensions/axon.ts";
import type { AxonSafehouseSession } from "../src/launcher/contracts.ts";
import { resolveAxonPaths } from "../src/product/paths.ts";

const policy: AxonSafehousePolicy = {
  schemaVersion: 1,
  required: true,
  engine: "safehouse",
  policyId: "test",
  allowAdditionalReadPaths: true,
  allowAdditionalWritePaths: true,
  protectedPaths: [],
  readPaths: [],
  writePaths: [],
};
const environment = {
  PI_AXON_SAFEHOUSE_OPERATIONS: "1",
  PI_AXON_AUTH_RELAY_URL: "http://127.0.0.1:12345",
  PI_AXON_AUTH_RELAY_KEY: "fixture",
} as const;
let savedEnvironment: NodeJS.ProcessEnv;
let root: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "axon-safehouse-operations-")));
  savedEnvironment = Object.fromEntries(
    Object.keys(environment).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, environment);
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await chmod(join(root, "private", "tmp"), 0o700).catch(() => {});
  await rm(root, { recursive: true, force: true });
});

async function setup({
  protectedPath = false,
  readOnly = false,
  osDenied = false,
}: {
  protectedPath?: boolean;
  readOnly?: boolean;
  osDenied?: boolean;
} = {}) {
  const project = join(root, "project");
  const scratch = join(root, "private", "tmp");
  const alias = join(root, "tmp");
  await mkdir(project);
  await mkdir(scratch, { recursive: true });
  await symlink(scratch, alias);
  // macOS itself refuses writes here; approving in Safehouse could not help.
  if (osDenied) await chmod(scratch, 0o555);
  const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
  const authorize = async () => ({ ...policy, protectedPaths: protectedPath ? [scratch] : [] });
  if (readOnly) {
    // Everything is writable by default; the user made this directory read-only.
    const original = await readFilesystemPreferences(paths, project);
    const draft = await editFilesystemPreferences(
      paths,
      project,
      original,
      "allow-read",
      scratch,
      await authorize(),
    );
    await saveFilesystemPreferences(paths, project, draft, original, await authorize());
  }
  const command = "mktemp -d /tmp/dir.XXXXXX";
  const diagnostic = `mktemp: mkdtemp failed on ${join(alias, "dir.XXXXXX")}: Operation not permitted`;
  let calls = 0;
  const session: AxonSafehouseSession = {
    configurationPolicy: authorize,
    clientConfig: () => undefined,
    wrap: async (spec) => spec,
    async run(spec, options) {
      expect(options.purpose).toBe("operation");
      calls++;
      const reply = (exitCode: number, stdout: string, stderr: string) => {
        if (stdout) options.onOutput?.("stdout", Buffer.from(stdout));
        if (stderr) options.onOutput?.("stderr", Buffer.from(stderr));
        return { exitCode, signalCode: null, stdout, stderr };
      };
      if (spec.arguments[1] === "pwd") return reply(0, project, "");
      if ((await readFilesystemPreferences(paths, project)).writePaths.includes(scratch))
        return reply(0, "dir.fixture", "");
      return reply(1, "", diagnostic);
    },
    dispose() {},
  };
  const execute = createAxonSafehouseOperations(
    session,
    { executable: "pi", arguments: [], cwd: project, environment: {} },
    paths,
  );
  return { authorize, command, diagnostic, execute, paths, project, scratch, calls: () => calls };
}

test.each(["no", "allow-write"] as const)(
  "asks before granting write access to a read-only /tmp alias (%s) and retries only after approval",
  async (choice) => {
    const { authorize, command, execute, paths, project, scratch, calls } = await setup({
      readOnly: true,
    });
    const relay = startAuthenticatedRequestRelay(paths, {
      cwd: project,
      axonSafehouseUi: "rpc",
      axonSafehouseOperation: execute,
      axonSafehouseConfigurationPolicy: authorize,
    });
    const prompting = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<typeof choice>();
    const ui = {
      intro() {},
      note(message: string) {
        expect(message).toContain(`${scratch} and everything inside`);
      },
      outro() {},
      async select() {
        prompting.resolve();
        return answer.promise;
      },
    } as unknown as AxonSafehouseMenuUI;
    const unregister = registerFilesystemAccessReviewer(paths, (id, signal) =>
      runFilesystemAccessPrompt(paths, project, id, ui, { signal, authorize, liveGrant: true }),
    );
    process.env["PI_AXON_AUTH_RELAY_URL"] = relay.origin;
    process.env["PI_AXON_AUTH_RELAY_KEY"] = relay.capability;
    try {
      const operations = createAxonSafehouseShellOperations(undefined, async (id) => {
        const response = await fetch(new URL("/_axon/axon-safehouse/access", relay.origin), {
          method: "POST",
          headers: { Authorization: `Bearer ${relay.capability}` },
          body: JSON.stringify({ accessRequest: id }),
        });
        expect(response.ok).toBe(true);
        return (await response.json()) as AccessDecision;
      });
      if (!operations) throw new Error("expected brokered shell operations");
      let output = "";
      let completed = false;
      const options = {
        onData: (data: Buffer) => {
          output += data.toString();
        },
      };
      const running = operations.exec(command, project, options).then((result) => {
        completed = true;
        return result;
      });
      await Promise.race([prompting.promise, running]);
      expect(completed).toBe(false);
      const before = await readFilesystemPreferences(paths, project);
      expect(before.readPaths).toEqual([scratch]);
      expect(before.writePaths).toEqual([]);
      answer.resolve(choice);
      expect((await running).exitCode).toBe(choice === "no" ? 1 : 0);
      expect(calls()).toBe(choice === "no" ? 1 : 2);
      expect(output).toContain(choice === "no" ? "not granted" : "Retried automatically once");
      if (choice !== "no") {
        // Live output: the denied attempt is already visible, then the note, then the retry once.
        expect(output).toMatch(
          /Operation not permitted\n\[Safehouse access review: .*Retried automatically once\.\]\ndir\.fixture$/,
        );
      }
      const after = await readFilesystemPreferences(paths, project);
      // Approving the read-only directory itself replaces its read-only rule.
      expect(after.readPaths).toEqual(choice === "allow-write" ? [] : [scratch]);
      expect(after.writePaths).toEqual(choice === "allow-write" ? [scratch] : []);
      const nextCommand = choice === "no" ? "pwd" : command;
      expect((await operations.exec(nextCommand, project, options)).exitCode).toBe(0);
      expect(calls()).toBe(choice === "no" ? 2 : 3);
    } finally {
      answer.resolve(choice);
      unregister();
      relay.dispose();
    }
  },
);

test.each([
  ["a protected path", { protectedPath: true }],
  ["a path macOS itself refuses (an OS denial, not Safehouse)", { osDenied: true }],
] as const)("%s reports the denial without offering a grant", async (_name, options) => {
  const { command, diagnostic, execute, paths, project } = await setup(options);
  const response = await execute(
    new Request("http://127.0.0.1/", {
      method: "POST",
      body: JSON.stringify({
        tool: "shell",
        cwd: project,
        input: { command },
      }),
    }),
  );
  const records = (await response.text())
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string; data?: string });
  const output = records.map((record) => record.data ?? "").join("");
  expect(records.at(-1)).toEqual({ type: "result", exitCode: 1, signalCode: null } as never);
  expect(output).toContain(diagnostic);
  expect(output).toContain("No access was granted");
  expect((await readFilesystemPreferences(paths, project)).writePaths).toEqual([]);
});

describe("streamed shell operations", () => {
  /** Real processes and relay transport; only the sandbox wrapper is disabled by policy. */
  async function startShell(heartbeatMs?: number) {
    const warnings = spyOn(console, "error").mockImplementation(() => {});
    const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
    const environment = { PATH: "/usr/bin:/bin" };
    const session = await createAxonSafehouseSession(
      { cwd: root, environment, paths },
      { policy: { ...policy, required: false } },
    );
    warnings.mockRestore();
    const relay = startAuthenticatedRequestRelay(paths, {
      cwd: root,
      axonSafehouseOperation: createAxonSafehouseOperations(
        session,
        { executable: "pi", arguments: [], cwd: root, environment },
        paths,
        heartbeatMs,
      ),
    });
    process.env["PI_AXON_AUTH_RELAY_URL"] = relay.origin;
    process.env["PI_AXON_AUTH_RELAY_KEY"] = relay.capability;
    const operations = createAxonSafehouseShellOperations();
    if (!operations) throw new Error("expected brokered shell operations");
    return {
      operations,
      relay,
      dispose() {
        relay.dispose();
        session.dispose();
      },
    };
  }

  test("keeps output produced before a command times out", async () => {
    const shell = await startShell();
    let output = "";
    try {
      await expect(
        shell.operations.exec("echo 49 tests pass; echo warning >&2; sleep 30", root, {
          onData: (data) => {
            output += data.toString();
          },
          timeout: 0.5,
        }),
      ).rejects.toThrow(/^timeout:0\.5$/);
      expect(output).toContain("49 tests pass");
      expect(output).toContain("warning");
    } finally {
      shell.dispose();
    }
  });

  test("delivers output live, and cancelling keeps it and kills the command", async () => {
    const shell = await startShell();
    const controller = new AbortController();
    const survived = join(root, "survived");
    let output = "";
    try {
      await expect(
        shell.operations.exec(`echo started; sleep 1; touch "${survived}"`, root, {
          // Only live delivery can trigger this before the command finishes.
          onData: (data) => {
            output += data.toString();
            controller.abort();
          },
          signal: controller.signal,
        }),
      ).rejects.toThrow(/^aborted$/);
      expect(output).toBe("started\n");
      await Bun.sleep(1_300);
      expect(await Bun.file(survived).exists()).toBe(false);
    } finally {
      shell.dispose();
    }
  });

  test("does not use Pi's fetch, whose idle timeout kills long commands", async () => {
    const shell = await startShell();
    const fetcher = spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch failed"));
    try {
      expect(await shell.operations.exec("exit 3", root, { onData() {} })).toEqual({ exitCode: 3 });
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      fetcher.mockRestore();
      shell.dispose();
    }
  });

  test("sends heartbeats while a command is silent", async () => {
    const shell = await startShell(20);
    try {
      const response = await fetch(new URL("/_axon/axon-safehouse/execute", shell.relay.origin), {
        method: "POST",
        headers: { Authorization: `Bearer ${shell.relay.capability}` },
        body: JSON.stringify({ tool: "shell", cwd: root, input: { command: "sleep 0.4" } }),
      });
      const types = (await response.text())
        .trimEnd()
        .split("\n")
        .map((line) => (JSON.parse(line) as { type: string }).type);
      expect(types.filter((type) => type === "heartbeat").length).toBeGreaterThan(3);
      expect(types.at(-1)).toBe("result");
    } finally {
      shell.dispose();
    }
  });

  test("does not corrupt characters split across chunks", async () => {
    const shell = await startShell();
    let output = "";
    try {
      await shell.operations.exec("printf '\\342\\202'; sleep 0.2; printf '\\254'", root, {
        onData: (data) => {
          output += data.toString();
        },
      });
      expect(output).toBe("€");
    } finally {
      shell.dispose();
    }
  });
});
