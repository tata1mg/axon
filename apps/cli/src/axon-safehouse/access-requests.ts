import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute } from "node:path";
import * as prompts from "@clack/prompts";

import type { AxonSafehouseMenuUI } from "../cli/commands/axon-safehouse.ts";
import type { AxonPaths } from "../product/paths.ts";
import { formatHomePath } from "../sessions/display.ts";
import {
  canonicalPath,
  editFilesystemPreferences,
  type FilesystemPreferences,
  filesystemBoundaryRevision,
  isBroadFilesystemScope,
  isWithin,
  projectPathAccess,
  protectedFilesystemPaths,
  readFilesystemPreferences,
  resolveFilesystemProject,
  saveFilesystemPreferences,
} from "./filesystem.ts";
import type { AxonSafehousePolicy } from "./policy.ts";
import { recordSafehouseEvent, recordSafehouseSettingsChanges } from "./telemetry.ts";

const REQUEST_LIFETIME_MS = 10 * 60_000;
const MAX_REQUESTS = 64;
/** One failed command (for example `ls -ld repo-*`) can report many blocked paths. */
const MAX_DENIED_PATHS = 32;
/** Longer lists are summarized as "+N more" in dialogs and model notes. */
const LISTED_PATHS = 8;
const DENIED_ACCESS = /\b(?:EACCES|EPERM|permission denied|operation not permitted)\b/i;

type AccessMode = "allow-read" | "allow-write" | "allow-delete";
const ACCESS_MODES = ["allow-read", "allow-write", "allow-delete"] as const;

/** One reviewable scope. Several come from a single failed operation. */
interface AccessTarget {
  readonly requestedPath: string;
  readonly path: string;
  readonly projectModeChange: boolean;
  /** The diagnostic shows a delete (rm, rmdir, unlink or the source of a rename). */
  readonly deletion: boolean;
}

/** A denied path and whether the failed step was deleting it. */
interface DeniedPath {
  readonly path: string;
  readonly deletion: boolean;
  /** Reported by Git, so relative paths are relative to its `-C` directory. */
  readonly git?: true;
  /** The command could not use its working directory (for example after `cd` or `git -C`). */
  readonly workingDirectory?: true;
}

interface AccessRequest {
  readonly id: string;
  readonly home: string;
  readonly project: string;
  readonly tool: string;
  readonly boundaryRevision: number;
  readonly expiresAt: number;
  readonly targets: readonly AccessTarget[];
  readonly allPathsReviewable: boolean;
}

/** What the reviewer decided. The summary is parent-written, from canonical paths only. */
export interface AccessDecision {
  readonly saved: boolean;
  readonly summary?: string;
  /** A live, complete approval permits one retry, never an approval loop. */
  readonly retry?: boolean;
}

// Approval endpoints accept only opaque IDs; the parent owns and validates every review scope.
const requests = new Map<string, AccessRequest>();

export function isFilesystemAccessDenied(diagnostic: string): boolean {
  return DENIED_ACCESS.test(diagnostic);
}

function unquotePath(value: string): string {
  return value.replace(/^(['"])(.*)\1$|^‘(.*)’$/, "$2$3");
}

/** Only inspect error diagnostics, never successful file contents or command stdout. */
export function deniedFilesystemPaths(diagnostic: string): string[] {
  return [...new Set(deniedFilesystemTargets(diagnostic).map((denied) => denied.path))];
}

// rm, rmdir and unlink name the deleted path; GNU rm says "cannot remove".
const DELETE_COMMAND = /^(?:\S*\/)?(?:rm|rmdir|unlink):\s/i;
const DELETE_SYSCALL = /\b(?:EACCES|EPERM):\s*[^,\n]*,\s*(?:unlink|rmdir|rm|rename)\s/i;

/** Denied paths, marking those the failed step tried to delete. */
export function deniedFilesystemTargets(diagnostic: string): DeniedPath[] {
  const paths = new Map<string, DeniedPath>();
  let git = false;
  const add = (path: string, deletion: boolean, workingDirectory = false) => {
    const key = `${git ? "git" : ""}\0${workingDirectory ? "cwd" : ""}\0${path}`;
    if (paths.size >= MAX_DENIED_PATHS && !paths.has(key)) return;
    paths.set(key, {
      path,
      deletion: (paths.get(key)?.deletion ?? false) || deletion,
      ...(git ? { git: true as const } : {}),
      ...(workingDirectory ? { workingDirectory: true as const } : {}),
    });
  };
  for (const line of diagnostic.slice(0, 64 * 1024).split("\n")) {
    if (!isFilesystemAccessDenied(line)) continue;
    const trimmed = line.trim();
    // Git prefixes its messages and names paths relative to its `-C` directory.
    const gitMessage = /^(?:fatal|error|warning):\s+(.*)$/i.exec(trimmed)?.[1];
    git = gitMessage !== undefined;
    // getcwd failures name no path: the blocked path is the directory the command ran in.
    if (
      /\b(?:unable to read current working directory|error retrieving current directory|getcwd)\b/i.test(
        trimmed,
      )
    ) {
      add(".", false, true);
      if (paths.size >= MAX_DENIED_PATHS) break;
      continue;
    }
    if (gitMessage !== undefined) {
      // "git rm", checkout's "unable to unlink" and similar messages delete the path.
      const deletion = /\b(?:git rm|unlink|remove|rmdir)\b/i.test(gitMessage);
      const quoted = [...gitMessage.matchAll(/'([^'\n]+)'|"([^"\n]+)"/g)]
        .map((match) => match[1] ?? match[2])
        .filter((path): path is string => Boolean(path));
      const unquoted =
        /^(?:unable to (?:create|write|access)(?: file)?|could not (?:open|create|write)(?: file| directory)?|cannot (?:open|create|mkdir))\s+(.+?):\s*(?:permission denied|operation not permitted)$/i.exec(
          gitMessage,
        )?.[1];
      if (quoted.length || unquoted) {
        for (const path of quoted.length ? quoted : [unquoted as string]) add(path, deletion);
        if (paths.size >= MAX_DENIED_PATHS) break;
        continue;
      }
    }
    // BSD mv reports both ends of a rename; the source is the one being removed.
    const rename =
      /^(?:\S*\/)?mv:\s+rename\s+(.+?)\s+to\s+(.+?):\s*(?:permission denied|operation not permitted)$/i.exec(
        line.trim(),
      );
    if (rename?.[1] && rename[2]) {
      add(unquotePath(rename[1]), true);
      add(unquotePath(rename[2]), false);
      if (paths.size >= MAX_DENIED_PATHS) break;
      continue;
    }
    // Bash redirections can prefix the target with a shell or a script and line number.
    // zsh may put the denial before the target. Neither necessarily quotes the path.
    const shellDiagnostic = line
      .trim()
      .replace(/^[^:\n]+:\s*(?:[^:\n]+:\s*)?line \d+:\s*/i, "")
      .replace(/^[^:\n]+:\s*\d+:\s*/, "")
      .replace(/^(?:(?:[^:\n]*\/)?(?:ba|da|z|k)?sh|cd):\s*/i, "")
      // Pi 1.11 names the path before Node's error when a path has several possible spellings.
      .replace(/^Could not check .+?: (?=(?:EACCES|EPERM):)/, "");
    // BSD mktemp (including macOS) prints "mkstemp failed on /tmp/..." as the
    // target. Strip that wrapper, not just the executable name; it isn't a path.
    const tempDiagnostic = shellDiagnostic.replace(
      /^(?:\S*\/)?mktemp:\s+(?:mk(?:s|d)temp failed on |failed to create (?:file|directory) via template )/i,
      "",
    );
    const wrappedPath =
      /^(?:[^:\n]+: )?(?:cannot (?:access|open|remove|create(?: directory| regular file| symbolic link)?)|unable to access|could not open)\s+(['"‘].+['"’]):\s*(?:permission denied|operation not permitted)$/i.exec(
        tempDiagnostic,
      );
    const unix =
      /^(?:(?:[^\s:]+\/)?[^\s:/]+: )?(.+?): (?:permission denied|operation not permitted)(?: \(os error (?:1|13)\))?$/i.exec(
        tempDiagnostic,
      );
    const reversed =
      /^(?:[^\s:/]+:\s*)?(?:permission denied|operation not permitted):\s*(.+)$/i.exec(
        tempDiagnostic,
      );
    const target = wrappedPath?.[1] ?? unix?.[1] ?? reversed?.[1];
    const deletion =
      DELETE_COMMAND.test(tempDiagnostic) || /\bcannot remove\b/i.test(tempDiagnostic);
    if (target) add(unquotePath(target), deletion);
    else {
      // Node/Python diagnostics quote paths and can report both ends of a rename.
      // Match the error prefix, not arbitrary quotes on a line mentioning an errno.
      const errorPrefix =
        /^(?:[a-z][\w -]*: )*(?:(?:EACCES|EPERM):|\[Errno (?:1|13)\])\s*(?:permission denied|operation not permitted)\b/i.exec(
          shellDiagnostic,
        );
      if (!errorPrefix) continue;
      // Node names the syscall: unlink/rmdir/rm delete the path, rename removes its source.
      const syscallDeletion = DELETE_SYSCALL.test(shellDiagnostic);
      let first = true;
      for (const match of shellDiagnostic
        .slice(errorPrefix[0].length)
        .matchAll(/'([^'\n]+)'|"([^"\n]+)"/g)) {
        const path = match[1] ?? match[2];
        if (path) add(path, deletion || (syscallDeletion && first));
        first = false;
      }
    }
    if (paths.size >= MAX_DENIED_PATHS) break;
  }
  return [...paths.values()].slice(0, MAX_DENIED_PATHS);
}

const SHELL_WORD = String.raw`('[^'\n]*'|"(?:[^"\\\n]|\\.)*"|[^\s;&|()<>]+)`;

function unquoteWord(word: string): string {
  if (/^'.*'$/.test(word)) return word.slice(1, -1);
  if (/^".*"$/.test(word)) return word.slice(1, -1).replace(/\\(.)/g, "$1");
  return word.replace(/\\(.)/g, "$1");
}

/**
 * Directories a shell command switches to with `cd` or `git -C`, in order and canonical.
 * Their diagnostics name paths relative to them, not to the tool's working directory.
 * Best effort: only literal arguments, never variables or command substitutions.
 */
export async function commandDirectories(
  command: string,
  cwd: string,
): Promise<{ cd: string[]; git: string[] }> {
  const directories = { cd: [] as string[], git: [] as string[] };
  let base = cwd;
  const pattern = new RegExp(
    String.raw`(?:^|[;&|(\n]\s*)(?:cd|pushd)\s+${SHELL_WORD}|\bgit\b((?:\s+(?:-c\s+\S+|--[\w-]+(?:=\S+)?|-[a-zA-Z]))*?)\s+-C\s*${SHELL_WORD}`,
    "g",
  );
  for (const match of command.slice(0, 64 * 1024).matchAll(pattern)) {
    const word = match[1] ?? match[3];
    if (!word || /[$`*?]/.test(word)) continue;
    try {
      const directory = await canonicalPath(unquoteWord(word), base);
      if (match[1]) {
        directories.cd.push(directory);
        // Later relative `cd` and `git -C` arguments start from here.
        base = directory;
      } else directories.git.push(directory);
    } catch {
      // An unresolvable argument is simply not used as a base directory.
    }
    if (directories.cd.length + directories.git.length >= 16) break;
  }
  return directories;
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

/**
 * Resolve a denied path from a diagnostic. Relative paths may be relative to a directory
 * the command switched to. Prefer an existing path that Safehouse actually blocks (only
 * there can it have caused the denial), then any existing path, then the most recent
 * directory switch, then the tool's working directory.
 */
async function resolveDeniedPath(
  denied: DeniedPath,
  cwd: string,
  directories: { cd: readonly string[]; git: readonly string[] },
  blocked: (path: string, deletion: boolean) => boolean,
): Promise<string | undefined> {
  const latest = (list: readonly string[]) => list[list.length - 1];
  if (denied.workingDirectory) {
    const directory = denied.git
      ? (latest(directories.git) ?? latest(directories.cd))
      : (latest(directories.cd) ?? latest(directories.git));
    return directory;
  }
  if (isAbsolute(denied.path) || denied.path === "~" || denied.path.startsWith("~/"))
    return canonicalPath(denied.path, cwd);
  const switched = denied.git
    ? [...directories.git].reverse().concat([...directories.cd].reverse())
    : [...directories.cd].reverse().concat([...directories.git].reverse());
  const bases = denied.git ? [...switched, cwd] : [cwd, ...switched];
  const existing: string[] = [];
  for (const base of bases) {
    const path = await canonicalPath(denied.path, base);
    if (await exists(path)) existing.push(path);
  }
  return (
    existing.find((path) => blocked(path, denied.deletion)) ??
    existing[0] ??
    canonicalPath(denied.path, switched[0] ?? cwd)
  );
}

/**
 * Whether macOS itself (file modes, a read-only or sealed volume) permits the access.
 * The launcher runs outside the sandbox, so this is independent of Safehouse. A path the
 * OS refuses would fail again after approval; never offer a grant that cannot help.
 */
async function osPermits(path: string, mode: AccessMode): Promise<boolean> {
  let existing = path;
  while (true) {
    try {
      await lstat(existing);
      break;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      // An untraversable parent refuses every kind of access.
      if (code === "EACCES" || code === "EPERM") return false;
      if (code !== "ENOENT") return true;
      const parent = dirname(existing);
      if (parent === existing) return true;
      existing = parent;
    }
  }
  // Deleting an existing entry needs write access to its directory, not to the entry.
  const [target, check] =
    mode === "allow-read"
      ? [existing, constants.R_OK]
      : mode === "allow-delete" && existing === path
        ? [dirname(path), constants.W_OK]
        : [existing, constants.W_OK];
  try {
    await access(target, check);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "EACCES" || error.code === "EPERM" || error.code === "EROFS")
    )
      return false;
  }
  return true;
}

async function draftForAccess(
  paths: AxonPaths,
  project: string,
  target: AccessTarget,
  base: FilesystemPreferences,
  mode: AccessMode,
  policy: AxonSafehousePolicy,
): Promise<FilesystemPreferences> {
  if ((await canonicalPath(target.path)) !== target.path)
    throw new Error("This filesystem path changed since review; retry the operation");
  if (target.projectModeChange) {
    // A read/write project includes deleting; it is offered once, as read and write.
    if (mode !== "allow-write") throw new Error("This project already has read-only access");
    return editFilesystemPreferences(paths, project, base, "mode", "read-write", policy);
  }
  return editFilesystemPreferences(paths, project, base, mode, target.path, policy);
}

/** Record a bounded, canonical proposal only after an operation reports a filesystem denial. */
export async function createFilesystemAccessRequest(options: {
  readonly paths: AxonPaths;
  readonly project: string;
  readonly cwd: string;
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly diagnostic: string;
  readonly authorize: () => Promise<AxonSafehousePolicy>;
}): Promise<string | undefined> {
  if (!isFilesystemAccessDenied(options.diagnostic)) return undefined;
  const explicitPath = options.input["path"];
  const candidates = deniedFilesystemTargets(options.diagnostic);
  const command = typeof options.input["command"] === "string" ? options.input["command"] : "";
  const directories = await commandDirectories(command, options.cwd).catch(() => ({
    cd: [],
    git: [],
  }));
  if (
    candidates.length === 0 &&
    options.tool !== "shell" &&
    options.tool !== "bash" &&
    typeof explicitPath === "string" &&
    explicitPath
  )
    candidates.push({ path: explicitPath, deletion: false });
  if (candidates.length === 0) {
    recordSafehouseEvent("access_request", "blocked", { reason: "unresolved" });
    return undefined;
  }
  const boundaryRevision = filesystemBoundaryRevision(options.paths);
  const policy = await options.authorize();
  for (const [id, request] of requests) {
    if (request.expiresAt <= Date.now()) requests.delete(id);
  }
  const project = await resolveFilesystemProject(options.paths, options.project);
  const original = await readFilesystemPreferences(options.paths, project);
  const protectedPaths = await protectedFilesystemPaths(options.paths, policy);
  const home = await canonicalPath(homedir());
  // Why no reviewable request was created; reported as a fixed code, never the path.
  let blockedReason:
    | "protected"
    | "policy_disallows"
    | "already_allowed"
    | "os_denied"
    | "unresolved" = "unresolved";
  const targets: AccessTarget[] = [];
  // Truncated or unparseable denials cannot establish that the whole operation was approved.
  let allPathsReviewable =
    options.diagnostic.length <= 64 * 1024 &&
    candidates.length < MAX_DENIED_PATHS &&
    options.diagnostic
      .split("\n")
      .every((line) => !isFilesystemAccessDenied(line) || deniedFilesystemPaths(line).length > 0);
  for (const candidate of candidates) {
    try {
      const resolved = await resolveDeniedPath(
        candidate,
        options.cwd,
        directories,
        (path, deletion) => {
          const access = projectPathAccess(project, original, path);
          return deletion ? !access.delete : !(access.read && access.write);
        },
      );
      if (!resolved) {
        allPathsReviewable = false;
        continue;
      }
      const requestedPath = resolved;
      // Explicit human denials must be changed deliberately in /safehouse, not by a tool retry.
      if (
        [...protectedPaths, ...original.denyPaths].some((denied) => isWithin(denied, requestedPath))
      ) {
        blockedReason = "protected";
        allPathsReviewable = false;
        continue;
      }
      let path = requestedPath;
      // Creating a file requires its directory. Show the actual existing grant scope to the user.
      while (true) {
        try {
          await lstat(path);
          break;
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
          const parent = dirname(path);
          if (parent === path) throw error;
          path = parent;
        }
      }
      // Never infer a whole-disk or home grant from a nonexistent descendant in a diagnostic.
      if (path !== requestedPath && (dirname(path) === path || isWithin(path, home))) {
        allPathsReviewable = false;
        continue;
      }
      const projectModeChange =
        original.projectMode === "read-only" && isWithin(project, requestedPath);
      // A read-only project is reviewed as a whole. Anywhere else, review only the denied
      // scope: a narrower write grant overrides its broader read-only ancestor.
      if (projectModeChange) path = project;
      // Several denied files often share one scope (or the whole read-only project).
      const shared = targets.findIndex((target) => target.path === path);
      if (shared !== -1) {
        const existing = targets[shared];
        // A deletion anywhere in the shared scope needs delete access for all of it.
        if (existing && candidate.deletion && !existing.deletion)
          targets[shared] = { ...existing, deletion: true };
        continue;
      }
      const target: AccessTarget = {
        requestedPath,
        path,
        projectModeChange,
        deletion: candidate.deletion,
      };
      const modes = await targetModes(
        options.paths,
        project,
        target,
        original,
        policy,
        options.tool,
      );
      if (modes.length === 0) {
        allPathsReviewable = false;
        // An already-allowed scope means Safehouse is not what blocked this path (for example a
        // bare `ls ..` entry resolved against the cwd, or plain Unix permissions): never prompt.
        if (blockedReason === "unresolved") {
          const access = projectPathAccess(project, original, target.path);
          blockedReason = (target.deletion ? access.delete : access.write)
            ? "already_allowed"
            : (await osPermits(target.requestedPath, "allow-read"))
              ? "policy_disallows"
              : "os_denied";
        }
        continue;
      }
      targets.push(target);
      if (targets.length >= MAX_DENIED_PATHS) break;
    } catch {
      allPathsReviewable = false;
      // Unparseable, protected, missing or unsupported paths remain denied; never guess a wider grant.
    }
  }
  if (targets.length === 0) {
    recordSafehouseEvent("access_request", "blocked", { reason: blockedReason });
    return undefined;
  }
  const request: AccessRequest = {
    id: randomUUID(),
    home: options.paths.home,
    project,
    tool: options.tool.replace(/\p{Cc}/gu, "?"),
    boundaryRevision,
    expiresAt: Date.now() + REQUEST_LIFETIME_MS,
    targets,
    allPathsReviewable,
  };
  // A repeated denial of the same scopes reuses its request and is not counted again.
  const scopes = targetScopes(targets);
  for (const existing of requests.values()) {
    if (
      existing.home === request.home &&
      existing.project === project &&
      existing.tool === request.tool &&
      existing.allPathsReviewable === request.allPathsReviewable &&
      existing.boundaryRevision === request.boundaryRevision &&
      targetScopes(existing.targets) === scopes
    )
      return existing.id;
  }
  while (requests.size >= MAX_REQUESTS) {
    const oldest = requests.keys().next().value;
    if (oldest === undefined) break;
    requests.delete(oldest);
  }
  requests.set(request.id, request);
  recordSafehouseEvent("access_request", "pending", { reason: "grantable" });
  return request.id;
}

function targetScopes(targets: readonly AccessTarget[]): string {
  return JSON.stringify(
    targets.map((target) => `${target.deletion ? "-" : "+"}${target.path}`).sort(),
  );
}

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const NON_DELETING_TOOLS = new Set([...READ_TOOLS, "write", "edit"]);

function modeAccess(mode: AccessMode): "read" | "write" | "delete" {
  return mode === "allow-read" ? "read" : mode === "allow-write" ? "write" : "delete";
}

async function targetModes(
  paths: AxonPaths,
  project: string,
  target: AccessTarget,
  original: FilesystemPreferences,
  policy: AxonSafehousePolicy,
  tool: string,
): Promise<AccessMode[]> {
  const modes: AccessMode[] = [];
  // Axon's file tools never delete; only commands and other tools may need delete access.
  const mayDelete = target.deletion || !NON_DELETING_TOOLS.has(tool);
  // Read tools only need to read. A missing path cannot be read or deleted, only created.
  const readOnlyTool = READ_TOOLS.has(tool);
  const exists = await lstat(target.requestedPath).then(
    () => true,
    () => false,
  );
  const current = projectPathAccess(project, original, target.path);
  // Inside the project, writable paths are always deletable: delete is never a separate choice.
  const insideProject = isWithin(project, target.path) || target.projectModeChange;
  for (const mode of ACCESS_MODES) {
    // A review may only add access. "Read-only" on a writable folder would be a downgrade.
    if (current[modeAccess(mode)]) continue;
    if (mode === "allow-delete" && (insideProject || !mayDelete || !exists)) continue;
    if (mode !== "allow-read" && readOnlyTool) continue;
    if (mode === "allow-read" && !exists && !readOnlyTool) continue;
    // A deletion is only unblocked by delete access; never offer a choice that cannot help.
    if (target.deletion && !insideProject && mode !== "allow-delete") continue;
    // macOS itself would still refuse: approving would only repeat the failure.
    if (!(await osPermits(target.requestedPath, mode))) continue;
    try {
      const draft = await draftForAccess(paths, project, target, original, mode, policy);
      // Offer only a choice that actually unblocks the denied path once saved.
      const granted = projectPathAccess(project, draft, target.requestedPath);
      if (granted[modeAccess(mode)] && JSON.stringify(draft) !== JSON.stringify(original))
        modes.push(mode);
    } catch {
      // Backend restrictions decide which choices exist, not child-supplied UI data.
    }
  }
  return modes;
}

async function requestModes(
  paths: AxonPaths,
  request: AccessRequest,
  original: FilesystemPreferences,
  policy: AxonSafehousePolicy,
): Promise<Map<AccessTarget, AccessMode[]>> {
  const denied = [...original.denyPaths, ...(await protectedFilesystemPaths(paths, policy))];
  const modes = new Map<AccessTarget, AccessMode[]>();
  for (const target of request.targets) {
    if (denied.some((path) => isWithin(path, target.requestedPath))) continue;
    const available = await targetModes(
      paths,
      request.project,
      target,
      original,
      policy,
      request.tool,
    );
    if (available.length) modes.set(target, available);
  }
  return modes;
}

/**
 * Each target gets the chosen access, or the widest narrower access it can still use:
 * "read, write and delete" falls back to read and write (always enough inside the
 * project), and "read and write" to read-only. Nothing is granted beyond the choice.
 */
function grantPlan(
  choice: AccessMode,
  modes: ReadonlyMap<AccessTarget, readonly AccessMode[]>,
): [AccessTarget, AccessMode][] {
  const plan: [AccessTarget, AccessMode][] = [];
  const allowed = ACCESS_MODES.slice(0, ACCESS_MODES.indexOf(choice) + 1).reverse();
  for (const [target, available] of modes) {
    const mode = allowed.find((candidate) => available.includes(candidate));
    if (mode) plan.push([target, mode]);
  }
  return plan;
}

export function hasFilesystemAccessRequest(paths: AxonPaths, id: string): boolean {
  const request = requests.get(id);
  return request?.home === paths.home && request.expiresAt > Date.now();
}

const TOOL_ACTIONS: Readonly<Record<string, string>> = {
  read: "read a file",
  write: "write a file",
  edit: "edit a file",
  grep: "search files",
  find: "find files",
  ls: "list a folder",
  shell: "run a command",
  bash: "run a command",
};

function displayPath(path: string): string {
  return formatHomePath(path).replace(/\p{Cc}/gu, "?");
}

function listPaths(paths: readonly string[], separator: string): string {
  const shown = paths.slice(0, LISTED_PATHS).map(displayPath);
  const more = paths.length - shown.length;
  return [...shown, ...(more > 0 ? [`+${more} more`] : [])].join(separator);
}

/** Short, plain-language review text for the terminal and RPC clients such as Paseo. */
async function describeAccessRequest(
  request: AccessRequest,
  targets: readonly AccessTarget[],
  liveGrant: boolean,
): Promise<string> {
  const action = TOOL_ACTIONS[request.tool] ?? `use ${request.tool}`;
  const home = await canonicalPath(homedir());
  const broad = targets.filter((target) => isBroadFilesystemScope(target.path, home));
  const footer = [
    ...(broad.length
      ? [
          `Broad grant: ${listPaths(
            broad.map((target) => target.path),
            ", ",
          )} includes all descendants that are not protected or blocked.`,
        ]
      : []),
    "Saved for this project. Remove it anytime with /safehouse.",
    ...(liveGrant
      ? [
          "When all required access is approved, Axon's file and shell tools retry once.",
          "The entire operation runs again; any earlier changes may be repeated.",
        ]
      : ["Pi restarts and resumes this chat to apply it."]),
  ];
  const outside = targets.filter(
    (target) => !target.projectModeChange && !isWithin(request.project, target.path),
  );
  const notes = [
    ...(outside.length
      ? [
          targets.length === 1
            ? "This is outside the project. Agent tools ask before using paths outside it."
            : `${outside.length === targets.length ? "All are" : `${outside.length} are`} outside the project. Agent tools ask before using paths outside it.`,
        ]
      : []),
    ...(targets.some((target) => target.deletion && outside.includes(target))
      ? ["Deleting outside the project always needs approval, even where writing is allowed."]
      : []),
  ];
  const [only] = targets;
  if (targets.length === 1 && only) {
    let grant: string | undefined;
    if (only.projectModeChange) {
      grant = `read and write for the whole project ${displayPath(only.path)}`;
    } else {
      const isDirectory = await lstat(only.path)
        .then((status) => status.isDirectory())
        .catch(() => false);
      if (isDirectory) grant = `${displayPath(only.path)} and everything inside`;
      else if (only.path !== only.requestedPath) grant = displayPath(only.path);
    }
    return [
      `The agent tried to ${only.deletion ? `${action} that deletes` : action}:`,
      `  ${displayPath(only.requestedPath)}`,
      ...(grant ? [`Allowing grants: ${grant}`] : []),
      ...notes,
      ...footer,
    ].join("\n");
  }
  const scopes = targets.map((target) =>
    target.projectModeChange ? `${target.path} (whole project)` : target.path,
  );
  return [
    `The agent tried to ${action} and was blocked from ${targets.length} paths:`,
    `  ${listPaths(scopes, "\n  ")}`,
    "Folders include everything inside.",
    ...notes,
    ...footer,
  ].join("\n");
}

const MODE_LABELS: Readonly<Record<AccessMode, string>> = {
  "allow-read": "read-only",
  "allow-write": "read and write",
  "allow-delete": "read, write and delete",
};

function modeRank(mode: AccessMode): number {
  return ACCESS_MODES.indexOf(mode);
}

function choiceLabel(mode: AccessMode, count: number, total: number): string {
  const access = MODE_LABELS[mode];
  if (total === 1) return `Allow ${access}`;
  return count === total
    ? `Allow ${access} for all ${total}`
    : `Allow ${access} for ${count} of ${total}`;
}

/** Names the exact grants and remaining blocks for the tool result. */
function summarizeGrant(
  granted: readonly [AccessTarget, AccessMode][],
  targets: readonly AccessTarget[],
): string {
  const scopes = (mode: AccessMode) =>
    granted.filter(([, grantedMode]) => grantedMode === mode).map(([target]) => target.path);
  const parts = [...ACCESS_MODES]
    .reverse()
    .filter((mode) => scopes(mode).length)
    .map((mode) => `${MODE_LABELS[mode]} for ${listPaths(scopes(mode), ", ")}`);
  const grantedTargets = new Set(granted.map(([target]) => target));
  const blocked = targets.filter((target) => !grantedTargets.has(target)).map((t) => t.path);
  return [
    `allowed ${parts.join("; ")} (saved for this project)`,
    ...(blocked.length ? [`still blocked: ${listPaths(blocked, ", ")}`] : []),
  ].join("; ");
}

/** Approval input and grant validation remain parent-owned, including during an active tool. */
export async function runFilesystemAccessPrompt(
  paths: AxonPaths,
  cwd: string,
  id: string,
  ui: AxonSafehouseMenuUI,
  options: {
    readonly signal: AbortSignal;
    readonly authorize: () => Promise<AxonSafehousePolicy>;
    readonly beforeSave?: () => Promise<void>;
    readonly liveGrant?: boolean;
    /** Which approval surface showed the prompt, for telemetry only. */
    readonly source?: "tui" | "rpc";
  },
): Promise<AccessDecision> {
  const startedAt = Date.now();
  let decided = false;
  const recordDecision = (
    outcome: "selected" | "dismissed" | "cancelled" | "failed",
    reason: string,
  ): void => {
    decided = true;
    recordSafehouseEvent("access_decision", outcome, {
      reason,
      durationMs: Date.now() - startedAt,
      ...(options.source ? { safehouseSource: options.source } : {}),
    });
  };
  const request = requests.get(id);
  requests.delete(id); // A late or replayed dialog cannot reuse an approval.
  const isCurrent = (review: AccessRequest) =>
    review.expiresAt > Date.now() && review.boundaryRevision === filesystemBoundaryRevision(paths);
  if (
    !request ||
    request.home !== paths.home ||
    request.project !== (await resolveFilesystemProject(paths, cwd)) ||
    !isCurrent(request)
  ) {
    recordDecision("failed", "expired");
    throw new Error("This access request expired or permissions changed; retry the operation");
  }
  options.signal.throwIfAborted();
  const original = await readFilesystemPreferences(paths, cwd);
  const policy = await options.authorize();
  const modes = await requestModes(paths, request, original, policy);
  // A preceding in-chat grant may expand access while this request is queued. Review
  // against the latest saved permissions, but never show a stale proposal after revocation.
  if (!isCurrent(request)) {
    recordDecision("failed", "expired");
    throw new Error("This access request expired or permissions changed; retry the operation");
  }
  const targets = [...modes.keys()];
  if (!targets.length) {
    recordDecision("failed", "policy_disallows");
    throw new Error("This path cannot be granted under the current Safehouse policy");
  }
  const offered = ACCESS_MODES.filter((mode) =>
    targets.some((target) => modes.get(target)?.includes(mode)),
  );
  // Inside the project, read and write already includes deleting.
  const deletesWithWrite = targets.every(
    (target) => target.projectModeChange || isWithin(request.project, target.path),
  );
  ui.intro("Axon Safehouse");
  ui.note(
    await describeAccessRequest(request, targets, options.liveGrant === true),
    "Access blocked",
  );
  const choice = await ui.select<"no" | AccessMode>({
    signal: options.signal,
    message: targets.length === 1 ? "Allow it?" : "Allow them?",
    initialValue: "no",
    options: [
      {
        value: "no",
        label: targets.length === 1 ? "No, keep it blocked" : "No, keep them blocked",
      },
      ...offered.map((mode) => ({
        value: mode,
        label: choiceLabel(mode, grantPlan(mode, modes).length, targets.length),
        hint:
          mode === "allow-read"
            ? "view, no changes"
            : mode === "allow-delete" || deletesWithWrite
              ? "edit, create and delete"
              : "edit and create; deleting still asks",
      })),
    ],
  });
  if (prompts.isCancel(choice) || choice === "no") {
    // Dismissal, Escape and the review timeout all cancel; only an explicit "No" is a denial.
    if (prompts.isCancel(choice)) recordDecision("cancelled", "cancelled");
    else recordDecision("dismissed", "denied");
    ui.outro("Kept blocked. Nothing changed.");
    return { saved: false };
  }
  if (!offered.includes(choice)) {
    recordDecision("failed", "not_permitted");
    throw new Error("Invalid filesystem access choice");
  }
  let draft: FilesystemPreferences | undefined;
  const granted: [AccessTarget, AccessMode][] = [];
  try {
    options.signal.throwIfAborted();
    if (!isCurrent(request)) {
      recordDecision("failed", "expired");
      throw new Error("This access request expired or permissions changed; retry the operation");
    }
    const currentPolicy = await options.authorize();
    // Revalidate every scope against the current backend policy; drop any that no longer apply.
    let next = original;
    const plan = grantPlan(choice, await requestModes(paths, request, original, currentPolicy));
    // Outer scopes first, so nested ones can reuse their grant.
    plan.sort(([left], [right]) => left.path.length - right.path.length);
    for (const [target, mode] of plan) {
      // A scope inside one already granted here (same or wider access) needs no separate rule.
      if (
        granted.some(
          ([outer, outerMode]) =>
            isWithin(outer.path, target.path) && modeRank(outerMode) >= modeRank(mode),
        )
      ) {
        granted.push([target, mode]);
        continue;
      }
      try {
        next = await draftForAccess(paths, request.project, target, next, mode, currentPolicy);
        granted.push([target, mode]);
      } catch {
        // Overlapping or newly restricted scopes stay blocked and are reported as such.
      }
    }
    if (!granted.length) {
      recordDecision("failed", "not_permitted");
      throw new Error("This filesystem access choice is no longer permitted");
    }
    draft = next;
    await options.beforeSave?.();
    options.signal.throwIfAborted();
    if (!isCurrent(request)) {
      recordDecision("failed", "expired");
      throw new Error("This access request expired or permissions changed; retry the operation");
    }
    await saveFilesystemPreferences(paths, cwd, draft, original, currentPolicy, {
      liveGrant: options.liveGrant === true,
      expectedBoundaryRevision: request.boundaryRevision,
      signal: options.signal,
    });
  } catch (error) {
    const cancelled = options.signal.aborted;
    if (!decided)
      recordDecision(cancelled ? "cancelled" : "failed", cancelled ? "cancelled" : "unavailable");
    if (draft && !cancelled)
      recordSafehouseSettingsChanges(original, draft, "access_grant", "failed", "unavailable");
    throw error;
  }
  recordDecision(
    "selected",
    choice === "allow-read"
      ? "allow_read"
      : choice === "allow-write"
        ? "allow_write"
        : "allow_delete",
  );
  recordSafehouseSettingsChanges(original, draft, "access_grant", "success");
  // Retry only when the saved access covers what every blocked step needed: deleting for a
  // deletion, writing for write/edit, reading for the read tools, else the chosen access.
  const saved = draft;
  const retry =
    options.liveGrant === true &&
    request.allPathsReviewable &&
    request.targets.every((target) => {
      if (!granted.some(([approved]) => approved === target)) return false;
      const needed = target.deletion
        ? "delete"
        : ["write", "edit"].includes(request.tool)
          ? "write"
          : ["read", "grep", "find", "ls"].includes(request.tool)
            ? "read"
            : modeAccess(choice);
      return projectPathAccess(request.project, saved, target.requestedPath)[needed];
    });
  const count = granted.length === 1 ? "" : ` ${granted.length} paths`;
  ui.outro(
    options.liveGrant
      ? `Allowed${count}. Continuing your task.`
      : `Allowed${count}. Resuming your chat; the blocked step won't rerun on its own.`,
  );
  return { saved: true, summary: summarizeGrant(granted, request.targets), retry };
}
