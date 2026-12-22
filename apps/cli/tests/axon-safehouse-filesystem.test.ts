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
  test("Pi has full access everywhere; agent tools have it only inside the project", () => {
    const project = join(root, "project");
    const full = { read: true, write: true, delete: true };
    const none = { read: false, write: false, delete: false };
    for (const path of [project, join(project, "src", "a.ts")]) {
      expect(projectPathAccess(project, preferences(), path)).toEqual(full);
      expect(projectPathAccess(project, preferences(), path, "session")).toEqual(full);
    }
    for (const path of [join(root, "other"), "/", homedir(), join(homedir(), ".aws")]) {
      // Outside the project, agent tools ask first; Pi itself is not narrowed.
      expect(projectPathAccess(project, preferences(), path)).toEqual(none);
      expect(projectPathAccess(project, preferences(), path, "session")).toEqual(full);
    }
  });

  test("outside the project, saved rules decide what agent tools may do without asking", () => {
    const project = join(root, "project");
    const shared = join(root, "shared");
    const rules = preferences({
      readPaths: [join(shared, "docs")],
      writePaths: [join(shared, "out"), join(shared, "scratch", "keep")],
      deletePaths: [join(shared, "scratch")],
    });
    expect(projectPathAccess(project, rules, join(shared, "docs", "a"))).toEqual({
      read: true,
      write: false,
      delete: false,
    });
    // Read/write still asks before deleting.
    expect(projectPathAccess(project, rules, join(shared, "out", "a"))).toEqual({
      read: true,
      write: true,
      delete: false,
    });
    expect(projectPathAccess(project, rules, join(shared, "scratch", "a"))).toEqual({
      read: true,
      write: true,
      delete: true,
    });
    // The most specific rule wins: a read/write path inside a deletable one is not deletable.
    expect(projectPathAccess(project, rules, join(shared, "scratch", "keep", "a")).delete).toBe(
      false,
    );
    expect(projectPathAccess(project, rules, join(shared, "other")).read).toBe(false);
  });

  test("live approvals may only expand access", () => {
    const project = join(root, "project");
    const shared = join(root, "shared");
    const base = preferences({ readPaths: [shared] });
    expect(isFilesystemAccessExpansion(project, base, preferences({ writePaths: [shared] }))).toBe(
      true,
    );
    expect(isFilesystemAccessExpansion(project, base, preferences({ deletePaths: [shared] }))).toBe(
      true,
    );
    expect(
      isFilesystemAccessExpansion(
        project,
        base,
        preferences({ readPaths: [shared, join(root, "more")] }),
      ),
    ).toBe(true);
    // Downgrades and removals are revocations.
    expect(
      isFilesystemAccessExpansion(
        project,
        preferences({ deletePaths: [shared] }),
        preferences({ writePaths: [shared] }),
      ),
    ).toBe(false);
    expect(isFilesystemAccessExpansion(project, base, preferences())).toBe(false);
    expect(
      isFilesystemAccessExpansion(
        project,
        preferences(),
        preferences({ readPaths: [join(project, "src")] }),
      ),
    ).toBe(false);
    expect(
      isFilesystemAccessExpansion(
        project,
        preferences({ deletePaths: [shared] }),
        preferences({ deletePaths: [shared], writePaths: [join(shared, "keep")] }),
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

  test("user restrictions narrow the default; a narrower write grant wins", () => {
    const project = join(root, "project");
    const shared = join(root, "shared");
    const output = join(shared, "output");
    const secret = join(root, "secret");
    const rules = preferences({ readPaths: [shared], writePaths: [output], denyPaths: [secret] });
    expect(projectPathAccess(project, rules, join(shared, "a"))).toEqual({
      read: true,
      write: false,
      delete: false,
    });
    expect(projectPathAccess(project, rules, join(output, "a"))).toEqual({
      read: true,
      write: true,
      delete: false,
    });
    expect(projectPathAccess(project, rules, join(secret, "a"))).toEqual({
      read: false,
      write: false,
      delete: false,
    });
    // Blocks apply to Pi itself too.
    expect(projectPathAccess(project, rules, join(secret, "a"), "session").read).toBe(false);
    // Inside the project, a read-only path narrows Pi as well; outside, it does not.
    const inside = preferences({ readPaths: [join(project, "vendor"), shared] });
    expect(projectPathAccess(project, inside, join(project, "vendor", "a"), "session").write).toBe(
      false,
    );
    expect(projectPathAccess(project, inside, join(shared, "a"), "session").write).toBe(true);
    const readOnly = preferences({ projectMode: "read-only", writePaths: [join(project, "out")] });
    expect(projectPathAccess(project, readOnly, join(project, "out", "a")).write).toBe(false);
    expect(projectPathAccess(project, readOnly, join(root, "other"), "session").write).toBe(true);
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
