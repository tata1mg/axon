import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AxonSafehousePolicy } from "../src/axon-safehouse/contracts.ts";
import {
  editFilesystemPreferences,
  type FilesystemOperation,
  readFilesystemPreferences,
  saveFilesystemPreferences,
} from "../src/axon-safehouse/filesystem.ts";
import { createAxonSafehouseSession } from "../src/axon-safehouse/session.ts";
import type { AxonSafehouseSession } from "../src/launcher/contracts.ts";
import { type AxonPaths, resolveAxonPaths } from "../src/product/paths.ts";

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

let root: string;
let project: string;
let shared: string;
let paths: AxonPaths;
let session: AxonSafehouseSession;

async function save(operation: FilesystemOperation, liveGrant: boolean): Promise<void> {
  const original = await readFilesystemPreferences(paths, project);
  const draft = await editFilesystemPreferences(
    paths,
    project,
    original,
    operation,
    shared,
    policy,
  );
  await saveFilesystemPreferences(
    paths,
    project,
    draft,
    original,
    policy,
    liveGrant ? { liveGrant } : undefined,
  );
}

function run(script: string) {
  return session.run(
    {
      executable: "/bin/sh",
      arguments: ["-c", script],
      cwd: project,
      environment: { PATH: "/usr/bin:/bin" },
    },
    { purpose: "operation" },
  );
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the command");
    await Bun.sleep(20);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Starts a background job, then waits for `release` before finishing. */
async function startCommand() {
  const pidFile = join(project, "background.pid");
  const release = join(project, "release");
  const result = run(
    'sleep 60 >/dev/null 2>&1 & echo $! > pid.tmp; mv pid.tmp background.pid; while [ ! -e release ]; do sleep 0.05; done; echo "done"',
  );
  // Rejections are asserted later; do not report them as unhandled meanwhile.
  result.catch(() => {});
  await waitFor(() => Bun.file(pidFile).exists());
  const background = Number(await Bun.file(pidFile).text());
  return { result, background, release: () => Bun.write(release, "") };
}

describe.skipIf(process.platform !== "darwin")("permission changes during a command", () => {
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "axon-safehouse-running-")));
    project = join(root, "project");
    shared = join(root, "shared");
    paths = resolveAxonPaths({ HOME: join(root, "home") });
    for (const directory of [project, shared, join(root, "home")]) await mkdir(directory);
    await save("allow-read", false);
    session = await createAxonSafehouseSession(
      { cwd: project, environment: { PATH: "/usr/bin:/bin" }, paths },
      { policy },
    );
  });
  afterEach(async () => {
    session.dispose();
    await rm(root, { recursive: true, force: true });
  });

  test("an approval keeps the result and background jobs of other commands", async () => {
    const command = await startCommand();
    await save("allow-write", true);
    await command.release();
    expect(await command.result).toMatchObject({ exitCode: 0, stdout: "done\n" });
    expect(alive(command.background)).toBe(true);
    // Commands started afterwards use the new access.
    expect((await run(`touch '${join(shared, "file")}'`)).exitCode).toBe(0);
  });

  test("an approval while a command is starting does not fail it", async () => {
    const starting = run("echo started");
    await save("allow-write", true);
    expect(await starting).toMatchObject({ exitCode: 0, stdout: "started\n" });
  });

  test("a settings change that needs a restart still stops running commands", async () => {
    const command = await startCommand();
    await save("deny", false);
    await expect(command.result).rejects.toThrow("settings changed; retry the operation");
    await waitFor(() => !alive(command.background));
    expect((await run(`ls '${shared}'`)).exitCode).not.toBe(0);
  });
});
