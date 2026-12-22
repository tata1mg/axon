import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { z } from "zod";

import { withFileLock } from "../launcher/file-lock.ts";
import type { AxonPaths } from "../product/paths.ts";
import { projectConfigurationKey, resolveProjectDirectory } from "../product/project-paths.ts";
import { atomicJson, readJson } from "../sessions/files.ts";
import { blockedHostsSchema } from "./network.ts";
import { type AxonSafehousePolicy, axonSafehouseFailure } from "./policy.ts";
import { AxonSafehouseProtectedPathPermissionError } from "./startup-permissions.ts";

// Git uses normal user configuration, credential helpers and SSH authentication.
// Explicit backend/user filesystem denials still override these grants.
export const GIT_USER_PATHS = [
  ".ssh",
  ".gitconfig",
  ".gitconfig.lock",
  ".git-credentials",
  ".git-credentials.lock",
  ".config/git",
  ".config/gh",
  ".netrc",
] as const;

// MCP configuration, OAuth credentials and their locks are normal user-owned state.
export const MCP_USER_PATHS = [".config/mcp"] as const;
export const MCP_STATE_FILES = ["mcp.json", "mcp-auth.json"] as const;

export const PI_STATE_FILES = [
  ...MCP_STATE_FILES,
  "auth.json",
  "settings.json",
  "trust.json",
  "models.json",
  "models-store.json",
  "litellm-models-dev.json",
  "axon-changelog.json",
  "terminal-preferences.json",
] as const;
// Agent definitions are user-owned persistent data, not executable extension packages.
export const PI_STATE_DIRECTORIES = ["sessions", "pi-org-telemetry", "agents"] as const;
export type FilesystemOperation =
  | "allow-read"
  | "allow-write"
  | "allow-delete"
  | "deny"
  | "revoke"
  | "mode";

const pathList = z.array(z.string().min(1).max(4096)).max(64);
export const filesystemPreferencesSchema = z.strictObject({
  schemaVersion: z.literal(1),
  projectMode: z.enum(["read-only", "read-write"]),
  /** Inside the project: read-only. Outside: agent tools may read without asking. */
  readPaths: pathList,
  /** Outside the project: agent tools may read and write without asking; deleting still asks. */
  writePaths: pathList,
  /** Outside the project: agent tools may read, write and delete without asking. */
  deletePaths: pathList.default([]),
  denyPaths: pathList,
  // The only user networking setting; no hosts are blocked by default.
  blockedHosts: blockedHostsSchema.default([]),
});
export type FilesystemPreferences = z.infer<typeof filesystemPreferencesSchema>;

// Each invocation takes a snapshot of saved user choices. Another process cannot silently
// widen its running sandbox; subsequent launches load the latest saved project configuration.
const invocationPreferences = new Map<string, FilesystemPreferences>();
const preferenceListeners = new Map<string, Set<(requiresRestart: boolean) => void>>();
const preferenceRevisions = new Map<string, number>();
const boundaryRevisions = new Map<string, number>();

export function filesystemPreferencesRevision(paths: AxonPaths): number {
  return preferenceRevisions.get(paths.home) ?? 0;
}

/** Changes that require a restart invalidate queued access reviews. */
export function filesystemBoundaryRevision(paths: AxonPaths): number {
  return boundaryRevisions.get(paths.home) ?? 0;
}

export function watchFilesystemPreferences(
  paths: AxonPaths,
  changed: (requiresRestart: boolean) => void,
): () => void {
  let listeners = preferenceListeners.get(paths.home);
  if (!listeners) {
    listeners = new Set();
    preferenceListeners.set(paths.home, listeners);
  }
  listeners.add(changed);
  return () => {
    listeners.delete(changed);
    if (!listeners.size) preferenceListeners.delete(paths.home);
  };
}

function commitFilesystemPreferences(
  paths: AxonPaths,
  key: string,
  preferences: FilesystemPreferences,
  requiresRestart: boolean,
): void {
  // Revocations must stop the old processes before publishing the new permissions.
  for (const changed of preferenceListeners.get(paths.home) ?? []) changed(requiresRestart);
  invocationPreferences.set(key, structuredClone(preferences));
  const revision = filesystemPreferencesRevision(paths) + 1;
  preferenceRevisions.set(paths.home, revision);
  if (requiresRestart) boundaryRevisions.set(paths.home, revision);
}

export function isWithin(root: string, path: string): boolean {
  const difference = relative(root, path);
  return difference !== ".." && !difference.startsWith(`..${sep}`) && !isAbsolute(difference);
}

export function isBroadFilesystemScope(path: string, home: string): boolean {
  return (
    dirname(path) === parse(path).root ||
    isWithin(path, home) ||
    path === "/private/var" ||
    path === "/private/tmp" ||
    path === "/private/etc" ||
    path === "/System/Volumes/Data"
  );
}

export interface PathAccess {
  readonly read: boolean;
  readonly write: boolean;
  readonly delete: boolean;
}

const NO_ACCESS: PathAccess = Object.freeze({ read: false, write: false, delete: false });
const READ_ONLY: PathAccess = Object.freeze({ read: true, write: false, delete: false });
const READ_WRITE: PathAccess = Object.freeze({ read: true, write: true, delete: false });
const FULL_ACCESS: PathAccess = Object.freeze({ read: true, write: true, delete: true });

/**
 * What one access mode allows. "session" is Pi itself (its UI, extensions and MCP servers);
 * "agent" is the brokered agent tools (read, write, edit, grep, find, ls and shell commands).
 *
 * Inside the project both have full access, narrowed only by blocked paths, read-only
 * paths and a read-only project. A more specific write grant wins over a broader read-only
 * path; a block or a read-only project cannot be overridden.
 *
 * Outside the project Pi keeps full access (blocked paths still apply), while agent tools
 * get only what the user approved or configured: read-only paths can be read, read/write
 * paths read and written, and read/write/delete paths also deleted. The most specific
 * rule wins. Anything else is reviewed in chat before the agent tool can use it.
 */
export function projectPathAccess(
  project: string,
  preferences: FilesystemPreferences,
  path: string,
  scope: "agent" | "session" = "agent",
): PathAccess {
  if (preferences.denyPaths.some((denied) => isWithin(denied, path))) return NO_ACCESS;
  const insideProject = isWithin(project, path);
  if (insideProject && preferences.projectMode === "read-only") return READ_ONLY;
  // The most specific rule that contains the path decides its access.
  let match: { length: number; access: PathAccess } = { length: -1, access: NO_ACCESS };
  const consider = (roots: readonly string[], access: PathAccess, offset = 0) => {
    for (const root of roots) {
      const length = root.length + offset;
      if (!isWithin(root, path) || length < match.length) continue;
      // Saved lists are exclusive, so equal lengths only occur for the same path.
      if (length === match.length && !widerAccess(access, match.access)) continue;
      match = { length, access };
    }
  };
  if (insideProject) {
    // The project is only the default: an explicit rule on the project path itself wins.
    consider([project], FULL_ACCESS, -0.5);
    // Inside a read/write project every writable path is also deletable without asking.
    consider([...preferences.writePaths, ...preferences.deletePaths], FULL_ACCESS);
    consider(preferences.readPaths, READ_ONLY);
    return match.access;
  }
  // Outside the project, rules only narrow Pi through explicit blocks (checked above).
  if (scope === "session") return FULL_ACCESS;
  consider(preferences.readPaths, READ_ONLY);
  consider(preferences.writePaths, READ_WRITE);
  consider(preferences.deletePaths, FULL_ACCESS);
  return match.access;
}

function widerAccess(left: PathAccess, right: PathAccess): boolean {
  return (
    Number(left.read) + Number(left.write) + Number(left.delete) >
    Number(right.read) + Number(right.write) + Number(right.delete)
  );
}

function includesAccess(granted: PathAccess, required: PathAccess): boolean {
  return (
    (granted.read || !required.read) &&
    (granted.write || !required.write) &&
    (granted.delete || !required.delete)
  );
}

/**
 * True when `next` takes no access away from either Pi or its agent tools anywhere.
 * Access is constant between rule roots, so comparing every root (and the project) suffices.
 */
export function isFilesystemAccessExpansion(
  project: string,
  current: FilesystemPreferences,
  next: FilesystemPreferences,
): boolean {
  if (
    JSON.stringify(current.blockedHosts) !== JSON.stringify(next.blockedHosts) ||
    JSON.stringify([...current.denyPaths].sort()) !== JSON.stringify([...next.denyPaths].sort())
  )
    return false;
  if (current.projectMode === "read-write" && next.projectMode !== "read-write") return false;
  const roots = new Set([
    project,
    ...[current, next].flatMap((preferences) => [
      ...preferences.readPaths,
      ...preferences.writePaths,
      ...preferences.deletePaths,
    ]),
  ]);
  for (const root of roots) {
    for (const scope of ["agent", "session"] as const) {
      if (
        !includesAccess(
          projectPathAccess(project, next, root, scope),
          projectPathAccess(project, current, root, scope),
        )
      )
        return false;
    }
  }
  return true;
}

/** Launcher-owned permission decisions and compiled profiles; never agent-writable. */
export function filesystemControlDirectories(paths: AxonPaths): {
  settings: string;
  profiles: string;
} {
  const root = join(paths.home, "axon-safehouse");
  return { settings: join(root, "filesystem"), profiles: join(root, "profiles") };
}

/** Resolve symlinks, including existing ancestors of not-yet-created deny targets. */
export async function canonicalPath(path: string, cwd = process.cwd()): Promise<string> {
  if (
    Array.from(path).some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  ) {
    throw axonSafehouseFailure("Invalid filesystem permission path");
  }
  const expanded =
    path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  let existing = resolve(cwd, expanded);
  const suffix: string[] = [];
  while (true) {
    try {
      return resolve(await realpath(existing), ...suffix);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      const parent = dirname(existing);
      if (parent === existing) throw error;
      suffix.unshift(relative(parent, existing));
      existing = parent;
    }
  }
}

export async function filesystemPreferencesPath(paths: AxonPaths, cwd: string): Promise<string> {
  return preferencesPathForCheckout(paths, await resolveProjectDirectory(await canonicalPath(cwd)));
}

function preferencesPathForCheckout(paths: AxonPaths, checkout: string): string {
  const key = projectConfigurationKey(checkout);
  return join(filesystemControlDirectories(paths).settings, `${key}.json`);
}

async function readSavedFilesystemPreferences(destination: string): Promise<FilesystemPreferences> {
  try {
    const value = await readJson(destination);
    return filesystemPreferencesSchema.parse(
      value === undefined
        ? {
            schemaVersion: 1,
            projectMode: "read-write",
            readPaths: [],
            writePaths: [],
            deletePaths: [],
            denyPaths: [],
            blockedHosts: [],
          }
        : value,
    );
  } catch {
    // Corrupt or unsafe saved rules must not silently restore more permissive defaults.
    throw axonSafehouseFailure(`Local filesystem permissions are invalid: ${destination}`);
  }
}

export async function readFilesystemPreferences(
  paths: AxonPaths,
  cwd: string,
): Promise<FilesystemPreferences> {
  const resolved = await resolveProject(paths, cwd);
  const destination = preferencesPathForCheckout(paths, resolved.checkout);
  const cached = invocationPreferences.get(destination);
  if (cached !== undefined) return structuredClone(cached);
  const saved = await readSavedFilesystemPreferences(destination);
  // Global package/catalog commands have no project and only consume the host blocklist.
  const validated = resolved.blocked
    ? saved
    : await validatePreferencesForProject(
        paths,
        await assertProjectDirectory(resolved.project),
        resolved.boundary,
        saved,
      );
  if (JSON.stringify(saved) !== JSON.stringify(validated))
    throw axonSafehouseFailure("Saved filesystem paths changed; review the project permissions");
  // A concurrent initial read must not replace a configuration committed while it was waiting.
  const preferences = invocationPreferences.get(destination) ?? validated;
  invocationPreferences.set(destination, structuredClone(preferences));
  return structuredClone(preferences);
}

export async function protectedFilesystemPaths(
  paths: AxonPaths,
  policy?: AxonSafehousePolicy,
): Promise<string[]> {
  const backendPaths = (policy?.protectedPaths ?? []).map((path) => {
    if (!isAbsolute(path) && !path.startsWith("~/"))
      throw axonSafehouseFailure("Backend protected paths must be absolute or home-relative");
    return path;
  });
  return Promise.all(
    [
      // Nothing in the user's filesystem is blocked by default. Only the launcher's own
      // permission store and compiled profiles stay out of reach, so the agent cannot
      // rewrite the user's choices, plus any paths the backend policy protects.
      ...Object.values(filesystemControlDirectories(paths)),
      ...backendPaths,
    ].map(async (path) => {
      try {
        return await canonicalPath(path);
      } catch (error) {
        // Do not substitute an unresolved path: the denial must cover its symlink target too.
        if (
          error instanceof Error &&
          "code" in error &&
          (error.code === "EACCES" || error.code === "EPERM")
        ) {
          throw new AxonSafehouseProtectedPathPermissionError(path, error);
        }
        throw error;
      }
    }),
  );
}

/** Canonical directories requiring explicit launch approval or runtime isolation. */
interface ProjectBoundary {
  readonly home: string;
  readonly axonHome: string;
}

// Approval belongs to this launch's async scope, never saved settings or child environments.
const approvedProjectDirectory = new AsyncLocalStorage<{
  readonly directory: string;
  readonly axonHome: string;
}>();

function isProjectDirectoryApproved(directory: string, boundary: ProjectBoundary): boolean {
  const approval = approvedProjectDirectory.getStore();
  return approval?.directory === directory && approval.axonHome === boundary.axonHome;
}

async function projectBoundary(paths: AxonPaths): Promise<ProjectBoundary> {
  const [home, axonHome] = await Promise.all([canonicalPath(homedir()), canonicalPath(paths.home)]);
  return { home, axonHome };
}

function isBlockedProject(project: string, { home, axonHome }: ProjectBoundary): boolean {
  return (
    project === parse(project).root ||
    isWithin(project, home) ||
    isWithin(project, axonHome) ||
    isWithin(axonHome, project)
  );
}

/** Detect broad roots and Axon storage, even when the active launch has approved a root. */
export async function isBlockedProjectDirectory(paths: AxonPaths, cwd: string): Promise<boolean> {
  const [project, boundary] = await Promise.all([canonicalPath(cwd), projectBoundary(paths)]);
  return isBlockedProject(project, boundary);
}

/**
 * The Safehouse project is the enclosing Git checkout, matching the per-checkout
 * preferences, so Git works from any subdirectory. A checkout rooted at a blocked
 * directory (a dotfiles repository in home, say) falls back to the directory itself.
 */
async function projectForDirectory(directory: string, boundary: ProjectBoundary) {
  const checkout = await resolveProjectDirectory(directory);
  const project =
    checkout !== directory && !isBlockedProject(checkout, boundary) ? checkout : directory;
  return { checkout, project };
}

/** Every project fact one call needs, from a single canonicalization and checkout walk. */
async function resolveProject(paths: AxonPaths, cwd: string) {
  const [directory, boundary] = await Promise.all([canonicalPath(cwd), projectBoundary(paths)]);
  return {
    ...(await projectForDirectory(directory, boundary)),
    blocked:
      isBlockedProject(directory, boundary) && !isProjectDirectoryApproved(directory, boundary),
    boundary,
  };
}

export async function resolveFilesystemProject(paths: AxonPaths, cwd: string): Promise<string> {
  return (await resolveProject(paths, cwd)).project;
}

async function assertProjectDirectory(project: string): Promise<string> {
  if (!(await lstat(project)).isDirectory())
    throw axonSafehouseFailure("The project must be a directory");
  return project;
}

/** Run only a user-confirmed directory with launch-local approval; never approve Axon storage. */
export async function withApprovedFilesystemProject<Result>(
  paths: AxonPaths,
  cwd: string,
  operation: () => Promise<Result>,
): Promise<Result> {
  const [directory, boundary] = await Promise.all([canonicalPath(cwd), projectBoundary(paths)]);
  await assertProjectDirectory(directory);
  if (isWithin(boundary.axonHome, directory))
    throw axonSafehouseFailure("Axon runtime directories cannot be used as a project");
  return approvedProjectDirectory.run({ directory, axonHome: boundary.axonHome }, operation);
}

/** Validate the launch directory, then return its project and the boundary used to check it. */
async function validatedProject(paths: AxonPaths, cwd: string) {
  const [directory, boundary] = await Promise.all([canonicalPath(cwd), projectBoundary(paths)]);
  // Checked before the checkout walk, which needs the directory to exist.
  if (isBlockedProject(directory, boundary) && !isProjectDirectoryApproved(directory, boundary))
    throw axonSafehouseFailure(
      "Choose a project directory, or launch Axon interactively to confirm a home or filesystem root. Axon runtime directories cannot be used as a project",
    );
  const { project } = await projectForDirectory(directory, boundary);
  return { project: await assertProjectDirectory(project), boundary };
}

/** Broad project roots require launch-local approval; additional grants remain restricted. */
export async function validateFilesystemProject(paths: AxonPaths, cwd: string): Promise<string> {
  return (await validatedProject(paths, cwd)).project;
}

export async function validateFilesystemPreferences(
  paths: AxonPaths,
  cwd: string,
  value: FilesystemPreferences,
  policy?: AxonSafehousePolicy,
): Promise<FilesystemPreferences> {
  const { project, boundary } = await validatedProject(paths, cwd);
  return validatePreferencesForProject(paths, project, boundary, value, policy);
}

async function validatePreferencesForProject(
  paths: AxonPaths,
  project: string,
  { axonHome }: ProjectBoundary,
  value: FilesystemPreferences,
  policy?: AxonSafehousePolicy,
): Promise<FilesystemPreferences> {
  const preferences = filesystemPreferencesSchema.parse(value);
  if (
    (policy?.allowAdditionalReadPaths === false && preferences.readPaths.length > 0) ||
    (policy?.allowAdditionalWritePaths === false &&
      (preferences.writePaths.length > 0 || preferences.deletePaths.length > 0))
  )
    throw axonSafehouseFailure("Backend policy does not permit these additional filesystem grants");
  const protectedPaths = await protectedFilesystemPaths(paths, policy);
  const essentialPaths = await Promise.all(
    [
      ...PI_STATE_DIRECTORIES.map((directory) =>
        directory === "sessions" ? paths.piSessions : join(paths.pi, directory),
      ),
      ...PI_STATE_FILES.flatMap((filename) => [
        join(paths.pi, filename),
        join(paths.pi, `${filename}.lock`),
      ]),
      // Include canonical targets even before the beta aliases have been created.
      ...MCP_STATE_FILES.flatMap((filename) => [
        join(paths.piMcpDirectory, filename),
        join(paths.piMcpDirectory, `${filename}.lock`),
      ]),
    ].map((path) => canonicalPath(path)),
  );
  const assigned = new Set<string>();
  for (const key of ["readPaths", "writePaths", "deletePaths", "denyPaths"] as const) {
    preferences[key] = [
      ...new Set(await Promise.all(preferences[key].map((path) => canonicalPath(path, project)))),
    ];
    for (const path of preferences[key]) {
      if (assigned.has(path)) throw axonSafehouseFailure(`Assign only one access mode to ${path}`);
      assigned.add(path);
      if (key === "denyPaths") {
        if (
          essentialPaths.some((essential) => isWithin(path, essential) || isWithin(essential, path))
        )
          throw axonSafehouseFailure(
            "Essential Pi state cannot be denied; choose a narrower project path",
          );
        continue;
      }
      // `/` and home are valid scopes (for example a read-only home). Axon-managed
      // storage always stays writable for Pi, so it cannot carry its own rule.
      if (isWithin(axonHome, path))
        throw axonSafehouseFailure("Filesystem grants cannot target Axon-managed storage");
      if (protectedPaths.some((protectedPath) => isWithin(protectedPath, path)))
        throw axonSafehouseFailure(`This path is protected: ${path}`);
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(path);
      } catch (error) {
        // A granted path deleted after approval (a cleaned build directory, say) grants
        // nothing until it is recreated; it must not break every later profile compile.
        // New grants are checked for existence when they are added.
        if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
        throw error;
      }
      if (!info.isFile() && !info.isDirectory())
        throw axonSafehouseFailure("Grant only regular files or directories");
    }
  }
  // Match the shared JSON reader's size bound so saved profiles can always be read back.
  if (Buffer.byteLength(JSON.stringify(preferences)) + 1 > 64 * 1024)
    throw axonSafehouseFailure("Filesystem permission profile exceeds the 64 KiB limit");
  // A parent directory grant still excludes any protected descendants at policy generation.
  return preferences;
}

export async function editFilesystemPreferences(
  paths: AxonPaths,
  cwd: string,
  preferences: FilesystemPreferences,
  operation: FilesystemOperation,
  value: string | readonly string[],
  policy?: AxonSafehousePolicy,
): Promise<FilesystemPreferences> {
  const next = filesystemPreferencesSchema.parse(preferences);
  if (operation === "mode") {
    next.projectMode = z.enum(["read-only", "read-write"]).parse(value);
  } else {
    const values = typeof value === "string" ? [value] : value;
    if (!values.length || values.some((path) => !path))
      throw axonSafehouseFailure("A path is required");
    for (const entry of values) {
      const path = await canonicalPath(entry, cwd);
      if (
        operation === "allow-read" ||
        operation === "allow-write" ||
        operation === "allow-delete"
      ) {
        try {
          await lstat(path);
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT")
            throw axonSafehouseFailure(`This path does not exist: ${path}`);
          throw error;
        }
      }
      for (const key of ["readPaths", "writePaths", "deletePaths", "denyPaths"] as const)
        next[key] = next[key].filter((existing) => existing !== path);
      if (operation === "allow-read") next.readPaths.push(path);
      else if (operation === "allow-write") next.writePaths.push(path);
      else if (operation === "allow-delete") next.deletePaths.push(path);
      else if (operation === "deny") next.denyPaths.push(path);
    }
  }
  return validateFilesystemPreferences(paths, cwd, next, policy);
}

/** Persist reviewed user choices locally; never persist backend authorization or compiled grants. */
export async function saveFilesystemPreferences(
  paths: AxonPaths,
  cwd: string,
  preferences: FilesystemPreferences,
  expected?: FilesystemPreferences,
  policy?: AxonSafehousePolicy,
  options?: {
    readonly liveGrant: boolean;
    readonly expectedBoundaryRevision?: number;
    readonly signal?: AbortSignal;
  },
): Promise<FilesystemPreferences> {
  options?.signal?.throwIfAborted();
  const destination = await filesystemPreferencesPath(paths, cwd);
  return withFileLock(
    `${destination}.lock`,
    async () => {
      const revision = filesystemPreferencesRevision(paths);
      if (
        options?.expectedBoundaryRevision !== undefined &&
        options.expectedBoundaryRevision !== filesystemBoundaryRevision(paths)
      )
        throw axonSafehouseFailure("Filesystem permissions changed; reopen the access review");
      const current = await readFilesystemPreferences(paths, cwd);
      const saved = await readSavedFilesystemPreferences(destination);
      if (
        (expected && JSON.stringify(current) !== JSON.stringify(expected)) ||
        JSON.stringify(current) !== JSON.stringify(saved)
      )
        throw axonSafehouseFailure("Filesystem permissions changed; restart Axon before saving");
      const validated = await validateFilesystemPreferences(paths, cwd, preferences, policy);
      // Editors review canonical paths. A replaced symlink must not redirect an approval.
      if (JSON.stringify(validated) !== JSON.stringify(preferences))
        throw axonSafehouseFailure(
          "Filesystem paths changed since review; reopen the editor before saving",
        );
      if (filesystemPreferencesRevision(paths) !== revision)
        throw axonSafehouseFailure(
          "Filesystem permissions changed; reopen the editor before saving",
        );
      if (options?.liveGrant) {
        const project = await resolveFilesystemProject(paths, cwd);
        // Live approvals may only expand access, for Pi and for its agent tools. Revocations
        // require replacing Pi, whose compiled profile could otherwise retain removed access.
        if (!isFilesystemAccessExpansion(project, current, validated))
          throw axonSafehouseFailure("Revoking filesystem access requires the /safehouse editor");
        if (filesystemPreferencesRevision(paths) !== revision)
          throw axonSafehouseFailure("Filesystem permissions changed; retry the access request");
      }
      options?.signal?.throwIfAborted();
      // Publish durable state before notifying the live session. Failed writes leave it unchanged.
      await atomicJson(destination, validated);
      commitFilesystemPreferences(paths, destination, validated, !options?.liveGrant);
      return validated;
    },
    options?.signal === undefined ? {} : { signal: options.signal },
  );
}
