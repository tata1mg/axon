import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  createFilesystemAccessRequest,
  deniedFilesystemPaths,
  deniedFilesystemTargets,
  runFilesystemAccessPrompt,
} from "../src/axon-safehouse/access-requests.ts";
import type { AxonSafehousePolicy } from "../src/axon-safehouse/contracts.ts";
import {
  editFilesystemPreferences,
  type FilesystemOperation,
  projectPathAccess,
  readFilesystemPreferences,
  saveFilesystemPreferences,
} from "../src/axon-safehouse/filesystem.ts";
import type { AxonSafehouseMenuUI } from "../src/cli/commands/axon-safehouse.ts";
import type { AxonPaths } from "../src/product/paths.ts";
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

/** Everything is accessible by default; prompts only follow the user's own restrictions. */
async function restrict(
  paths: AxonPaths,
  project: string,
  rules: readonly [FilesystemOperation, string][],
) {
  const original = await readFilesystemPreferences(paths, project);
  let draft = original;
  for (const [operation, value] of rules)
    draft = await editFilesystemPreferences(paths, project, draft, operation, value, policy);
  await saveFilesystemPreferences(paths, project, draft, original, policy);
}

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

test("an outside path without a rule asks for read, write or delete and saves the choice", async () => {
  const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
  const project = join(root, "project");
  const outside = join(root, "shared");
  await mkdir(join(project, ".git"), { recursive: true });
  await mkdir(outside, { recursive: true });
  const file = join(outside, "notes.txt");
  await writeFile(file, "x");
  const authorize = async () => policy;
  const request = (tool: string, diagnostic: string) =>
    createFilesystemAccessRequest({
      paths,
      project,
      cwd: project,
      tool,
      input: { path: file },
      diagnostic,
      authorize,
    });
  const id = await request("shell", `cat: ${file}: Operation not permitted`);
  if (!id) throw new Error("expected a reviewable access request");
  const shown: string[] = [];
  const offered: string[] = [];
  const decision = await runFilesystemAccessPrompt(
    paths,
    project,
    id,
    {
      intro() {},
      note: (message: string) => shown.push(message),
      outro() {},
      select: async (settings: { options: { label?: string; hint?: string }[] }) => {
        offered.push(...settings.options.map((option) => `${option.label} · ${option.hint}`));
        return "allow-read";
      },
    } as unknown as AxonSafehouseMenuUI,
    { signal: new AbortController().signal, authorize, liveGrant: true },
  );
  expect(shown.join("\n")).toContain("outside the project");
  expect(offered).toEqual([
    "No, keep it blocked · undefined",
    "Allow read-only · view, no changes",
    "Allow read and write · edit and create; deleting still asks",
    "Allow read, write and delete · edit, create and delete",
  ]);
  expect(decision).toMatchObject({ saved: true, retry: true });
  // The next launch in this project loads the saved rule and does not ask again.
  const saved = await readFilesystemPreferences(paths, project);
  expect(saved.readPaths).toEqual([file]);
  expect(await request("read", `EPERM: operation not permitted, open '${file}'`)).toBeUndefined();
  // Axon's file tools never delete, so a write denial does not offer delete access.
  const writeId = await request("write", `EPERM: operation not permitted, open '${file}'`);
  if (!writeId) throw new Error("expected a reviewable write request");
  const writeChoices: string[] = [];
  await runFilesystemAccessPrompt(
    paths,
    project,
    writeId,
    {
      intro() {},
      note() {},
      outro() {},
      select: async (settings: { options: { label?: string }[] }) => {
        writeChoices.push(...settings.options.map((option) => option.label ?? ""));
        return "no";
      },
    } as unknown as AxonSafehouseMenuUI,
    { signal: new AbortController().signal, authorize, liveGrant: true },
  );
  expect(writeChoices).toEqual(["No, keep it blocked", "Allow read and write"]);
});

test("deleting outside the project asks even where read/write is saved", async () => {
  const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
  const project = join(root, "project");
  const outside = join(root, "shared");
  await mkdir(join(project, ".git"), { recursive: true });
  await mkdir(outside, { recursive: true });
  const file = join(outside, "old.log");
  await writeFile(file, "x");
  await restrict(paths, project, [["allow-write", outside]]);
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
  const id = await request(`rm: ${file}: Operation not permitted`);
  if (!id) throw new Error("expected a reviewable delete request");
  const shown: string[] = [];
  const offered: string[] = [];
  const decision = await runFilesystemAccessPrompt(
    paths,
    project,
    id,
    {
      intro() {},
      note: (message: string) => shown.push(message),
      outro() {},
      select: async (settings: { options: { label?: string }[] }) => {
        offered.push(...settings.options.map((option) => option.label ?? ""));
        return "allow-delete";
      },
    } as unknown as AxonSafehouseMenuUI,
    { signal: new AbortController().signal, authorize, liveGrant: true },
  );
  const text = shown.join("\n");
  expect(text).toContain("that deletes");
  expect(text).toContain("Deleting outside the project always needs approval");
  // Only delete access can unblock a deletion.
  expect(offered).toEqual(["No, keep it blocked", "Allow read, write and delete"]);
  expect(decision).toMatchObject({ saved: true, retry: true });
  expect(decision.summary).toContain("read, write and delete for");
  const saved = await readFilesystemPreferences(paths, project);
  expect(saved.writePaths).toEqual([outside]);
  expect(saved.deletePaths).toEqual([file]);
  expect(projectPathAccess(project, saved, file).delete).toBe(true);
  expect(projectPathAccess(project, saved, join(outside, "other")).delete).toBe(false);
  expect(await request(`rm: ${file}: Operation not permitted`)).toBeUndefined();
});

test.each([
  ["BSD rm", "rm: /x/a: Operation not permitted", [{ path: "/x/a", deletion: true }]],
  ["GNU rm", "rm: cannot remove '/x/a': Permission denied", [{ path: "/x/a", deletion: true }]],
  ["rmdir", "rmdir: /x/a: Operation not permitted", [{ path: "/x/a", deletion: true }]],
  [
    "BSD mv",
    "mv: rename /x/a to /y/b: Operation not permitted",
    [
      { path: "/x/a", deletion: true },
      { path: "/y/b", deletion: false },
    ],
  ],
  [
    "Node unlink",
    "EPERM: operation not permitted, unlink '/x/a'",
    [{ path: "/x/a", deletion: true }],
  ],
  [
    "Node rename",
    "EPERM: operation not permitted, rename '/x/a' -> '/y/b'",
    [
      { path: "/x/a", deletion: true },
      { path: "/y/b", deletion: false },
    ],
  ],
  ["Node open", "EPERM: operation not permitted, open '/x/a'", [{ path: "/x/a", deletion: false }]],
])("recognizes a %s deletion", (_name, diagnostic, expected) => {
  expect(deniedFilesystemTargets(diagnostic)).toEqual(expected);
});

test("never offers access that macOS itself refuses", async () => {
  const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
  const project = join(root, "project");
  const locked = join(root, "locked");
  await mkdir(join(project, ".git"), { recursive: true });
  await mkdir(locked);
  await chmod(locked, 0o000);
  try {
    for (const diagnostic of [
      `cat: ${join(locked, "a")}: Operation not permitted`,
      // The sealed system volume is read-only for every user.
      "touch: /System/axon-probe: Operation not permitted",
    ])
      expect(
        await createFilesystemAccessRequest({
          paths,
          project,
          cwd: project,
          tool: "shell",
          input: {},
          diagnostic,
          authorize: async () => policy,
        }),
      ).toBeUndefined();
  } finally {
    await chmod(locked, 0o700);
  }
});

test("asks once, in plain language, and keeps a read-only path unchanged on No", async () => {
  const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
  const project = join(root, "project");
  const outside = join(root, "shared");
  await mkdir(join(project, ".git"), { recursive: true });
  await mkdir(outside, { recursive: true });
  const file = join(outside, "notes.txt");
  await writeFile(file, "x");
  await restrict(paths, project, [["allow-read", outside]]);

  const id = await createFilesystemAccessRequest({
    paths,
    project,
    cwd: project,
    tool: "write",
    input: { path: file },
    diagnostic: `EPERM: operation not permitted, open '${file}'`,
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
  expect(text).toContain("The agent tried to write a file:");
  expect(text).toContain(file);
  expect(text).toContain("Saved for this project. Remove it anytime with /safehouse.");
  expect(text).toContain("Allow it?");
  expect(text).toContain("file and shell tools retry once");
  expect(text).toContain("any earlier changes may be repeated");
  expect(text).toContain("Kept blocked. Nothing changed.");
  // Live grants continue in place, so the restart note and the old repeated question are gone.
  expect(text).not.toContain("restarts");
  expect(text).not.toContain("Safehouse policy?");
  // The path is already readable, so only writing (and, for other tools, deleting) is offered.
  expect(offered).toEqual(["No, keep it blocked", "Allow read and write"]);
  const saved = await readFilesystemPreferences(paths, project);
  expect(saved.readPaths).toEqual([outside]);
  expect(saved.writePaths).toEqual([]);
});

test("an approved write below a read-only folder is saved narrowly and takes effect", async () => {
  const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
  const project = join(root, "project");
  const external = join(root, "external");
  const file = join(external, "notes.txt");
  await mkdir(project);
  await mkdir(external);
  await writeFile(file, "test");
  await restrict(paths, project, [["allow-read", external]]);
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
  // The same denial no longer asks: the approved access is in effect.
  expect(
    await createFilesystemAccessRequest({
      paths,
      project,
      cwd: project,
      tool: "write",
      input: { path: file },
      diagnostic: `EPERM: operation not permitted, open '${file}'`,
      authorize,
    }),
  ).toBeUndefined();
});

test.each([homedir()])(
  "reviews only the exact read-only %s scope, never an inferred broad grant",
  async (scope) => {
    const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
    const project = join(root, "project");
    await mkdir(project);
    const canonicalScope = await realpath(scope);
    await restrict(paths, project, [["allow-read", canonicalScope]]);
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
    // A nonexistent child must not turn into a whole-disk or home grant.
    const child = join(canonicalScope, `axon-missing-${crypto.randomUUID()}`);
    expect(await request(`mkdir: ${child}: Permission denied`)).toBeUndefined();
    const id = await request(`touch: ${canonicalScope}: Operation not permitted`);
    if (!id) throw new Error("expected a reviewable access request");
    const notes: string[] = [];
    const decision = await runFilesystemAccessPrompt(
      paths,
      project,
      id,
      {
        intro() {},
        note: (message: string) => notes.push(message),
        outro() {},
        select: async () => "no",
      } as unknown as AxonSafehouseMenuUI,
      { signal: new AbortController().signal, authorize, liveGrant: true },
    );
    expect(decision).toEqual({ saved: false });
    expect(notes.join("\n")).toContain("Broad grant:");
    const saved = await readFilesystemPreferences(paths, project);
    expect(saved.readPaths).toEqual([canonicalScope]);
    // The project inside a read-only / or home stays writable.
    expect(projectPathAccess(project, saved, project).write).toBe(true);
  },
);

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
  await restrict(paths, project, [["mode", "read-only"]]);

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

test("a user-blocked path is reported without offering an override", async () => {
  const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
  const project = join(root, "project");
  const secret = join(root, "secret");
  await mkdir(project);
  await mkdir(secret);
  await restrict(paths, project, [["deny", secret]]);
  expect(
    await createFilesystemAccessRequest({
      paths,
      project,
      cwd: project,
      tool: "shell",
      input: {},
      diagnostic: `cat: ${join(secret, "key")}: Operation not permitted`,
      authorize: async () => policy,
    }),
  ).toBeUndefined();
});

test.each(["grant", "revoke"] as const)(
  "a queued access request respects an intervening %s",
  async (change) => {
    const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
    const project = join(root, "project");
    const first = join(root, "first");
    const second = join(root, "second");
    await Promise.all([project, first, second].map((path) => mkdir(path)));
    await restrict(paths, project, [
      ["allow-read", first],
      ["allow-read", second],
    ]);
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
      const saved = await readFilesystemPreferences(paths, project);
      expect(saved.writePaths).toEqual([first]);
      expect(saved.readPaths).toEqual([second]);
    } else {
      const original = await readFilesystemPreferences(paths, project);
      await saveFilesystemPreferences(
        paths,
        project,
        { ...original, readPaths: [first], denyPaths: [second] },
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
  await restrict(paths, project, [["allow-read", workspace]]);

  const id = await createFilesystemAccessRequest({
    paths,
    project,
    cwd: project,
    tool: "shell",
    input: { command: "touch ../deputydev-*/.stamp" },
    diagnostic: siblings
      .map((path) => `touch: ${join(path, ".stamp")}: Operation not permitted`)
      .join("\n"),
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
      return "allow-write";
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
  // The files do not exist yet: only creating them (read and write) can help.
  expect(offered).toEqual(["No, keep them blocked", "Allow read and write for all 9"]);
  // Every folder is saved by the single approval, not just the first one in the error.
  const saved = await readFilesystemPreferences(paths, project);
  expect([...saved.writePaths].sort()).toEqual([...siblings].sort());
  expect(saved.readPaths).toEqual([workspace]);
  expect(decision.saved).toBe(true);
  expect(decision.retry).toBe(true);
  expect(decision.summary).toContain("allowed read and write for");
  expect(decision.summary).toContain("(saved for this project)");
  expect(decision.summary).not.toContain("still blocked");
});
