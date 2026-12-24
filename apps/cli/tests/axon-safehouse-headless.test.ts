import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFilesystemPreferences } from "../src/axon-safehouse/filesystem.ts";
import type { AxonSafehousePolicy } from "../src/axon-safehouse/policy.ts";
import {
  type HeadlessSafehouseOptions,
  runHeadlessSafehouse,
  splitSafehousePaths,
} from "../src/cli/commands/axon-safehouse.ts";
import { LauncherError } from "../src/launcher/errors.ts";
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
let paths: AxonPaths;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "axon-safehouse-headless-")));
  project = join(root, "project");
  for (const directory of ["docs", "src", "tests", "secrets"])
    await mkdir(join(project, directory), { recursive: true });
  await Bun.write(join(project, "README.md"), "x\n");
  paths = resolveAxonPaths({ HOME: join(root, "home") });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function run(
  name: Parameters<typeof runHeadlessSafehouse>[1],
  values: string[],
  options: HeadlessSafehouseOptions = {},
): Promise<{ stdout: string; stderr: string; authorized: number }> {
  let stdout = "";
  let stderr = "";
  let authorized = 0;
  await runHeadlessSafehouse(paths, name, values, {
    cwd: project,
    environment: {},
    authorize: async () => {
      authorized += 1;
      return policy;
    },
    write: (text) => {
      stdout += text;
    },
    notice: (text) => {
      stderr += text;
    },
    ...options,
  });
  return { stdout, stderr, authorized };
}

describe("headless Safehouse rules", () => {
  test("paths split on colons across arguments and ignore empty segments", () => {
    expect(splitSafehousePaths(["./docs:./README.md", "src", "::tests:"])).toEqual([
      "./docs",
      "./README.md",
      "src",
      "tests",
    ]);
  });

  test("each policy adds colon-separated paths relative to the invocation directory", async () => {
    await run("read", ["./docs:./README.md"]);
    await run("read-write", ["./src:./tests"]);
    // Blocked paths need not exist yet.
    const blocked = await run("blocked", ["./secrets:.env"]);
    expect(blocked.stdout).toBe(
      `Blocked  ${join(project, "secrets")}\nBlocked  ${join(project, ".env")}\n`,
    );
    expect(blocked.stderr).toContain(`saved Safehouse rules for ${project}`);
    const saved = await readFilesystemPreferences(paths, project);
    expect(saved.readPaths).toEqual([join(project, "docs"), join(project, "README.md")]);
    expect(saved.writePaths).toEqual([join(project, "src"), join(project, "tests")]);
    expect(saved.denyPaths).toEqual([join(project, "secrets"), join(project, ".env")]);
  });

  test("adding keeps existing paths and moves a path out of its previous policy", async () => {
    await run("read", ["docs"]);
    await run("read", ["README.md"]);
    const moved = await run("blocked", ["docs"], { json: true });
    expect(JSON.parse(moved.stdout)).toEqual({
      policy: "blocked",
      project,
      paths: [join(project, "docs")],
    });
    const listed = await run("read", [], { json: true });
    expect(JSON.parse(listed.stdout).paths).toEqual([join(project, "README.md")]);
  });

  test("no paths lists without fetching policy or saving", async () => {
    await run("read-write", ["src"]);
    const listed = await run("read-write", []);
    expect(listed).toEqual({
      stdout: `Read/write  ${join(project, "src")}\n`,
      stderr: "",
      authorized: 0,
    });
    expect((await run("read", [])).stdout).toBe("Read-only  (none)\n");
  });

  test("repeating a rule saves nothing and still prints the list", async () => {
    await run("read", ["docs"]);
    const again = await run("read", ["./docs"]);
    expect(again.stderr).toContain("no change");
    expect(again.stdout).toBe(`Read-only  ${join(project, "docs")}\n`);
  });

  test("revoke removes paths from any policy and lists every policy", async () => {
    await run("read", ["docs"]);
    await run("blocked", ["secrets:.env"]);
    const revoked = await run("revoke", ["docs:secrets"], { json: true });
    expect(JSON.parse(revoked.stdout)).toEqual({
      project,
      changed: true,
      rules: [
        { policy: "read", project, paths: [] },
        { policy: "read-write", project, paths: [] },
        { policy: "blocked", project, paths: [join(project, ".env")] },
      ],
    });
  });

  test("--project selects the rules; relative paths still resolve from the invocation directory", async () => {
    const other = join(root, "other");
    await mkdir(join(other, "data"), { recursive: true });
    await run("read", ["../other/data"], { cwd: project, project: other });
    expect((await readFilesystemPreferences(paths, other)).readPaths).toEqual([
      join(other, "data"),
    ]);
    expect((await readFilesystemPreferences(paths, project)).readPaths).toEqual([]);
  });

  test("changes are refused inside a Safehouse session but listing works", async () => {
    const inside = { environment: { PI_AXON_SAFEHOUSE: "safehouse" } };
    await expect(run("read-write", ["src"], inside)).rejects.toThrow(
      "cannot be changed from inside an Axon Safehouse session",
    );
    await expect(run("revoke", ["src"], inside)).rejects.toThrow(LauncherError);
    expect((await run("read-write", [], inside)).stdout).toBe("Read/write  (none)\n");
  });

  test("backend limits are enforced and nothing is saved", async () => {
    const outside = join(root, "shared");
    await mkdir(outside);
    await expect(
      run("read", [outside], {
        authorize: async () => ({ ...policy, allowAdditionalReadPaths: false }),
      }),
    ).rejects.toThrow(LauncherError);
    await expect(
      run("read", ["docs"], {
        authorize: async () => {
          throw new Error("offline");
        },
      }),
    ).rejects.toMatchObject({ exitStatus: 123, message: "offline" });
    expect((await readFilesystemPreferences(paths, project)).readPaths).toEqual([]);
  });

  test("protected and missing paths are rejected", async () => {
    await expect(run("read-write", ["./missing"])).rejects.toThrow();
    await expect(
      run("read-write", [join(paths.home, "axon-safehouse", "filesystem")]),
    ).rejects.toThrow();
    await expect(run("read", [":"])).rejects.toThrow("No paths were given");
    expect(await readFilesystemPreferences(paths, project)).toMatchObject({
      readPaths: [],
      writePaths: [],
    });
  });
});
