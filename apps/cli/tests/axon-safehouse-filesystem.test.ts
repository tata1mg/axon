import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  editFilesystemPreferences,
  type FilesystemPreferences,
  isFilesystemAccessExpansion,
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
    deletePaths: [],
    denyPaths: [],
    blockedHosts: [],
    ...overrides,
  };
}

describe("Axon Safehouse default access", () => {
  const full = { read: true, write: true, delete: true };
  const readOnly = { read: true, write: false, delete: false };
  const none = { read: false, write: false, delete: false };

  test("everything has full access by default, inside and outside the project", () => {
    const project = join(root, "project");
    for (const path of [
      project,
      join(project, "src", "a.ts"),
      join(root, "other"),
      "/",
      homedir(),
      join(homedir(), ".aws"),
    ]) {
      expect(projectPathAccess(project, preferences(), path)).toEqual(full);
    }
  });

  test("read-only rules remove writes, read/write rules change nothing, blocks remove all", () => {
    const project = join(root, "project");
    const shared = join(root, "shared");
    const rules = preferences({
      readPaths: [shared, join(project, "vendor")],
      writePaths: [join(shared, "out"), join(root, "rw")],
      deletePaths: [join(shared, "scratch")],
      denyPaths: [join(root, "secret")],
    });
    expect(projectPathAccess(project, rules, join(shared, "a"))).toEqual(readOnly);
    expect(projectPathAccess(project, rules, join(project, "vendor", "a"))).toEqual(readOnly);
    // A narrower read/write or read/write/delete path stays writable inside a read-only one.
    expect(projectPathAccess(project, rules, join(shared, "out", "a"))).toEqual(full);
    expect(projectPathAccess(project, rules, join(shared, "scratch", "a"))).toEqual(full);
    // Elsewhere read/write is just the default.
    expect(projectPathAccess(project, rules, join(root, "rw", "a"))).toEqual(full);
    expect(projectPathAccess(project, rules, join(root, "other"))).toEqual(full);
    expect(projectPathAccess(project, rules, join(project, "src"))).toEqual(full);
    expect(projectPathAccess(project, rules, join(root, "secret", "a"))).toEqual(none);
  });

  test("a read-only project cannot be overridden; a read/write project wins over its ancestor", () => {
    const project = join(root, "project");
    const readOnlyProject = preferences({
      projectMode: "read-only",
      writePaths: [join(project, "out")],
    });
    expect(projectPathAccess(project, readOnlyProject, join(project, "out", "a"))).toEqual(
      readOnly,
    );
    expect(projectPathAccess(project, readOnlyProject, join(root, "other"))).toEqual(full);
    const ancestor = preferences({ readPaths: [root] });
    expect(projectPathAccess(project, ancestor, join(project, "a"))).toEqual(full);
    expect(projectPathAccess(project, ancestor, join(root, "other"))).toEqual(readOnly);
  });

  test("live approvals may only expand access", () => {
    const project = join(root, "project");
    const shared = join(root, "shared");
    const base = preferences({ readPaths: [shared] });
    // Lifting a read-only rule is an expansion.
    expect(isFilesystemAccessExpansion(project, base, preferences({ writePaths: [shared] }))).toBe(
      true,
    );
    expect(isFilesystemAccessExpansion(project, base, preferences({ deletePaths: [shared] }))).toBe(
      true,
    );
    expect(isFilesystemAccessExpansion(project, base, preferences())).toBe(true);
    // Adding a read-only path takes writes away.
    expect(
      isFilesystemAccessExpansion(
        project,
        base,
        preferences({ readPaths: [shared, join(root, "more")] }),
      ),
    ).toBe(false);
    expect(
      isFilesystemAccessExpansion(
        project,
        preferences(),
        preferences({ readPaths: [join(project, "src")] }),
      ),
    ).toBe(false);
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
