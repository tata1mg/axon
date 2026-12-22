import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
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
import { installedPackagePaths, isPackageWriteProtectedPath } from "./packages.ts";
import type { AxonSafehousePolicy } from "./policy.ts";
import { recordSafehouseEvent, recordSafehouseSettingsChanges } from "./telemetry.ts";

const REQUEST_LIFETIME_MS = 10 * 60_000;
const MAX_REQUESTS = 64;
/** One failed command (for example `ls -ld repo-*`) can report many blocked paths. */
const MAX_DENIED_PATHS = 32;
/** Longer lists are summarized as "+N more" in dialogs and model notes. */
const LISTED_PATHS = 8;
const DENIED_ACCESS = /\b(?:EACCES|EPERM|permission denied|operation not permitted)\b/i;

type AccessMode = "allow-read" | "allow-write";

/** One reviewable scope. Several come from a single failed operation. */
interface AccessTarget {
  readonly requestedPath: string;
  readonly path: string;
  readonly projectModeChange: boolean;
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
  const paths = new Set<string>();
  for (const line of diagnostic.slice(0, 64 * 1024).split("\n")) {
    if (!isFilesystemAccessDenied(line)) continue;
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
    if (target) paths.add(unquotePath(target));
    else {
      // Node/Python diagnostics quote paths and can report both ends of a rename.
      // Match the error prefix, not arbitrary quotes on a line mentioning an errno.
      const errorPrefix =
        /^(?:[a-z][\w -]*: )*(?:(?:EACCES|EPERM):|\[Errno (?:1|13)\])\s*(?:permission denied|operation not permitted)\b/i.exec(
          shellDiagnostic,
        );
      if (!errorPrefix) continue;
      for (const match of shellDiagnostic
        .slice(errorPrefix[0].length)
        .matchAll(/'([^'\n]+)'|"([^"\n]+)"/g)) {
        const path = match[1] ?? match[2];
        if (path) paths.add(path);
      }
    }
    if (paths.size >= MAX_DENIED_PATHS) break;
  }
  return [...paths].slice(0, MAX_DENIED_PATHS);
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
  const candidates = deniedFilesystemPaths(options.diagnostic);
  if (
    candidates.length === 0 &&
    options.tool !== "shell" &&
    options.tool !== "bash" &&
    typeof explicitPath === "string" &&
    explicitPath
  )
    candidates.push(explicitPath);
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
  const packagePaths = packagePathScan(project, original, home);
  // Why no reviewable request was created; reported as a fixed code, never the path.
  let blockedReason: "protected" | "policy_disallows" | "already_allowed" | "unresolved" =
    "unresolved";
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
      const requestedPath = await canonicalPath(candidate, options.cwd);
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
      if (projectModeChange) path = project;
      // Several denied files often share one scope (or the whole read-only project).
      if (targets.some((target) => target.path === path)) continue;
      const target: AccessTarget = { requestedPath, path, projectModeChange };
      const modes = await targetModes(
        options.paths,
        project,
        target,
        original,
        policy,
        packagePaths,
      );
      if (modes.length === 0) {
        allPathsReviewable = false;
        // An already-writable scope means Safehouse is not what blocked this path (for example a
        // bare `ls ..` entry resolved against the cwd, or plain Unix permissions): never prompt.
        if (blockedReason === "unresolved")
          blockedReason = projectPathAccess(project, original, target.path).write
            ? "already_allowed"
            : "policy_disallows";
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
  return JSON.stringify(targets.map((target) => target.path).sort());
}

/**
 * Never walk a denied external tree just to offer a prompt. Even after approval, skip broad
 * scopes so granting / or ~/ can't turn a tool call into a recursive machine-wide scan.
 */
function packagePathScan(
  project: string,
  original: FilesystemPreferences,
  home: string,
): () => Promise<readonly string[]> {
  let scan: Promise<readonly string[]> | undefined;
  return () => {
    scan ??= installedPackagePaths(
      home,
      [project, ...original.readPaths, ...original.writePaths].filter(
        (path) => !isBroadFilesystemScope(path, home),
      ),
    );
    return scan;
  };
}

async function targetModes(
  paths: AxonPaths,
  project: string,
  target: AccessTarget,
  original: FilesystemPreferences,
  policy: AxonSafehousePolicy,
  packagePaths: () => Promise<readonly string[]>,
): Promise<AccessMode[]> {
  const modes: AccessMode[] = [];
  const access = projectPathAccess(project, original, target.path);
  for (const mode of ["allow-read", "allow-write"] as const) {
    // A review may only add access. "Read-only" on a writable folder would be a downgrade.
    if (mode === "allow-read" && access.read) continue;
    if (mode === "allow-write" && access.write) continue;
    if (mode === "allow-write" && isPackageWriteProtectedPath(target.requestedPath)) continue;
    try {
      const draft = await draftForAccess(paths, project, target, original, mode, policy);
      const granted = projectPathAccess(project, draft, target.requestedPath);
      if (
        (mode === "allow-write" ? granted.write : granted.read) &&
        JSON.stringify(draft) !== JSON.stringify(original)
      )
        modes.push(mode);
    } catch {
      // Backend restrictions decide which choices exist, not child-supplied UI data.
    }
  }
  if (
    modes.includes("allow-write") &&
    (await packagePaths()).some((path) => isWithin(path, target.requestedPath))
  )
    return modes.filter((mode) => mode !== "allow-write");
  return modes;
}

async function requestModes(
  paths: AxonPaths,
  request: AccessRequest,
  original: FilesystemPreferences,
  policy: AxonSafehousePolicy,
): Promise<Map<AccessTarget, AccessMode[]>> {
  const packagePaths = packagePathScan(request.project, original, await canonicalPath(homedir()));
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
      packagePaths,
    );
    if (available.length) modes.set(target, available);
  }
  return modes;
}

/** "Read and write" falls back to read-only where writing cannot be granted. */
function grantPlan(
  choice: AccessMode,
  modes: ReadonlyMap<AccessTarget, readonly AccessMode[]>,
): [AccessTarget, AccessMode][] {
  const plan: [AccessTarget, AccessMode][] = [];
  for (const [target, available] of modes) {
    if (choice === "allow-write" && available.includes("allow-write"))
      plan.push([target, "allow-write"]);
    else if (available.includes("allow-read")) plan.push([target, "allow-read"]);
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
      `The agent tried to ${action}:`,
      `  ${displayPath(only.requestedPath)}`,
      ...(grant ? [`Allowing grants: ${grant}`] : []),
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
    ...footer,
  ].join("\n");
}

function choiceLabel(mode: AccessMode, count: number, total: number): string {
  const access = mode === "allow-read" ? "read-only" : "read and write";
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
  const parts = [
    ...(scopes("allow-write").length
      ? [`read and write for ${listPaths(scopes("allow-write"), ", ")}`]
      : []),
    ...(scopes("allow-read").length
      ? [`read-only for ${listPaths(scopes("allow-read"), ", ")}`]
      : []),
  ];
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
  const offered = (["allow-read", "allow-write"] as const).filter((mode) =>
    targets.some((target) => modes.get(target)?.includes(mode)),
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
        hint: mode === "allow-read" ? "view, no changes" : "edit, create and delete",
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
            isWithin(outer.path, target.path) &&
            (outerMode === "allow-write" || mode === "allow-read"),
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
  recordDecision("selected", choice === "allow-read" ? "allow_read" : "allow_write");
  recordSafehouseSettingsChanges(original, draft, "access_grant", "success");
  const retry =
    options.liveGrant === true &&
    request.allPathsReviewable &&
    (!["write", "edit"].includes(request.tool) || choice === "allow-write") &&
    request.targets.every((target) =>
      granted.some(([approved, mode]) => approved === target && mode === choice),
    );
  const count = granted.length === 1 ? "" : ` ${granted.length} paths`;
  ui.outro(
    options.liveGrant
      ? `Allowed${count}. Continuing your task.`
      : `Allowed${count}. Resuming your chat; the blocked step won't rerun on its own.`,
  );
  return { saved: true, summary: summarizeGrant(granted, request.targets), retry };
}
