import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  editFilesystemPreferences,
  type FilesystemPreferences,
  projectPathAccess,
  protectedFilesystemPaths,
  validateFilesystemPreferences,
} from "../src/axon-safehouse/filesystem.ts";
import type { AxonSafehousePolicy } from "../src/axon-safehouse/policy.ts";
import { startAuthenticatedRequestRelay } from "../src/cli/auth/request-relay.ts";
import { resolveAxonPaths } from "../src/product/paths.ts";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "axon-safehouse-fs-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function preferences(overrides: Partial<FilesystemPreferences> = {}): FilesystemPreferences {
  return {
    schemaVersion: 1,
    projectMode: "read-write",
    readPaths: [],
    writePaths: [],
    denyPaths: [],
    blockedHosts: [],
    ...overrides,
  };
}

describe("Axon Safehouse default access", () => {
  test("nothing is blocked by default, inside or outside the project", () => {
    const project = join(root, "project");
    for (const path of [project, join(root, "other"), "/", homedir(), join(homedir(), ".aws")])
      expect(projectPathAccess(project, preferences(), path)).toEqual({ read: true, write: true });
  });

  test("only the permission store and backend-protected paths are protected", async () => {
    const paths = resolveAxonPaths({ HOME: join(root, "home") });
    const secret = join(root, "secret");
    expect(await protectedFilesystemPaths(paths)).toEqual([
      join(paths.home, "axon-safehouse", "filesystem"),
      join(paths.home, "axon-safehouse", "profiles"),
    ]);
    expect(
      await protectedFilesystemPaths(paths, { protectedPaths: [secret] } as AxonSafehousePolicy),
    ).toContain(secret);
  });

  test("user restrictions narrow the default; a narrower write grant wins", () => {
    const project = join(root, "project");
    const shared = join(root, "shared");
    const output = join(shared, "output");
    const secret = join(root, "secret");
    const rules = preferences({ readPaths: [shared], writePaths: [output], denyPaths: [secret] });
    expect(projectPathAccess(project, rules, join(shared, "a"))).toEqual({
      read: true,
      write: false,
    });
    expect(projectPathAccess(project, rules, join(output, "a"))).toEqual({
      read: true,
      write: true,
    });
    expect(projectPathAccess(project, rules, join(secret, "a"))).toEqual({
      read: false,
      write: false,
    });
    const readOnly = preferences({ projectMode: "read-only", writePaths: [join(project, "out")] });
    expect(projectPathAccess(project, readOnly, join(project, "out", "a")).write).toBe(false);
    expect(projectPathAccess(project, readOnly, join(root, "other")).write).toBe(true);
  });
});

describe("Axon Safehouse filesystem grants", () => {
  test("a granted path deleted after approval no longer breaks validation", async () => {
    const paths = resolveAxonPaths({ HOME: join(root, "home") });
    const project = join(root, "project");
    const build = join(root, "other", "build");
    await mkdir(project, { recursive: true });
    await mkdir(build, { recursive: true });
    const approved = await validateFilesystemPreferences(
      paths,
      project,
      preferences({ writePaths: [build] }),
    );
    await rm(build, { recursive: true });

    expect(await validateFilesystemPreferences(paths, project, approved)).toEqual(approved);
    // Editing an unrelated rule re-validates the whole draft and must still succeed.
    const extra = join(root, "docs");
    await mkdir(extra);
    const edited = await editFilesystemPreferences(paths, project, approved, "allow-read", extra);
    expect(edited.writePaths).toEqual([build]);
    expect(edited.readPaths).toEqual([extra]);
  });

  test("a new grant must exist when it is added", async () => {
    const paths = resolveAxonPaths({ HOME: join(root, "home") });
    const project = join(root, "project");
    await mkdir(project, { recursive: true });

    await expect(
      editFilesystemPreferences(
        paths,
        project,
        preferences(),
        "allow-write",
        join(root, "typo-path"),
      ),
    ).rejects.toThrow("This path does not exist");
  });
});

describe("Axon Safehouse configuration relay", () => {
  test("the editor endpoints are unavailable without the invocation's policy check", async () => {
    const paths = resolveAxonPaths({ HOME: join(root, "home") });
    const project = join(root, "project");
    await mkdir(project, { recursive: true });
    const status = async (options: Parameters<typeof startAuthenticatedRequestRelay>[1]) => {
      const relay = startAuthenticatedRequestRelay(paths, options);
      try {
        const response = await fetch(`${relay.origin}/_axon/axon-safehouse/status`, {
          headers: { authorization: `Bearer ${relay.capability}` },
        });
        await response.body?.cancel();
        return response.status;
      } finally {
        relay.dispose();
      }
    };

    for (const axonSafehouseUi of ["tui", "rpc"] as const) {
      expect(await status({ cwd: project, axonSafehouseUi })).toBe(404);
      expect(
        await status({
          cwd: project,
          axonSafehouseUi,
          axonSafehouseConfigurationPolicy: async () => ({}) as AxonSafehousePolicy,
        }),
      ).toBe(200);
    }
  });
});
