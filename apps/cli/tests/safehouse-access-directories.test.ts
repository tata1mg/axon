import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  commandDirectories,
  createFilesystemAccessRequest,
  deniedFilesystemTargets,
  runFilesystemAccessPrompt,
} from "../src/axon-safehouse/access-requests.ts";
import type { AxonSafehousePolicy } from "../src/axon-safehouse/contracts.ts";
import {
  editFilesystemPreferences,
  type FilesystemOperation,
  readFilesystemPreferences,
  saveFilesystemPreferences,
} from "../src/axon-safehouse/filesystem.ts";
import type { AxonSafehouseMenuUI } from "../src/cli/commands/axon-safehouse.ts";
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
const authorize = async () => policy;

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "axon-access-directories-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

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

/** Answer the review with `choice`, recording what was shown and offered. */
async function review(paths: AxonPaths, project: string, id: string, choice: string) {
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
        return choice;
      },
    } as unknown as AxonSafehouseMenuUI,
    { signal: new AbortController().signal, authorize, liveGrant: true },
  );
  return { decision, shown: shown.join("\n"), offered };
}

async function workspace() {
  const paths = resolveAxonPaths({ AXON_HOME: join(root, ".axon") }, root);
  const project = join(root, "project");
  const other = join(root, "other");
  await mkdir(join(project, ".git"), { recursive: true });
  await mkdir(join(other, ".git"), { recursive: true });
  return { paths, project, other };
}

test("finds the directories a command switches to with cd and git -C", async () => {
  const project = join(root, "project");
  const other = join(root, "other repo");
  await mkdir(join(other, "nested"), { recursive: true });
  await mkdir(project);
  expect(
    await commandDirectories(
      `git -c core.pager=cat -C '${other}' status && cd "${other}" && cd nested; git -C .. log`,
      project,
    ),
  ).toEqual({ cd: [other, join(other, "nested")], git: [other, other] });
  // Variables and globs are not expanded, so they never become a base directory.
  expect(await commandDirectories('cd "$HOME" && git -C ../* status', project)).toEqual({
    cd: [],
    git: [],
  });
});

test("Git diagnostics keep their paths and mark deletions", () => {
  expect(deniedFilesystemTargets("fatal: git rm: 'n.txt': Operation not permitted")).toEqual([
    { path: "n.txt", deletion: true, git: true },
  ]);
  expect(
    deniedFilesystemTargets("error: unable to unlink old 'src/a.ts': Operation not permitted"),
  ).toEqual([{ path: "src/a.ts", deletion: true, git: true }]);
  expect(
    deniedFilesystemTargets(
      "fatal: Unable to create '/x/.git/index.lock': Operation not permitted",
    ),
  ).toEqual([{ path: "/x/.git/index.lock", deletion: false, git: true }]);
  expect(
    deniedFilesystemTargets(
      "fatal: Unable to read current working directory: Operation not permitted",
    ),
  ).toEqual([{ path: ".", deletion: false, git: true, workingDirectory: true }]);
});

test.each([
  ["git -C", (other: string) => `git -C ${other} status --short`],
  ["cd", (other: string) => `cd ${other} && git status`],
])(
  "a working directory blocked after %s is reviewed although Git names no path",
  async (_name, command) => {
    const { paths, project, other } = await workspace();
    await restrict(paths, project, [["allow-read", other]]);
    const id = await createFilesystemAccessRequest({
      paths,
      project,
      cwd: project,
      tool: "shell",
      input: { command: command(other) },
      diagnostic: "fatal: Unable to read current working directory: Operation not permitted",
      authorize,
    });
    if (!id) throw new Error("expected a reviewable access request");
    const { decision, shown } = await review(paths, project, id, "allow-write");
    expect(shown).toContain(other);
    expect(decision).toMatchObject({ saved: true, retry: true });
    expect((await readFilesystemPreferences(paths, project)).writePaths).toEqual([other]);
  },
);

test("without a directory switch, a getcwd failure is not guessed", async () => {
  const { paths, project } = await workspace();
  expect(
    await createFilesystemAccessRequest({
      paths,
      project,
      cwd: project,
      tool: "shell",
      input: { command: "git status" },
      diagnostic: "fatal: Unable to read current working directory: Operation not permitted",
      authorize,
    }),
  ).toBeUndefined();
});

test.each([
  [
    "git -C",
    (other: string) => `git -C ${other} rm -q n.txt`,
    "fatal: git rm: 'n.txt': Operation not permitted",
  ],
  ["cd", (other: string) => `cd ${other} && rm n.txt`, "rm: n.txt: Operation not permitted"],
])(
  "a relative path deleted after %s is reviewed there, as a deletion",
  async (_name, command, diagnostic) => {
    const { paths, project, other } = await workspace();
    const file = join(other, "n.txt");
    await writeFile(file, "x");
    await restrict(paths, project, [["allow-read", other]]);
    const request = () =>
      createFilesystemAccessRequest({
        paths,
        project,
        cwd: project,
        tool: "shell",
        input: { command: command(other) },
        diagnostic,
        authorize,
      });
    const id = await request();
    if (!id) throw new Error("expected a reviewable access request");
    const { decision, shown, offered } = await review(paths, project, id, "allow-write");
    expect(shown).toContain(file);
    // Read and write already includes deleting.
    expect(offered).toEqual(["No, keep it blocked", "Allow read and write"]);
    expect(decision).toMatchObject({ saved: true, retry: true });
    expect((await readFilesystemPreferences(paths, project)).writePaths).toEqual([file]);
    expect(await request()).toBeUndefined();
  },
);

test("a relative path that exists in several places resolves where Safehouse blocks it", async () => {
  const { paths, project, other } = await workspace();
  await writeFile(join(project, "n.txt"), "x");
  await writeFile(join(other, "n.txt"), "x");
  await restrict(paths, project, [["allow-read", other]]);
  const request = () =>
    createFilesystemAccessRequest({
      paths,
      project,
      cwd: project,
      tool: "shell",
      input: { command: `cd ${other} && rm n.txt` },
      diagnostic: "rm: n.txt: Operation not permitted",
      authorize,
    });
  // The project copy is deletable, so only the other copy can have been blocked.
  const id = await request();
  if (!id) throw new Error("expected a reviewable access request");
  const { shown } = await review(paths, project, id, "no");
  expect(shown).toContain(join(other, "n.txt"));
  // Once the other copy is writable too, Safehouse blocks neither: no prompt.
  await restrict(paths, project, [["allow-write", other]]);
  expect(await request()).toBeUndefined();
});
