import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  createFilesystemAccessRequest,
  deniedFilesystemPaths,
  runFilesystemAccessPrompt,
} from "../src/axon-safehouse/access-requests.ts";
import type { AxonSafehousePolicy } from "../src/axon-safehouse/contracts.ts";
import {
  editFilesystemPreferences,
  projectPathAccess,
  readFilesystemPreferences,
  saveFilesystemPreferences,
} from "../src/axon-safehouse/filesystem.ts";
import type { AxonSafehouseMenuUI } from "../src/cli/commands/axon-safehouse.ts";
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

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "axon-access-prompt-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test.each([
  [
    "Bash redirection",
    "/bin/bash: line 1: /tmp/build file: Operation not permitted",
    "/tmp/build file",
  ],
  ["shell script", "build.sh: line 7: /tmp/output: Permission denied", "/tmp/output"],
  ["shell builtin", "bash: line 1: cd: /tmp/output: Operation not permitted", "/tmp/output"],
  ["zsh redirection", "zsh:1: permission denied: /tmp/output", "/tmp/output"],
  [
    "BSD mktemp file",
    "mktemp: mkstemp failed on /tmp/output.XXXXXX: Operation not permitted",
    "/tmp/output.XXXXXX",
  ],
  [
    "BSD mktemp directory",
    "mktemp: mkdtemp failed on /tmp/output.XXXXXX: Permission denied",
    "/tmp/output.XXXXXX",
  ],
  [
    "GNU mktemp",
    "mktemp: failed to create file via template ‘/tmp/output.XXXXXX’: Permission denied",
    "/tmp/output.XXXXXX",
  ],
  ["ripgrep", "rg: /tmp/output: Operation not permitted (os error 1)", "/tmp/output"],
  ["absolute executable", "/bin/ls: /: Operation not permitted", "/"],
  ["GNU mkdir", "mkdir: cannot create directory ‘/mnt/output’: Permission denied", "/mnt/output"],
  [
    "Git config",
    "warning: unable to access '/Users/user/.gitconfig': Permission denied",
    "/Users/user/.gitconfig",
  ],
  ["Node", "EPERM: operation not permitted, open '/tmp/output'", "/tmp/output"],
  ["Python", "PermissionError: [Errno 13] Permission denied: '/tmp/output'", "/tmp/output"],
])("finds the denied path in %s diagnostics", (_name, diagnostic, path) => {
  expect(deniedFilesystemPaths(diagnostic)).toEqual([path]);
});

test("reads the path from Pi's lookup failure for a path with several spellings", () => {
  const path = "/outside/会議　メモ.md";
  expect(
    deniedFilesystemPaths(
      `Could not check ${path}: EPERM: operation not permitted, lstat '${path}'`,
    ),
  ).toEqual([path]);
});

test("permission errors without filesystem paths do not guess a scope", () => {
  expect(
    deniedFilesystemPaths(
      "git@remote: Permission denied (publickey).\nOperation not permitted\n" +
        "(pass) handled EPERM: operation not permitted, open '/tmp/output'",
    ),
  ).toEqual([]);
});

test("asks once, in plain language, and keeps the path blocked on No", async () => {
  const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
  const project = join(root, "project");
  const outside = join(root, "shared");
  await mkdir(join(project, ".git"), { recursive: true });
  await mkdir(outside, { recursive: true });
  const file = join(outside, "notes.txt");
  await writeFile(file, "x");

  const id = await createFilesystemAccessRequest({
    paths,
    project,
    cwd: project,
    tool: "read",
    input: { path: file },
    diagnostic: `EACCES: permission denied, open '${file}'`,
    authorize: async () => policy,
  });
  if (!id) throw new Error("expected a reviewable access request");

  const shown: string[] = [];
  const offered: string[] = [];
  const ui = {
    intro: (message?: string) => shown.push(message ?? ""),
    note: (message?: string, title?: string) => shown.push(`${title}\n${message}`),
    outro: (message?: string) => shown.push(message ?? ""),
    select: async (settings: { message: string; options: { label?: string }[] }) => {
      shown.push(settings.message);
      offered.push(...settings.options.map((option) => option.label ?? ""));
      return "no";
    },
  } as unknown as AxonSafehouseMenuUI;

  const granted = await runFilesystemAccessPrompt(paths, project, id, ui, {
    signal: new AbortController().signal,
    authorize: async () => policy,
    liveGrant: true,
  });

  expect(granted).toEqual({ saved: false });
  const text = shown.join("\n");
  expect(text).toContain("The agent tried to read a file:");
  expect(text).toContain(file);
  expect(text).toContain("Saved for this project. Remove it anytime with /safehouse.");
  expect(text).toContain("Allow it?");
  expect(text).toContain("file and shell tools retry once");
  expect(text).toContain("any earlier changes may be repeated");
  expect(text).toContain("Kept blocked. Nothing changed.");
  // Live grants continue in place, so the restart note and the old repeated question are gone.
  expect(text).not.toContain("restarts");
  expect(text).not.toContain("Safehouse policy?");
  expect(offered).toEqual(["No, keep it blocked", "Allow read-only", "Allow read and write"]);
});

test.each(["/", homedir()])(
  "reviews an explicit recursive grant for %s, not a blanket default",
  async (scope) => {
    const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
    const project = join(root, "project");
    const otherProject = join(root, "other-project");
    await mkdir(project);
    await mkdir(otherProject);
    const authorize = async () => policy;
    const request = (diagnostic: string) =>
      createFilesystemAccessRequest({
        paths,
        project,
        cwd: project,
        tool: "shell",
        input: {},
        diagnostic,
        authorize,
      });
    const id = await request(`ls: ${scope}: Operation not permitted`);
    if (!id) throw new Error("expected a reviewable access request");
    const notes: string[] = [];
    const review = async (requestId: string, choice: "no" | "allow-read" | "allow-write") =>
      runFilesystemAccessPrompt(
        paths,
        project,
        requestId,
        {
          intro() {},
          note: (message: string) => notes.push(message),
          outro() {},
          select: async () => choice,
        } as unknown as AxonSafehouseMenuUI,
        { signal: new AbortController().signal, authorize, liveGrant: true },
      );
    expect(await review(id, "no")).toEqual({ saved: false });
    expect(notes.join("\n")).toContain("Broad grant:");
    expect((await readFilesystemPreferences(paths, project)).readPaths).toEqual([]);
    const approved = await request(`ls: ${scope}: Operation not permitted`);
    if (!approved) throw new Error("expected a second access request");
    const child = join(await realpath(scope), `axon-missing-${crypto.randomUUID()}`);
    expect(await request(`mkdir: ${child}: Permission denied`)).toBeUndefined();
    const approval = await review(approved, "allow-read");
    expect(approval.saved).toBe(true);
    expect(approval.retry).toBe(true);
    const saved = await readFilesystemPreferences(paths, project);
    expect(saved.readPaths).toEqual([await realpath(scope)]);
    expect((await readFilesystemPreferences(paths, otherProject)).readPaths).toEqual([]);
    expect(projectPathAccess(project, saved, project).write).toBe(true);
    expect(projectPathAccess(project, saved, child)).toEqual({ read: true, write: false });
    if (scope === "/") {
      const write = await request("mkdir: /: Permission denied");
      if (!write) throw new Error("expected a read-to-write upgrade request");
      expect((await review(write, "allow-write")).saved).toBe(true);
      expect((await readFilesystemPreferences(paths, project)).writePaths).toEqual(["/"]);
    }
  },
);

test("a narrower write approval does not upgrade its read-only parent", async () => {
  const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
  const project = join(root, "project");
  const external = join(root, "external");
  const file = join(external, "notes.txt");
  await mkdir(project);
  await mkdir(external);
  await writeFile(file, "test");
  const original = await readFilesystemPreferences(paths, project);
  const draft = await editFilesystemPreferences(
    paths,
    project,
    original,
    "allow-read",
    external,
    policy,
  );
  await saveFilesystemPreferences(paths, project, draft, original, policy);
  const authorize = async () => policy;
  const id = await createFilesystemAccessRequest({
    paths,
    project,
    cwd: project,
    tool: "write",
    input: { path: file },
    diagnostic: `EPERM: operation not permitted, open '${file}'`,
    authorize,
  });
  if (!id) throw new Error("expected a reviewable access request");
  const granted = await runFilesystemAccessPrompt(
    paths,
    project,
    id,
    {
      intro() {},
      note() {},
      outro() {},
      select: async () => "allow-write",
    } as unknown as AxonSafehouseMenuUI,
    { signal: new AbortController().signal, authorize, liveGrant: true },
  );
  expect(granted.saved).toBe(true);
  expect(granted.retry).toBe(true);
  const saved = await readFilesystemPreferences(paths, project);
  expect(saved.readPaths).toEqual([external]);
  expect(saved.writePaths).toEqual([file]);
  expect(projectPathAccess(project, saved, file).write).toBe(true);
  expect(projectPathAccess(project, saved, join(external, "sibling")).write).toBe(false);
});

test("never prompts for a scope the project can already write (bare `ls ..` entries)", async () => {
  const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
  const project = join(root, "project");
  await mkdir(join(project, ".git"), { recursive: true });
  // `ls -la ..` reports sibling names without the `..`, so they resolve inside the project.
  const id = await createFilesystemAccessRequest({
    paths,
    project,
    cwd: project,
    tool: "shell",
    input: { command: "ls -la .." },
    diagnostic: [
      "ls: 1mg_web: Operation not permitted",
      "ls: fts_read: Operation not permitted",
    ].join("\n"),
    authorize: async () => policy,
  });
  expect(id).toBeUndefined();
});

test("offers only access that expands a read-only project, never a downgrade", async () => {
  const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
  const project = join(root, "project");
  await mkdir(join(project, ".git"), { recursive: true });
  await writeFile(join(project, "notes.txt"), "x");
  const original = await readFilesystemPreferences(paths, project);
  await saveFilesystemPreferences(
    paths,
    project,
    { ...original, projectMode: "read-only" },
    original,
    policy,
  );

  const id = await createFilesystemAccessRequest({
    paths,
    project,
    cwd: project,
    tool: "write",
    input: { path: join(project, "notes.txt") },
    diagnostic: `EPERM: operation not permitted, open '${join(project, "notes.txt")}'`,
    authorize: async () => policy,
  });
  if (!id) throw new Error("expected a reviewable access request");
  const offered: string[] = [];
  const ui = {
    intro: () => {},
    note: () => {},
    outro: () => {},
    select: async (settings: { options: { label?: string }[] }) => {
      offered.push(...settings.options.map((option) => option.label ?? ""));
      return "no";
    },
  } as unknown as AxonSafehouseMenuUI;
  await runFilesystemAccessPrompt(paths, project, id, ui, {
    signal: new AbortController().signal,
    authorize: async () => policy,
    liveGrant: true,
  });
  expect(offered).toEqual(["No, keep it blocked", "Allow read and write"]);
});

test.each(["grant", "revoke"] as const)(
  "a queued access request respects an intervening %s",
  async (change) => {
    const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
    const project = join(root, "project");
    const first = join(root, "first");
    const second = join(root, "second");
    await Promise.all([project, first, second].map((path) => mkdir(path)));
    const authorize = async () => policy;
    const [firstId, secondId] = await Promise.all(
      [first, second].map((path) =>
        createFilesystemAccessRequest({
          paths,
          project,
          cwd: project,
          tool: "shell",
          input: {},
          diagnostic: `touch: ${join(path, "output")}: Operation not permitted`,
          authorize,
        }),
      ),
    );
    if (!firstId || !secondId) throw new Error("expected two reviewable access requests");
    const shown: string[] = [];
    const review = (id: string, choice: "allow-write" | "no") =>
      runFilesystemAccessPrompt(
        paths,
        project,
        id,
        {
          intro() {},
          note: (message: string) => shown.push(message),
          outro() {},
          select: async () => choice,
        } as unknown as AxonSafehouseMenuUI,
        { signal: new AbortController().signal, authorize, liveGrant: true },
      );
    if (change === "grant") {
      expect((await review(firstId, "allow-write")).saved).toBe(true);
      expect(await review(secondId, "no")).toEqual({ saved: false });
      expect(shown[0]).toContain(first);
      expect(shown[1]).toContain(second);
      expect((await readFilesystemPreferences(paths, project)).writePaths).toEqual([first]);
    } else {
      const original = await readFilesystemPreferences(paths, project);
      await saveFilesystemPreferences(
        paths,
        project,
        { ...original, denyPaths: [second] },
        original,
        policy,
      );
      await expect(review(secondId, "allow-write")).rejects.toThrow("permissions changed");
      expect(shown).toEqual([]);
      const saved = await readFilesystemPreferences(paths, project);
      expect(saved.denyPaths).toEqual([second]);
      expect(saved.writePaths).toEqual([]);
    }
  },
);

test("one review covers every blocked path in a command, and tells the model exactly what changed", async () => {
  const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
  const workspace = join(root, "1mg");
  const project = join(workspace, "deputydev-cli");
  await mkdir(join(project, ".git"), { recursive: true });
  const siblings = [
    "deputydev-auth",
    "deputydev-binary",
    "deputydev-core",
    "deputydev-extension-backend",
    "deputydev-quality-core",
    "deputydev-ui",
    "deputydev-vcs-review",
    "deputydev-vcs-review-1",
    "deputydev-vscode-extension",
  ].map((name) => join(workspace, name));
  for (const sibling of siblings) await mkdir(sibling);

  const id = await createFilesystemAccessRequest({
    paths,
    project,
    cwd: project,
    tool: "shell",
    input: { command: "ls -ld ../deputydev-*" },
    diagnostic: siblings.map((path) => `ls: ${path}: Operation not permitted`).join("\n"),
    authorize: async () => policy,
  });
  if (!id) throw new Error("expected a reviewable access request");

  const shown: string[] = [];
  const offered: string[] = [];
  const ui = {
    intro: () => {},
    note: (message?: string) => shown.push(message ?? ""),
    outro: (message?: string) => shown.push(message ?? ""),
    select: async (settings: { message: string; options: { label?: string }[] }) => {
      shown.push(settings.message);
      offered.push(...settings.options.map((option) => option.label ?? ""));
      return "allow-read";
    },
  } as unknown as AxonSafehouseMenuUI;
  const decision = await runFilesystemAccessPrompt(paths, project, id, ui, {
    signal: new AbortController().signal,
    authorize: async () => policy,
    liveGrant: true,
  });

  const text = shown.join("\n");
  expect(text).toContain("blocked from 9 paths");
  expect(text).toContain("+1 more");
  expect(text).toContain("Allow them?");
  expect(text).toContain("Allowed 9 paths.");
  expect(offered).toEqual([
    "No, keep them blocked",
    "Allow read-only for all 9",
    "Allow read and write for all 9",
  ]);
  // Every folder is saved by the single approval, not just the first one in the error.
  const saved = await readFilesystemPreferences(paths, project);
  expect([...saved.readPaths].sort()).toEqual([...siblings].sort());
  expect(decision.saved).toBe(true);
  expect(decision.retry).toBe(true);
  expect(decision.summary).toContain("allowed read-only for");
  expect(decision.summary).toContain("(saved for this project)");
  expect(decision.summary).not.toContain("still blocked");
});
