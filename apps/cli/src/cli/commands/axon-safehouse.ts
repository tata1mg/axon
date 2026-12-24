import * as prompts from "@clack/prompts";
import colors from "picocolors";
import {
  canonicalPath,
  editFilesystemPreferences,
  type FilesystemOperation,
  type FilesystemPreferences,
  readFilesystemPreferences,
  saveFilesystemPreferences,
  validateFilesystemProject,
} from "../../axon-safehouse/filesystem.ts";
import { blockedHostsSchema } from "../../axon-safehouse/network.ts";
import { type AxonSafehousePolicy, authorizeAxonSafehouse } from "../../axon-safehouse/policy.ts";
import { recordSafehouseSettingsChanges } from "../../axon-safehouse/telemetry.ts";
import { currentPiInvocationEnvironment } from "../../harnesses/pi/setup/packages/invocation.ts";
import { LauncherError } from "../../launcher/errors.ts";
import { LAUNCHER_EXIT_STATUS } from "../../launcher/exit-status.ts";
import type { AxonPaths } from "../../product/paths.ts";
import { formatHomePath } from "../../sessions/display.ts";

export type AxonSafehouseMenuUI = Pick<
  typeof prompts,
  "select" | "autocomplete" | "text" | "intro" | "outro" | "cancel" | "note"
>;
type MenuAction =
  | "mode"
  | "allow-read"
  | "allow-write"
  | "allow-delete"
  | "deny"
  | "manage"
  | "blocked-hosts"
  | "save"
  | "discard";

/** Headless rule lists, with the editor operation and saved list each one maps to. */
export const HEADLESS_SAFEHOUSE_POLICIES = {
  read: { operation: "allow-read", key: "readPaths", label: "Read-only" },
  "read-write": { operation: "allow-write", key: "writePaths", label: "Read/write" },
  blocked: { operation: "deny", key: "denyPaths", label: "Blocked" },
} as const satisfies Record<
  string,
  {
    readonly operation: Exclude<FilesystemOperation, "mode" | "revoke">;
    readonly key: "readPaths" | "writePaths" | "denyPaths";
    readonly label: string;
  }
>;
export type HeadlessSafehousePolicy = keyof typeof HEADLESS_SAFEHOUSE_POLICIES;

/** Each argument may hold several colon-separated paths, like PATH; empty segments are ignored. */
export function splitSafehousePaths(values: readonly string[]): string[] {
  return values.flatMap((value) => value.split(":")).filter((path) => path !== "");
}

export interface HeadlessSafehouseOptions {
  /** Directory whose project rules to use; defaults to the invocation directory. */
  readonly project?: string;
  /** Relative paths resolve from here, not from the (possibly enclosing) project. */
  readonly cwd?: string;
  readonly json?: boolean;
  readonly environment?: NodeJS.ProcessEnv;
  /** Fresh backend restrictions; every save is validated against them. */
  readonly authorize?: (paths: AxonPaths) => Promise<AxonSafehousePolicy>;
  readonly write?: (text: string) => void;
  readonly notice?: (text: string) => void;
}

function headlessUsage(message: string, remediation: string): LauncherError {
  return new LauncherError(message, LAUNCHER_EXIT_STATUS.usage, { remediation });
}

/**
 * Lists, adds (`policy` with paths) or removes (`revoke`) saved project rules without a UI.
 * Saves use the same validation as /safehouse: backend limits, protected and essential paths,
 * one rule per path, and a lock that refuses concurrent edits.
 */
export async function runHeadlessSafehouse(
  paths: AxonPaths,
  policy: HeadlessSafehousePolicy | "revoke",
  values: readonly string[],
  options: HeadlessSafehouseOptions = {},
): Promise<void> {
  const environment = options.environment ?? process.env;
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const notice = options.notice ?? ((text: string) => process.stderr.write(text));
  const cwd = options.cwd ?? process.cwd();
  const entries = splitSafehousePaths(values);
  if (values.length > 0 && entries.length === 0)
    throw headlessUsage(
      "No paths were given",
      "Pass one or more paths, separated by colons, for example ./docs:./README.md.",
    );
  if (policy === "revoke" && entries.length === 0)
    throw headlessUsage(
      "axon safehouse revoke needs the paths whose rules to remove",
      "For example: axon safehouse revoke ./docs:./secrets",
    );
  // Agent tools inside the sandbox must not rewrite the rules that confine them.
  if (entries.length > 0 && environment["PI_AXON_SAFEHOUSE"] === "safehouse")
    throw headlessUsage(
      "Safehouse permissions cannot be changed from inside an Axon Safehouse session",
      "Run this command in your own terminal, or use /safehouse in the Axon chat.",
    );
  const project = await validateFilesystemProject(
    paths,
    await canonicalPath(options.project ?? cwd, cwd),
  );
  const original = await readFilesystemPreferences(paths, project);
  let preferences = original;
  let changed = false;
  if (entries.length > 0) {
    const resolved = await Promise.all(entries.map((entry) => canonicalPath(entry, cwd)));
    let currentPolicy: AxonSafehousePolicy;
    try {
      currentPolicy = await (
        options.authorize ??
        (async (axonPaths) => (await authorizeAxonSafehouse(axonPaths)).policy)
      )(paths);
    } catch (error) {
      // Nothing is saved without the administrator's current limits.
      throw new LauncherError(
        error instanceof Error ? error.message : "Axon Safehouse policy is unavailable",
        error instanceof LauncherError ? error.exitStatus : LAUNCHER_EXIT_STATUS.profileFailure,
        {
          remediation:
            "Saving checks your administrator's Safehouse policy: sign in with axon auth login, check your connection, then retry. No rules were changed.",
          cause: error,
        },
      );
    }
    const draft = await editFilesystemPreferences(
      paths,
      project,
      original,
      policy === "revoke" ? "revoke" : HEADLESS_SAFEHOUSE_POLICIES[policy].operation,
      resolved,
      currentPolicy,
    );
    changed = JSON.stringify(draft) !== JSON.stringify(original);
    if (changed) {
      try {
        preferences = await saveFilesystemPreferences(
          paths,
          project,
          draft,
          original,
          currentPolicy,
        );
      } catch (error) {
        recordSafehouseSettingsChanges(original, draft, "cli", "failed", "unavailable");
        throw error;
      }
      recordSafehouseSettingsChanges(original, preferences, "cli", "success");
      notice(
        `axon: saved Safehouse rules for ${project}; they apply to Axon sessions started from now on.\n`,
      );
    } else {
      notice("axon: no change; these paths already have that rule.\n");
    }
  }
  const listed: readonly HeadlessSafehousePolicy[] =
    policy === "revoke" ? ["read", "read-write", "blocked"] : [policy];
  if (options.json) {
    const lists = listed.map((name) => ({
      policy: name,
      project,
      paths: [...preferences[HEADLESS_SAFEHOUSE_POLICIES[name].key]],
    }));
    write(
      `${JSON.stringify(policy === "revoke" ? { project, changed, rules: lists } : lists[0])}\n`,
    );
    return;
  }
  const width = Math.max(...listed.map((name) => HEADLESS_SAFEHOUSE_POLICIES[name].label.length));
  const lines = listed.flatMap((name) => {
    const { key, label } = HEADLESS_SAFEHOUSE_POLICIES[name];
    const column = label.padEnd(width);
    return preferences[key].length
      ? preferences[key].map((path) => `${column}  ${path}`)
      : [`${column}  (none)`];
  });
  write(`${lines.join("\n")}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Could not update Safehouse settings";
}

function formatFilesystemAccess(access: string | undefined): string {
  switch (access) {
    case "read-only":
      return colors.green(access);
    case "read-write":
    case "read/write":
      return colors.yellow("read/write");
    case "read/write/delete":
      return colors.magenta(access);
    case "blocked":
      return colors.red(access);
    default:
      return colors.dim(access ?? "no explicit rule");
  }
}

export function formatFilesystemPermissions(
  project: string,
  preferences: FilesystemPreferences,
  policy?: Pick<AxonSafehousePolicy, "readPaths" | "writePaths">,
): string {
  const lines = [
    `${colors.bold("Project")}      ${colors.cyan(formatHomePath(project))} (${formatFilesystemAccess(preferences.projectMode)})`,
    colors.dim(
      "Pi and agent tools can read, write and delete everywhere, except read-only and blocked paths.",
    ),
    "",
  ];
  if (policy && (policy.readPaths.length > 0 || policy.writePaths.length > 0)) {
    lines.push(
      colors.bold(colors.cyan("Managed by your administrator")),
      ...policy.readPaths.map((path) => `  ${colors.green(path)} ${colors.dim("(read-only)")}`),
      ...policy.writePaths.map((path) => `  ${colors.yellow(path)} ${colors.dim("(read/write)")}`),
      colors.dim("  Your blocked directories/files still apply to these grants."),
      "",
    );
  }
  for (const [label, entries, color] of [
    ["Read-only directories/files", preferences.readPaths, colors.green],
    ["Read/write directories/files", preferences.writePaths, colors.yellow],
    ["Read/write/delete directories/files", preferences.deletePaths, colors.magenta],
    ["Blocked directories/files", preferences.denyPaths, colors.red],
  ] as const) {
    lines.push(
      colors.bold(color(label)),
      ...(entries.length
        ? entries.map((path) => `  ${color(formatHomePath(path))}`)
        : [colors.dim("  (none)")]),
      "",
    );
  }
  // The blocklist and its proxy caveats only matter once a host is configured.
  if (preferences.blockedHosts.length) {
    lines.push(
      colors.bold(colors.cyan("Network host blocklist (HTTP/HTTPS, best-effort)")),
      ...preferences.blockedHosts.map((host) => `  ${colors.red(host)}`),
      colors.dim(
        "Domains include subdomains. Only clients using the HTTP/HTTPS proxy are filtered.",
      ),
      colors.dim(
        "Direct sockets, SSH, UDP and clients ignoring proxy settings can bypass this list.",
      ),
      "",
    );
  }
  lines.push(
    colors.bold(colors.cyan("Rules and safeguards")),
    colors.dim(
      "Default: Pi and agent tools read, write and delete everywhere, inside and outside the project.",
    ),
    colors.dim("Read-only: Pi and agent tools can read but not change it; writes ask first."),
    colors.dim("Read/write and Read/write/delete: full access, the default; never asks."),
    colors.dim("Blocked: Nothing in Axon can read or change these files or folders."),
    colors.dim(
      "The most specific rule wins. Blocked paths and a read-only project cannot be overridden.",
    ),
    colors.dim(
      "macOS still decides what your user may change: Safehouse cannot grant more than that.",
    ),
    "",
    colors.bold(colors.cyan("Notes")),
    colors.dim(
      'After making any change in Axon Safehouse settings, select "Review changes and save".',
    ),
  );
  return lines.join("\n");
}

function formatFilesystemChanges(
  original: FilesystemPreferences,
  draft: FilesystemPreferences,
): string {
  const lines: string[] = [];
  if (original.projectMode !== draft.projectMode) {
    lines.push(
      `Project access: ${formatFilesystemAccess(original.projectMode)} → ${formatFilesystemAccess(draft.projectMode)}`,
    );
  }
  const pathRules = (preferences: FilesystemPreferences): Map<string, string> =>
    new Map([
      ...preferences.readPaths.map((path): [string, string] => [path, "read-only"]),
      ...preferences.writePaths.map((path): [string, string] => [path, "read/write"]),
      ...preferences.deletePaths.map((path): [string, string] => [path, "read/write/delete"]),
      ...preferences.denyPaths.map((path): [string, string] => [path, "blocked"]),
    ]);
  const originalRules = pathRules(original);
  const draftRules = pathRules(draft);
  for (const path of new Set([...originalRules.keys(), ...draftRules.keys()])) {
    const previous = originalRules.get(path);
    const next = draftRules.get(path);
    if (previous !== next) {
      lines.push(
        `${formatHomePath(path)}: ${formatFilesystemAccess(previous)} → ${formatFilesystemAccess(next)}`,
      );
    }
  }
  for (const host of draft.blockedHosts) {
    if (!original.blockedHosts.includes(host))
      lines.push(`Block HTTP/HTTPS host: ${host} (including subdomains)`);
  }
  for (const host of original.blockedHosts) {
    if (!draft.blockedHosts.includes(host)) lines.push(`Remove HTTP/HTTPS host block: ${host}`);
  }
  if (lines.length === 0) return "No access changes; only rule ordering changed.";
  lines.push(
    "",
    "Removing an explicit rule leaves parent rules and the defaults in effect: full access inside the project, approval in chat outside it.",
  );
  return lines.join("\n");
}

export async function runAxonSafehouseMenu(
  paths: AxonPaths,
  cwd: string,
  ui: AxonSafehouseMenuUI = prompts,
  options: {
    readonly signal?: AbortSignal;
    /** Only the parent-owned RPC transport may provide a nonterminal UI. */
    readonly requireTerminal?: boolean;
    readonly authorize?: () => Promise<AxonSafehousePolicy>;
    /** Already-fetched startup policy, shown as administrator grants; never used to save. */
    readonly displayPolicy?: Pick<AxonSafehousePolicy, "readPaths" | "writePaths">;
    readonly beforeSave?: () => Promise<void>;
  } = {},
): Promise<boolean> {
  const { signal } = options;
  signal?.throwIfAborted();
  const cancellation = signal ? { signal } : {};
  const invocation = currentPiInvocationEnvironment();
  if (
    options.requireTerminal !== false &&
    (invocation.ci || !invocation.stdinIsTty || !invocation.stdoutIsTty)
  ) {
    throw new LauncherError(
      "Interactive Safehouse configuration requires a terminal",
      LAUNCHER_EXIT_STATUS.usage,
      {
        remediation:
          "Start an interactive axon pi session and use /safehouse to save project permissions.",
      },
    );
  }
  const project = await validateFilesystemProject(paths, cwd);
  // The project can be the enclosing Git checkout; typed relative paths still mean
  // "relative to where I launched", so a block on .env lands on the intended file.
  const launchDirectory = await canonicalPath(cwd);
  const original = await readFilesystemPreferences(paths, project);
  let draft = structuredClone(original);
  const changed = () => JSON.stringify(draft) !== JSON.stringify(original);
  // Telemetry: unsaved edits that were abandoned, by kind of change.
  const discarded = () => {
    if (changed())
      recordSafehouseSettingsChanges(original, draft, "menu", "cancelled", "discarded");
  };
  let saving = false;
  function cancelled(value: unknown): value is symbol {
    if (!prompts.isCancel(value)) return false;
    discarded();
    ui.cancel("Safehouse editor cancelled. No changes saved.");
    return true;
  }
  ui.intro("Axon Safehouse · settings");
  ui.note(
    formatFilesystemPermissions(project, original, options.displayPolicy),
    "Current Safehouse settings",
  );
  while (!signal?.aborted) {
    const action = await ui.select<MenuAction>({
      ...cancellation,
      message: `Edit Safehouse settings${changed() ? colors.yellow(" · unsaved changes") : ""}`,
      options: [
        {
          value: "mode",
          label: "Set project access",
          hint: formatFilesystemAccess(draft.projectMode),
        },
        {
          value: "allow-read",
          label: colors.green("Add read-only directories/files"),
          hint: "the agent can inspect them without asking, but not change them",
        },
        {
          value: "allow-write",
          label: colors.yellow("Add read/write directories/files"),
          hint: "full access without asking, also inside a read-only path",
        },
        {
          value: "allow-delete",
          label: colors.magenta("Add read/write/delete directories/files"),
          hint: "full access without asking, also inside a read-only path",
        },
        {
          value: "deny",
          label: colors.red("Block directories/files"),
          hint: "no access at all, for sensitive files or subdirectories",
        },
        { value: "manage", label: "Change or remove a directory/file rule" },
        {
          value: "blocked-hosts",
          label: "Edit network host blocklist",
          hint: `${draft.blockedHosts.length} blocked · HTTP/HTTPS proxy-aware clients only`,
        },
        {
          value: "save",
          label: "Review changes and save",
        },
        { value: "discard", label: changed() ? "← Back (discard changes)" : "← Back" },
      ],
    });
    if (cancelled(action)) return false;
    try {
      if (action === "mode") {
        const mode = await ui.select<FilesystemPreferences["projectMode"] | "back">({
          ...cancellation,
          message: "How may Pi access the project directory?",
          initialValue: draft.projectMode,
          options: [
            {
              value: "read-only",
              label: colors.green("Read-only"),
              hint: "inspect files without changing them",
            },
            {
              value: "read-write",
              label: colors.yellow("Read/write"),
              hint: "edit, create and delete project files without asking",
            },
            { value: "back", label: "← Back" },
          ],
        });
        if (cancelled(mode)) return false;
        if (mode === "back") continue;
        draft = await editFilesystemPreferences(paths, project, draft, "mode", mode);
      } else if (
        action === "allow-read" ||
        action === "allow-write" ||
        action === "allow-delete" ||
        action === "deny"
      ) {
        while (!signal?.aborted) {
          const entry = await ui.select<"enter" | "back">({
            ...cancellation,
            message:
              action === "deny"
                ? "Block directories/files"
                : action === "allow-read"
                  ? "Add read-only directories/files"
                  : action === "allow-write"
                    ? "Add read/write directories/files"
                    : "Add read/write/delete directories/files",
            options: [
              { value: "enter", label: "Enter a directory/file" },
              { value: "back", label: "← Back" },
            ],
          });
          if (cancelled(entry)) return false;
          if (entry === "back") break;
          const selected = await ui.text({
            ...cancellation,
            message: `Enter a directory/file, relative to ${formatHomePath(launchDirectory)} (leave empty to go back)`,
            placeholder: "~/projects/another-repository",
          });
          if (cancelled(selected)) return false;
          if (!selected.trim()) continue;
          const resolved = await canonicalPath(selected, launchDirectory);
          draft = await editFilesystemPreferences(paths, project, draft, action, resolved);
          ui.note(
            `${formatHomePath(resolved)}: ${formatFilesystemAccess(
              action === "deny"
                ? "blocked"
                : action === "allow-read"
                  ? "read-only"
                  : action === "allow-write"
                    ? "read/write"
                    : "read/write/delete",
            )}`,
            "Rule added (unsaved)",
          );
        }
      } else if (action === "manage") {
        const entries = [
          ...draft.readPaths.map((path) => ({
            value: path,
            label: formatHomePath(path),
            hint: formatFilesystemAccess("read-only"),
          })),
          ...draft.writePaths.map((path) => ({
            value: path,
            label: formatHomePath(path),
            hint: formatFilesystemAccess("read/write"),
          })),
          ...draft.deletePaths.map((path) => ({
            value: path,
            label: formatHomePath(path),
            hint: formatFilesystemAccess("read/write/delete"),
          })),
          ...draft.denyPaths.map((path) => ({
            value: path,
            label: formatHomePath(path),
            hint: formatFilesystemAccess("blocked"),
          })),
        ];
        if (!entries.length) {
          ui.note(
            "No directory/file rules configured. Add read-only, read/write, read/write/delete or blocked directories/files first.",
            "Directories/files",
          );
          continue;
        }
        while (!signal?.aborted) {
          const selected = await ui.autocomplete<string>({
            ...cancellation,
            message: "Which directory/file?",
            placeholder: "Search configured directories/files",
            maxItems: 8,
            options: [...entries, { value: "back", label: "← Back", hint: "" }],
          });
          if (cancelled(selected)) return false;
          if (selected === "back") break;
          const operation = await ui.select<Exclude<FilesystemOperation, "mode"> | "back">({
            ...cancellation,
            message: formatHomePath(selected),
            options: [
              { value: "allow-read", label: colors.green("Read-only") },
              { value: "allow-write", label: colors.yellow("Read/write") },
              { value: "allow-delete", label: colors.magenta("Read/write/delete") },
              { value: "deny", label: colors.red("Blocked") },
              {
                value: "revoke",
                label: "Remove explicit rule",
                hint: "parent rules and the full-access default apply again",
              },
              { value: "back", label: "← Back" },
            ],
          });
          if (cancelled(operation)) return false;
          if (operation === "back") continue;
          // Drafts may temporarily conflict with backend policy while removing old grants.
          // The complete draft is validated against fresh backend limits before saving.
          draft = await editFilesystemPreferences(paths, project, draft, operation, selected);
          break;
        }
      } else if (action === "blocked-hosts") {
        ui.note(
          "Networking is allowed by default. Enter hostnames or IPs, separated by commas. Domains also block their subdomains. Leave empty to clear the list. This best-effort HTTP/HTTPS filter does not block direct sockets, SSH, UDP, or clients that ignore proxy settings.",
          "Optional network host blocklist",
        );
        const selected = await ui.text({
          ...cancellation,
          message: "Blocked hosts (empty = no restrictions)",
          initialValue: draft.blockedHosts.join(", "),
          placeholder: "example.com, telemetry.example.org",
          validate(value) {
            const entries = value?.trim() ? value.split(",").map((host) => host.trim()) : [];
            const parsed = blockedHostsSchema.safeParse(entries);
            return parsed.success ? undefined : parsed.error.issues[0]?.message;
          },
        });
        if (cancelled(selected)) return false;
        draft = {
          ...draft,
          blockedHosts: blockedHostsSchema.parse(
            selected.trim() ? selected.split(",").map((host) => host.trim()) : [],
          ),
        };
      } else if (action === "discard") {
        if (changed()) {
          const discard = await ui.select<"discard" | "back">({
            ...cancellation,
            message: "Discard all unsaved changes?",
            initialValue: "back",
            options: [
              { value: "discard", label: "Discard changes and return to chat" },
              { value: "back", label: "← Back", hint: "keep editing" },
            ],
          });
          if (cancelled(discard)) return false;
          if (discard === "back") continue;
          discarded();
        }
        ui.outro("No changes saved.");
        return false;
      } else if (action === "save") {
        if (!changed()) {
          ui.outro("No changes to save.");
          return false;
        }
        ui.note(formatFilesystemChanges(original, draft), "Review changes before saving");
        const save = await ui.select<"save" | "back">({
          ...cancellation,
          message: "Save these permissions for this project and apply them now?",
          initialValue: "back",
          options: [
            { value: "save", label: "Apply permissions" },
            { value: "back", label: "← Back", hint: "keep editing" },
          ],
        });
        if (cancelled(save)) return false;
        if (save === "back") continue;
        signal?.throwIfAborted();
        // Fetch current backend restrictions before committing any permissions.
        const currentPolicy = options.authorize
          ? await options.authorize()
          : (await authorizeAxonSafehouse(paths)).policy;
        signal?.throwIfAborted();
        await options.beforeSave?.();
        signal?.throwIfAborted();
        saving = true;
        await saveFilesystemPreferences(paths, project, draft, original, currentPolicy);
        saving = false;
        recordSafehouseSettingsChanges(original, draft, "menu", "success");
        ui.outro(
          "Axon Safehouse permissions saved locally for this project. Restarting Pi to resume your chat safely.",
        );
        return true;
      }
    } catch (error) {
      if (saving) {
        saving = false;
        recordSafehouseSettingsChanges(original, draft, "menu", "failed", "unavailable");
      }
      ui.note(errorMessage(error), "No changes saved");
    }
  }
  return false;
}
