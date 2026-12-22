import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CustomEditor,
  DynamicBorder,
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";

type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;

const ENTRY_TYPE = "axon-changelog";
const STATE_FILE = "axon-changelog.json";

/** Axon's release notes, newest first. Keep these independent of Pi's releases. */
export const AXON_RELEASES = [
  {
    version: "1.4.0-beta.7",
    markdown: `## 1.4.0-beta.7

### Changed
- Updated Pi to 1.11.0 and the managed LiteLLM provider to 5.1.0.
- Safehouse allows reading and writing everywhere by default, inside and outside the project and during startup; nothing is blocked. Use \`/safehouse\` to block paths or make them read-only. Approving a write below a read-only folder now takes effect right away.
- Long sessions redraw and resize faster, including transcripts with box drawing or non-ASCII text, and editing a long prompt no longer lags.
- \`@\` file completion inserts plain paths, without the \`@\`.
- Markdown links to existing files open from the terminal.
- Codemode scripts look up tools with \`api()\`, and the tools they can call, MCP servers included, are listed for the model up front. A slow MCP server holds up only the scripts that use it, not every script.

### Fixed
- Safehouse no longer stops Homebrew's Node.js from starting with "OpenSSL configuration error: Operation not permitted".
- Pi no longer hangs on exit, \`/reload\`, or turning off an MCP server whose process left its output open.
- After a model switch, the system prompt names the new model instead of the previous one.
- Exported and shared sessions count the same token and cost usage as \`/session\`.
- File tools open paths that start with \`@\` or contain Unicode spaces.
- \`/model\` no longer lists LiteLLM routing groups your key cannot call.`,
  },
  {
    version: "1.4.0-beta.6",
    markdown: `## 1.4.0-beta.6

### Changed
- Axon's file and shell tools automatically retry once after you approve all required filesystem access in chat. The tool returns the retry result, so a successful approval no longer leaves the original permission error as the final result.
- Approval prompts explain that the whole operation runs again and earlier changes may be repeated. Denied, cancelled, partial, protected, or unresolved requests do not trigger an automatic retry; a second access denial stops without another retry or prompt.

### Fixed
- Fixed Safehouse startup checks aborting with SIGABRT on macOS when the dynamic loader could not read the filesystem root directory. The compatibility grant covers only the root directory itself, not its descendants.
- Provisioning uses private scratch when its working directory is outside managed storage and explicit installer targets, avoiding startup failures without granting access to the user's project. Explicit installer working directories, including npm staging directories, are preserved.`,
  },
  {
    version: "1.4.0-beta.5",
    markdown: `## 1.4.0-beta.5

### Fixed
- Safehouse now catches more filesystem denials, including macOS \`/tmp\` writes, and asks for approval in chat when the requested path can be granted.
- Approving one request no longer drops other queued permission reviews. Approved grants apply without restarting the chat, and Axon does not automatically rerun shell commands or file writes.
- When access is denied or approval is unavailable, the path stays blocked and the chat continues with permitted work. Protected paths and explicit denials still cannot be overridden.`,
  },
  {
    version: "1.4.0-beta.4",
    markdown: `## 1.4.0-beta.4

### Fixed
- Switching between stable and beta no longer hides installed MCP servers. Server definitions, OAuth credentials, and Axon Hub install tracking are shared across channels; settings, packages, and runtimes remain channel-specific.
- Existing beta MCP state is merged into the shared configuration with private backups, preserving existing shared entries when names conflict.
- Stable and beta sessions share MCP OAuth refresh locks, preventing simultaneous refreshes from racing on the same credentials.`,
  },
  {
    version: "1.4.0-beta.3",
    markdown: `## 1.4.0-beta.3

### Changed
- Updated Agent Safehouse to 0.14.0.
- Local Chrome DevTools MCP launches on macOS default to an isolated, headless browser inside Safehouse. Chromium's inner sandbox is disabled because macOS rejects nested sandboxes; Safehouse filesystem restrictions remain enforced, but browser defense-in-depth is reduced. Set \`AXON_MCP_BROWSER_SANDBOX=strict\` in the server's environment to opt out, or connect to a separately managed browser over CDP.

### Fixed
- Stdio MCP servers receive persistent per-project, per-server home and cache directories, plus managed temporary storage, avoiding permission errors from tools that write to the host home. Explicit server environment overrides remain authoritative.
- Removed duplicate \`/mcp\` registration warnings during startup and workflow runs while preserving \`--no-mcp\` and Safehouse transport isolation.
- GitHub CLI commands can use saved macOS Keychain credentials through private, per-invocation configuration snapshots without granting sandboxed tools direct Keychain access. Explicit filesystem denials remain enforced.
- Python virtual environments, including uv-managed interpreters, resolve their linked runtimes inside Safehouse.
- Bursts of file and shell tool calls queue behind the eight-worker limit instead of failing with concurrent-operation errors.
- Failed Git metadata reads no longer block model requests; tracing continues without stale Git fields and retries metadata collection on the next refresh.
- Model recommendations no longer fail when a model catalog reports an unknown or invalid context window.
- Running the stable installer over a beta installation preserves the installed binary and prints explicit channel-switch commands instead of prompting through a piped shell.`,
  },
  {
    version: "1.4.0-beta.2",
    markdown: `## 1.4.0-beta.2

### Fixed
- Axon saves refreshed login credentials even if verification fails, so the next attempt can use the new credential.`,
  },
  {
    version: "1.4.0-beta.1",
    markdown: `## 1.4.0-beta.1

### Changed
- This beta includes everything in Axon 1.3.1; see its notes below.
- Leave beta with \`axon update --channel stable\`. Stable keeps its own settings; chats are shared.`,
  },
  {
    version: "1.3.1",
    markdown: `## 1.3.1

### Fixed
- Configuration and Axon Hub failures no longer discard refreshed login credentials.
- Authentication errors preserve refreshed credentials even when the auth service rejects a session or returns an invalid response, reducing unexpected sign-outs.

### Changed
- \`axon setup t3code\` turns off T3 Code telemetry for Axon sessions (\`T3CODE_TELEMETRY_ENABLED=false\`, \`DO_NOT_TRACK=1\`) and explains how to turn it off in the T3 Code app. \`axon setup paseo\` sets \`DO_NOT_TRACK=1\` for Axon sessions. Rerun setup to apply.`,
  },
  {
    version: "1.3.0",
    markdown: `## 1.3.0

### New Features
- Open sessions show when an Axon update is ready, with a footer hint to restart.
- Try beta with \`axon update --channel beta\`; return with \`axon update --channel stable\`.

### Changed
- Updated Pi to 1.8.0 and the managed LiteLLM provider to 4.10.0.
- Your organization can set the reasoning level for compaction summaries with \`COMPACTION.THINKING_LEVEL\`, or locally with \`PI_COMPACTION_THINKING_LEVEL\`. Without it, summaries use the session's thinking level.
- When a link or service can't be read because no tool covers it (for example Confluence or Jira), Axon names the missing integration and suggests installing its MCP server from Axon Hub.

### Fixed
- The resume command shown when you quit, and the one reported to terminals that reopen programs, now names a session file opened from outside the session directory by its path, so it reopens the right session.`,
  },
  {
    version: "1.2.0",
    markdown: `## 1.2.0

### New Features
- New sessions are named automatically from your first prompt, in the background. A name set with \`/name\` is never replaced, and resumed sessions without a name get one from their first message. Paseo, T3 Code, and Ghostex name sessions themselves, so Axon skips naming there; \`--session-naming on|off|auto\` or \`AXON_SESSION_NAMING\` overrides this.
- Terminals that resume programs after a restart (OSC 7577) bring sessions back with \`axon pi --session <id>\`.

### Changed
- Updated Pi to 1.7.0.
- T3 Code MCP tools are called through codemode instead of each being declared to the model.
- The resume hint shown when you quit Pi is now the matching \`axon pi\` command.
- Non-interactive sessions check for updates in the background every hour instead of once a day.`,
  },
  {
    version: "1.2.0-beta.1",
    markdown: `## 1.2.0-beta.1

### New Features
- Save and reuse personal subagents and multi-step workflows with \`/custom-agent\` and \`/custom-workflow\`. Run them from scripts with \`axon pi run agent <name>\` or \`axon pi run workflow <name>\`.
- Axon can name sessions from the first prompt without replacing names you've set. Terminals that support OSC 7577 can resume an Axon session after a restart.
- Axon and Pi write per-process diagnostic logs. Run \`axon paths\` to find the logs directory. Logs from stopped processes are cleaned up after seven days of inactivity.

### Changed
- Updated Pi to 1.7.0.
- T3 Code MCP tools are exposed through codemode instead of being declared individually to the model.
- Non-interactive sessions check for updates in the background once an hour instead of once a day.
- LiteLLM request logs and Grafana now show which app launched the session.

### Fixed
- If Safehouse cannot inspect a protected path at startup, interactive launches show the affected path and offer one retry.`,
  },
  {
    version: "1.1.0",
    markdown: `## 1.1.0

### New Features
- Open the local Axon Hub with \`axon hub\` or \`/axon-hub\` in Pi to manage MCP servers and see which user-level skills Pi loads.
- Discover and install organization-published MCP servers with guided setup.
- Add Axon as a T3 Code provider with \`axon setup t3code\`.
- Apps that run a Pi binary directly can use the \`axon-pi\` wrapper; \`axon paths\` shows where it is.

### Changed
- Set \`AXON_IGNORE_OFFLINE=1\` to run \`--offline\` or \`PI_OFFLINE\` Pi launches online, for apps that request offline launches on their own.
- Updated Pi to 1.6.1 and the managed LiteLLM provider to 4.9.0.
- LiteLLM MCP, Skill Hub, and budget footer are configured by your organization; \`LITELLM_ENABLE_MCP\`, \`LITELLM_ENABLE_SKILLS\`, and \`LITELLM_ENABLE_BUDGET\` override them for automation.
- New sessions start on your organization's recommended model and thinking level until you pick a default with \`/model\`. Export \`PI_AXON_TUI_MODEL_PROVIDER\` with \`PI_AXON_TUI_MODEL\`, or \`PI_AXON_TUI_THINKING_LEVEL\`, to choose your own.
- Organization MCP servers are now opt-in through the Hub instead of being added as disabled defaults at launch.
- Each prompt's LLM calls, compaction, and web searches are grouped into one Langfuse trace, with web searches and subagents nested under the LLM call that started them.

### Fixed
- Configured compaction summaries now appear in the corresponding Langfuse session.`,
  },
  {
    version: "1.1.0-beta.5",
    markdown: `## 1.1.0-beta.5

### Changed
- Launcher-managed Pi and required package installation, plus explicit CLI package commands, run with normal user permissions outside Safehouse. Installer environments retain toolchain, registry, proxy, and certificate settings while excluding provider credentials and relay tokens. Agent file tools and shell commands retain their existing Safehouse restrictions.

### Fixed
- Prevent Safehouse from blocking launcher-managed dependency and extension installation with startup permission errors on fresh systems.
- Prepare both fd and ripgrep before online interactive, RPC, print, and CI sessions, and share their managed search-tool path with sandboxed file-tool workers to avoid downloads inside the sandbox.`,
  },
  {
    version: "1.1.0-beta.4",
    markdown: `## 1.1.0-beta.4

### Fixed
- Fresh sessions no longer show a false paused backup status or a capture-failed warning before Pi writes the conversation to disk. Empty sessions are safely skipped until there is content to back up.`,
  },
  {
    version: "1.1.0-beta.3",
    markdown: `## 1.1.0-beta.3

### Changed
- Pi settings, installed extensions, and the saved /yolo preference are shared across projects within each release channel. Safehouse filesystem permissions remain project-scoped.
- The header explicitly shows when Safehouse is off (not sandboxed), including in narrow terminals.
- Safehouse access reviews clearly report which paths were allowed and which remain blocked.

### Fixed
- Prepare the fd file-search helper inside Safehouse before online interactive startup instead of downloading it after the UI appears. Existing fd or fdfind installations are reused, and helper downloads write only to the release channel's managed bin directory.`,
  },
  {
    version: "1.1.0-beta.2",
    markdown: `## 1.1.0-beta.2

### Fixed
- Pi and npm extension installs now retain the fallback registry when reusing a Safehouse sandbox profile, fixing EALLOWREMOTE with npm 12 (Node.js 26) after a registry connection failure.`,
  },
  {
    version: "1.1.0-beta.1",
    markdown: `## 1.1.0-beta.1

### Fixed
- Git package installs (such as pi-review) no longer fail with "error setting certificate verify locations" when ~/.gitconfig points http.sslCAInfo at a CA file outside the sandbox.
- The npm registry fallback works again with npm 12 (Node.js 26) instead of failing with EALLOWREMOTE.`,
  },
  {
    version: "1.1.0-beta.0",
    markdown: `## 1.1.0-beta.0

### Changed
- Added agents safehouse support.`,
  },
  {
    version: "1.0.4",
    markdown: `## 1.0.4

### Changed
- Updated Pi to 1.5.2 and LiteLLM provider to 4.7.3.
- Non-interactive sessions check for updates in the background, ready for the next launch.
- Tag workflow telemetry with AXON_WORKFLOW and filter usage in Grafana.
- LiteLLM request logs and Langfuse traces show the workflow, repo, branch, and Axon version of each request.

### Fixed
- Safer recovery from abandoned locks and clearer startup errors.`,
  },
  {
    version: "1.0.3",
    markdown: `## 1.0.3

### Changed
- Updated Pi to 1.5.0 and LiteLLM provider to 4.7.2.
- /yolo now saves your preference across local sessions, subject to backend policy.
- Refined telemetry dashboards and model recommendations.

### Fixed
- More reliable telemetry session refresh and rejected-session handling.
- Prevented child processes from sending unauthenticated telemetry.
- Switched npm registry fallback to Yarn.`,
  },
  {
    version: "1.0.2",
    markdown: `## 1.0.2

### Changed
- Axon-specific /changelog and What's New, tracked independently of Pi.

### Fixed
- Registry fallback for Pi and npm extension installs, preserving pinned versions and integrity checks.
- Clearer API errors and relay diagnostics, including Cloudflare request IDs and retry details, without unnecessary sign-in recovery.`,
  },
  {
    version: "1.0.1",
    markdown: `## 1.0.1

### New Features
- Axon-branded workspace, themes, and startup tips.
- Organization-managed AI Gateway, tools, and terminal permissions.
- Session backups and recovery.`,
  },
  {
    version: "1.0.0",
    markdown: `## 1.0.0

### New Features
- Initial release of Axon.`,
  },
] as const;

const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

function isVersion(value: unknown): value is string {
  return (
    typeof value === "string" && value.length <= 160 && VERSION_PATTERN.exec(value)?.[0] === value
  );
}

/** Node-compatible SemVer ordering: Pi extensions cannot depend on Bun.semver. */
export function compareVersions(left: string, right: string): number {
  const a = VERSION_PATTERN.exec(left);
  const b = VERSION_PATTERN.exec(right);
  if (!a || !b) throw new Error("Invalid Axon changelog version");
  const numeric = (x: string, y: string) => x.length - y.length || x.localeCompare(y);
  for (let index = 1; index <= 3; index++) {
    const result = numeric(a[index] ?? "0", b[index] ?? "0");
    if (result) return result;
  }
  if (a[4] === undefined || b[4] === undefined) {
    return a[4] === b[4] ? 0 : a[4] === undefined ? 1 : -1;
  }
  const ap = a[4].split(".");
  const bp = b[4].split(".");
  for (let index = 0; index < Math.max(ap.length, bp.length); index++) {
    const x = ap[index];
    const y = bp[index];
    if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? -1 : 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return numeric(x, y);
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function newReleaseNotes(lastSeen: string, current: string): string {
  return AXON_RELEASES.filter(
    ({ version }) =>
      compareVersions(version, lastSeen) > 0 && compareVersions(version, current) <= 0,
  )
    .sort((left, right) => compareVersions(right.version, left.version))
    .map(({ markdown }) => markdown)
    .join("\n\n");
}

async function readLastSeen(path: string): Promise<string | undefined> {
  try {
    const status = await lstat(path);
    if (!status.isFile() || status.isSymbolicLink()) throw new Error("Unsafe changelog state");
    const state: unknown = JSON.parse(await readFile(path, "utf8"));
    if (
      state === null ||
      typeof state !== "object" ||
      !("schemaVersion" in state) ||
      state.schemaVersion !== 1 ||
      !("lastSeenAxonVersion" in state) ||
      !isVersion(state.lastSeenAxonVersion)
    ) {
      throw new Error("Invalid changelog state");
    }
    return state.lastSeenAxonVersion;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function saveLastSeen(directory: string, version: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, STATE_FILE);
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(
      temporary,
      `${JSON.stringify({ schemaVersion: 1, lastSeenAxonVersion: version }, null, 2)}\n`,
      { mode: 0o600, flag: "wx" },
    );
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export default function axonChangelog(pi: ExtensionAPI): void {
  const showChangelog = () => {
    pi.appendEntry(ENTRY_TYPE, {
      markdown: AXON_RELEASES.map(({ markdown }) => markdown).join("\n\n"),
    });
  };

  // Custom entries render in the transcript but never enter the model's context.
  pi.registerEntryRenderer(ENTRY_TYPE, (entry, _options, theme) => {
    const data = entry.data as { markdown?: unknown } | undefined;
    const markdown =
      typeof data?.markdown === "string" ? data.markdown : "No Axon release notes yet.";
    const container = new Container();
    container.addChild(new DynamicBorder());
    container.addChild(new Text(theme.bold(theme.fg("accent", "What's New in Axon")), 1, 0));
    container.addChild(new Spacer(1));
    container.addChild(new Markdown(markdown, 1, 0, getMarkdownTheme()));
    container.addChild(new DynamicBorder());
    return container;
  });

  // Also offer an ordinary extension command for clients without a terminal editor.
  pi.registerCommand("axon-changelog", {
    description: "Show Axon's release notes",
    handler: async () => showChangelog(),
  });

  let restoreEditor: (() => void) | undefined;
  pi.on("session_start", async (_event, ctx) => {
    restoreEditor?.();
    restoreEditor = undefined;
    if (ctx.mode !== "tui") return;

    // Pi handles /changelog before extension commands and input events. Wrap the
    // public editor callback instead of patching Pi or intercepting raw keys.
    // This receives expanded pastes and honors submit-key remapping/autocomplete.
    const previous = ctx.ui.getEditorComponent();
    const factory: EditorFactory = (tui, theme, keybindings) => {
      const editor =
        previous?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings);
      let submit = editor.onSubmit;
      const onSubmit = (text: string) => {
        if (text.trim() !== "/changelog") return submit?.(text);
        editor.addToHistory?.("/changelog");
        editor.setText("");
        showChangelog();
      };
      // Pi assigns onSubmit after calling the factory, and again when rebinding.
      Object.defineProperty(editor, "onSubmit", {
        configurable: true,
        get: () => onSubmit,
        set: (callback: typeof submit) => {
          submit = callback;
        },
      });
      return editor;
    };
    ctx.ui.setEditorComponent(factory);
    restoreEditor = () => {
      if (ctx.ui.getEditorComponent() === factory) ctx.ui.setEditorComponent(previous);
    };

    const current = process.env["PI_AXON_CLI_VERSION"];
    if (!isVersion(current)) return;
    // Defer an upgrade notice until a new conversation; /resume must not mark it seen.
    if (
      ctx.sessionManager
        .getBranch()
        .some((entry) => entry.type === "message" || entry.type === "custom_message")
    ) {
      return;
    }
    try {
      const directory = getAgentDir();
      const lastSeen = await readLastSeen(join(directory, STATE_FILE));
      // Do not regress the marker when temporarily launching an older Axon build.
      if (lastSeen !== undefined && compareVersions(current, lastSeen) <= 0) return;
      // As in Pi, a first launch establishes a baseline without an upgrade notice.
      if (lastSeen !== undefined) {
        const markdown = newReleaseNotes(lastSeen, current);
        if (markdown) pi.appendEntry(ENTRY_TYPE, { markdown });
      }
      await saveLastSeen(directory, current);
    } catch {
      // Release notes are optional. Never print outside the TUI or block normal use.
      ctx.ui.notify(
        "Could not update Axon's changelog state. Use /changelog for release notes.",
        "warning",
      );
    }
  });

  pi.on("session_shutdown", () => {
    restoreEditor?.();
    restoreEditor = undefined;
  });
}
