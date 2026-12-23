import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  type AppKeybinding,
  type ExtensionAPI,
  keyText,
  type Theme,
  VERSION,
} from "@earendil-works/pi-coding-agent";
import {
  formatProgramResume,
  formatProgramResumeClear,
  getCapabilities,
  hyperlink,
  type ProgramResumeCommand,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

const ENTRY_TYPE = "axon-status";
// Keep this bus contract in sync with session-backup/index.ts; this extension ships standalone.
const BACKUP_HEADER_CHANNEL = "axon:backup-status";
const BACKUP_LABELS = {
  checking: "checking…",
  syncing: "syncing…",
  saved: "saved",
  pending: "pending",
  paused: "paused",
  off: "off",
  ready: "on",
} as const;
type BackupHeaderState = keyof typeof BACKUP_LABELS;
// Keep this bus contract in sync with terminal-permissions.ts; this extension ships standalone.
const TERMINAL_HEADER_CHANNEL = "axon:terminal-status";
const TERMINAL_LABELS = {
  standard: "standard",
  yolo: "YOLO",
  blocked: "blocked (invalid config)",
} as const;
type TerminalHeaderState = keyof typeof TERMINAL_LABELS;
// Keep this bus contract in sync with axon-litellm-onboarding.ts; this extension ships standalone.
const DASHBOARD_HEADER_CHANNEL = "axon:litellm-dashboard";
/** LiteLLM writes spend in batches, so a refresh waits this long after a turn. */
const USAGE_REFRESH_MS = 60_000;

/** Today's spend; LiteLLM's days, and so `date`, are UTC. */
interface DailySpend {
  readonly date: string;
  readonly spend: number;
}
type ThemeColor = Parameters<Theme["fg"]>[0];

/** Below this width the header drops the card and logo for plain stacked lines. */
const CARD_MIN_WIDTH = 56;
/** Keep the card readable on very wide terminals instead of stretching edge to edge. */
const CARD_MAX_WIDTH = 84;
const LOGO_WIDTH = 5;
const TAGLINE = "TATA 1mg · Your coding workspace";

interface Shortcut {
  readonly key: string;
  readonly description: string;
}

/** Only plain web URLs may enter an OSC 8 sequence; anything else hides the link. */
function safeDashboardUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4096 || /[^!-~]/u.test(value)) return undefined;
  return /^https?:\/\//i.test(value) && URL.canParse(value) ? value : undefined;
}

function formatSpend({ spend }: DailySpend): string {
  if (spend > 0 && spend < 0.01) return "<$0.01 today";
  const digits = spend < 1000 ? 2 : 0;
  return `$${spend.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })} today`;
}

/** Show the working directory home-relative and strip anything that could steer the terminal. */
function displayDirectory(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  const home = homedir();
  const relative =
    home && (cwd === home || cwd.startsWith(`${home}/`)) ? `~${cwd.slice(home.length)}` : cwd;
  return relative.replace(/\p{Cc}/gu, "?");
}

/** Keep the most specific end of a path, dropping leading directories first. */
function truncatePathStart(path: string, width: number): string {
  if (visibleWidth(path) <= width) return path;
  const parts = path.split("/");
  for (let index = 1; index < parts.length; index++) {
    const tail = `…/${parts.slice(index).join("/")}`;
    if (visibleWidth(tail) <= width) return tail;
  }
  return truncateToWidth(parts.at(-1) ?? path, width);
}

/** Compact, responsive branding; all colors and shortcuts follow Pi's active settings. */
function createAxonHeader(
  theme: Theme,
  backupState: () => BackupHeaderState | undefined,
  terminalState: () => TerminalHeaderState | undefined,
  dashboardUrl: () => string | undefined,
  dailySpend: () => DailySpend | undefined,
  cwd?: string,
) {
  const rawVersion = process.env["PI_AXON_CLI_VERSION"];
  const version =
    rawVersion && /^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,79}$/.test(rawVersion) ? ` v${rawVersion}` : "";
  const directory = displayDirectory(cwd);
  // The launcher selects from src/product/tips.ts; keep this extension standalone.
  const tip = process.env["PI_AXON_STARTUP_TIP"]
    ?.replace(/\p{Cc}/gu, (character) => (character === "\n" ? "\n" : "?"))
    .trim();
  let expanded = false;

  const shortcut = (action: AppKeybinding, description: string): Shortcut | undefined => {
    const key = keyText(action);
    return key ? { key, description } : undefined;
  };
  const present = (items: (Shortcut | undefined)[]): Shortcut[] =>
    items.filter((item): item is Shortcut => item !== undefined);
  const separator = theme.fg("dim", " · ");
  const formatShortcut = ({ key, description }: Shortcut): string =>
    theme.fg("muted", key) + theme.fg("dim", ` ${description}`);

  const backupBadge = (): string | undefined => {
    const state = backupState();
    if (state === undefined) return undefined;
    const color: ThemeColor =
      state === "saved" || state === "ready"
        ? "success"
        : state === "paused" || state === "pending"
          ? "warning"
          : state === "checking" || state === "syncing"
            ? "accent"
            : "dim";
    return (
      theme.fg(color, state === "off" ? "○" : "●") +
      theme.fg("dim", " Backup: ") +
      theme.fg(color, BACKUP_LABELS[state])
    );
  };

  const terminalBadge = (): string | undefined => {
    const state = terminalState();
    if (state === undefined) return undefined;
    const color: ThemeColor =
      state === "blocked" ? "error" : state === "yolo" ? "warning" : "success";
    return (
      theme.fg(color, "●") +
      theme.fg("dim", " Terminal: ") +
      theme.fg(color, TERMINAL_LABELS[state])
    );
  };

  /** Quiet link where the terminal supports it; otherwise the command that opens it. */
  const dashboardLink = (): string | undefined => {
    const url = dashboardUrl();
    if (url === undefined) return undefined;
    return getCapabilities().hyperlinks
      ? hyperlink(theme.fg("dim", "LiteLLM ↗"), url)
      : theme.fg("dim", "/axon-litellm");
  };

  /** Today's spend beside the dashboard link; narrow headers keep only the link. */
  const dashboardBadge = (available: number): string | undefined => {
    const link = dashboardLink();
    const usage = dailySpend();
    // Yesterday's total must not be shown as today's in a session left open overnight.
    const spend =
      usage?.date === new Date().toISOString().slice(0, 10)
        ? theme.fg("dim", formatSpend(usage))
        : undefined;
    if (spend === undefined) return link;
    if (link === undefined) return spend;
    const both = spend + separator + link;
    return visibleWidth(both) <= available ? both : link;
  };

  /** Right-align the badge; the wordmark always wins when both cannot fit. */
  const withBadge = (
    left: string,
    width: number,
    minimumLeftWidth: number,
    badge: string | undefined,
  ): string => {
    if (badge === undefined) return truncateToWidth(left, width);
    const available = width - visibleWidth(badge) - 2;
    if (available < minimumLeftWidth) return truncateToWidth(left, width);
    const fitted = truncateToWidth(left, available, available === minimumLeftWidth ? "" : "…");
    return fitted + " ".repeat(width - visibleWidth(fitted) - visibleWidth(badge)) + badge;
  };

  /** Share the title row when possible; stack terminal status on smaller screens. */
  const heading = (width: number): { title: string; overflow: string[] } => {
    const title =
      theme.bold(theme.fg("accent", "Axon")) + theme.fg("dim", ` by DeputyDev${version}`);
    const backup = backupBadge();
    const terminal = terminalBadge();
    const badges = [backup, terminal].filter((badge): badge is string => badge !== undefined);
    const combined = badges.join(separator);
    if (width - visibleWidth(combined) - 2 >= 4) {
      return { title: withBadge(title, width, 4, combined || undefined), overflow: [] };
    }
    const overflow =
      terminal === undefined
        ? []
        : wrapTextWithAnsi(terminal, width).map(
            (line) => " ".repeat(Math.max(0, width - visibleWidth(line))) + line,
          );
    return { title: withBadge(title, width, 4, backup), overflow };
  };

  /** Join shortcuts with separators, wrapping between items rather than inside them. */
  const wrapShortcuts = (items: Shortcut[], width: number): string[] => {
    const lines: string[] = [];
    let current = "";
    for (const item of items.map(formatShortcut)) {
      if (current && visibleWidth(current + separator + item) <= width) {
        current += separator + item;
      } else {
        if (current) lines.push(current);
        const wrapped = wrapTextWithAnsi(item, width);
        lines.push(...wrapped.slice(0, -1));
        current = wrapped.at(-1) ?? "";
      }
    }
    if (current) lines.push(current);
    return lines;
  };

  /** Two aligned columns for the expanded reference, falling back to wrapping when narrow. */
  const shortcutTable = (items: Shortcut[], width: number): string[] => {
    const keyWidth = Math.max(...items.map(({ key }) => visibleWidth(key)));
    const descriptionWidth = width - keyWidth - 2;
    if (descriptionWidth < 12) {
      return items.flatMap((item) => wrapTextWithAnsi(formatShortcut(item), width));
    }
    return items.flatMap(({ key, description }) =>
      wrapTextWithAnsi(description, descriptionWidth).map(
        (line, index) =>
          (index === 0
            ? theme.fg("muted", key) + " ".repeat(keyWidth - visibleWidth(key) + 2)
            : " ".repeat(keyWidth + 2)) + theme.fg("dim", line),
      ),
    );
  };

  const logo = (): string[] => {
    const wire = (text: string) => theme.fg("borderAccent", text);
    const node = (text: string) => theme.fg("accent", text);
    return [
      `${theme.bold(node("◉"))}${wire("─╮")}  `,
      `  ${wire("├─")}${node("●")}`,
      `  ${wire("╰─")}${node("●")}`,
    ];
  };

  const card = (width: number): string[] => {
    const border = (text: string) => theme.fg("borderMuted", text);
    const inner = width - 6;
    const textWidth = inner - LOGO_WIDTH - 2;
    const { title, overflow } = heading(textWidth);
    const rows = [
      title,
      withBadge(
        theme.fg("muted", TAGLINE),
        textWidth,
        visibleWidth(TAGLINE),
        dashboardBadge(textWidth - visibleWidth(TAGLINE) - 2),
      ),
      directory === undefined ? "" : theme.fg("dim", truncatePathStart(directory, textWidth)),
      ...overflow,
    ];
    const mark = logo();
    const body = rows.map((row, index) => {
      const content = `${mark[index] ?? " ".repeat(LOGO_WIDTH)}  ${row}`;
      return `${border("│")}  ${content}${" ".repeat(Math.max(0, inner - visibleWidth(content)))}  ${border("│")}`;
    });
    const attribution = ` Powered by Pi v${VERSION} `;
    const bottomRule = width - 2 - visibleWidth(attribution) - 2;
    const bottom =
      bottomRule >= 2
        ? border(`╰${"─".repeat(bottomRule)}`) + theme.fg("dim", attribution) + border("──╯")
        : border(`╰${"─".repeat(width - 2)}╯`);
    return [border(`╭${"─".repeat(width - 2)}╮`), ...body, bottom];
  };

  const compact = (width: number): string[] => {
    const { title, overflow } = heading(width);
    return [
      title,
      ...overflow,
      withBadge(theme.fg("muted", "TATA 1mg"), width, 8, dashboardBadge(width - 10)),
      theme.fg("dim", truncateToWidth(`Powered by Pi v${VERSION}`, width)),
    ];
  };

  return {
    setExpanded(value: boolean) {
      expanded = value;
    },
    invalidate() {},
    render(width: number): string[] {
      if (width <= 0) return [];
      const padding = width > 2 ? 1 : 0;
      const contentWidth = width - padding * 2;
      // Hints wrap to the card so the whole header shares one left and right edge.
      const brandWidth = Math.min(contentWidth, CARD_MAX_WIDTH);
      const brand = contentWidth >= CARD_MIN_WIDTH ? card(brandWidth) : compact(contentWidth);
      const more = shortcut("app.tools.expand", expanded ? "less" : "more");
      const essentials = present([
        shortcut("app.interrupt", "interrupt"),
        shortcut("app.model.select", "models"),
      ]);
      const prefixes: Shortcut[] = [
        { key: "/", description: "commands" },
        { key: "!", description: "shell" },
      ];
      const help = expanded
        ? [
            ...shortcutTable(
              present([
                ...essentials,
                shortcut("app.clear", "clear / twice to exit"),
                shortcut("app.exit", "exit (empty editor)"),
                shortcut("app.thinking.cycle", "thinking level"),
                shortcut("app.thinking.toggle", "show/hide thinking"),
                shortcut("app.editor.external", "external editor"),
                shortcut("app.message.followUp", "queue follow-up"),
                shortcut("app.clipboard.pasteImage", "attach files/images"),
                ...prefixes,
              ]),
              brandWidth,
            ),
            "",
            ...wrapShortcuts(
              present([more, { key: "/hotkeys", description: "all shortcuts" }]),
              brandWidth,
            ),
          ]
        : wrapShortcuts(
            present([
              ...essentials,
              ...prefixes,
              more,
              { key: "/hotkeys", description: "all shortcuts" },
            ]),
            brandWidth,
          );
      const tipPadding = brandWidth > 2 ? 2 : 0;
      const tips = tip
        ? [
            "",
            theme.fg("accent", "[Tips]"),
            ...wrapTextWithAnsi(tip, brandWidth - tipPadding).map(
              (line) => " ".repeat(tipPadding) + theme.fg("muted", line),
            ),
          ]
        : [];
      return [...brand, "", ...help, ...tips].map((line) =>
        line ? " ".repeat(padding) + truncateToWidth(line, contentWidth) : "",
      );
    },
  };
}
/**
 * Mirrors Pi's own resume-command quoting. A value with control characters is written as ANSI-C
 * `$'…'` with escapes instead, so the command still names the real path and no raw control
 * character reaches the terminal.
 */
function shellArgument(value: string): string {
  if (/\p{Cc}/u.test(value)) {
    const escaped = value.replace(/[\\']|\p{Cc}/gu, (char) =>
      char === "\\" || char === "'"
        ? `\\${char}`
        : `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`,
    );
    return `$'${escaped}'`;
  }
  return value.length > 0 && !/[^a-zA-Z0-9_\-./~:@]/.test(value)
    ? value
    : `'${value.replace(/'/g, `'\\''`)}'`;
}

interface ResumeSession {
  getSessionId(): string;
  getSessionDir(): string;
  getSessionFile(): string | undefined;
}

/**
 * The `axon pi` arguments that reopen `sessionFile`, mirroring Pi 1.8's getResumeArgs.
 *
 * Axon exports its session directory to Pi, so only a non-default one needs repeating. An ID only
 * finds files in the session directory; a file opened from elsewhere (`--session <path>`) is
 * resumed by its path.
 */
function resumeSessionArguments(session: ResumeSession, sessionFile: string): string[] {
  const args: string[] = [];
  const launcherSessionDir = process.env["PI_CODING_AGENT_SESSION_DIR"];
  const sessionDir = resolve(session.getSessionDir());
  if (!launcherSessionDir || resolve(launcherSessionDir) !== sessionDir) {
    args.push("--session-dir", sessionDir);
  }
  const inSessionDir = resolve(dirname(sessionFile)) === sessionDir;
  args.push("--session", inSessionDir ? session.getSessionId() : resolve(sessionFile));
  return args;
}

/**
 * Replace Pi's `pi --session <id>` quit hint with the command that resumes through Axon.
 *
 * Pi stops the TUI, awaits `session_shutdown` handlers, then prints its hint only while
 * `process.stdout.isTTY` is true (interactive-mode.js formatResumeCommand, Pi 1.6–1.8). Hiding
 * isTTY here suppresses that line; the exit listener prints the Axon one after Pi has
 * restored the terminal, which also holds for signal shutdowns that dispose before stopping.
 * Revisit if Pi gains a supported override for the resume command.
 */
function replaceResumeHint(session: ResumeSession): void {
  if (!process.stdout.isTTY) return;
  const sessionFile = session.getSessionFile();
  if (!sessionFile) return;
  const command = [
    "axon",
    "pi",
    ...resumeSessionArguments(session, sessionFile).map(shellArgument),
  ].join(" ");
  Object.defineProperty(process.stdout, "isTTY", {
    value: false,
    configurable: true,
    writable: true,
  });
  process.once("exit", () => {
    // Pi writes sessions lazily; like Pi, say nothing for a session that never reached disk.
    if (!existsSync(sessionFile)) return;
    try {
      process.stdout.write(`\u001b[2mTo resume this session:\u001b[22m\n${command}\n`);
    } catch {
      // The terminal may already be gone after SIGHUP.
    }
  });
}

// Keep in sync with apps/cli/src/harnesses/pi/program-resume-environment.ts.
const RESUME_TOKEN_VARIABLE = "PI_AXON_RESUME_TOKEN";
const RESUME_PROGRAM_VARIABLE = "PI_AXON_RESUME_PROGRAM";
const RESUME_PID_VARIABLE = "PI_AXON_RESUME_PID";
const PROGRAM_RESUME_STATE = Symbol.for("axon.programResume");

interface ProgramResumeSession extends ResumeSession {
  getCwd(): string;
}

interface ProgramResumeState {
  readonly token: string;
  /** Absolute path of the Axon binary that started this Pi. */
  readonly program: string;
  /** The Axon launcher's pid: the program the command brings back. */
  readonly pid: number;
  /** The command the terminal holds, as JSON; undefined when it holds none. */
  reported: string | undefined;
  session: ProgramResumeSession | undefined;
  quit: boolean;
  signalled: boolean;
}

function programResumeCommand(
  state: ProgramResumeState,
  session: ProgramResumeSession,
): ProgramResumeCommand | undefined {
  const sessionFile = session.getSessionFile();
  if (!sessionFile || !existsSync(sessionFile)) return undefined;
  const argv = [state.program, "pi", ...resumeSessionArguments(session, sessionFile)];
  return { argv, cwd: resolve(session.getCwd()) };
}

function sendProgramResume(
  state: ProgramResumeState,
  command: ProgramResumeCommand | undefined,
): void {
  const sender = { token: state.token, pid: state.pid, time: Math.floor(Date.now() / 1000) };
  // A command the protocol cannot carry is cleared, so the terminal does not resume an older one.
  const sequence =
    (command && formatProgramResume(command, sender)) ?? formatProgramResumeClear(sender);
  state.reported = command && JSON.stringify(command);
  try {
    process.stdout.write(sequence);
  } catch {
    // The terminal may already be gone.
  }
}

/** Report the current command; `force` repeats it even if unchanged, as after Ctrl+Z. */
function reportProgramResume(state: ProgramResumeState, force = false): void {
  const command = state.session && programResumeCommand(state, state.session);
  const serialized = command && JSON.stringify(command);
  if (
    force ? command !== undefined || state.reported !== undefined : serialized !== state.reported
  ) {
    sendProgramResume(state, command);
  }
}

/**
 * Terminal session resume (OSC 7577) through `axon pi --session <id>`.
 *
 * The launcher removes OSC7577_TOKEN so Pi's own reporter, which names `pi --agent-dir …`,
 * stays off, and passes the token here under Axon's name instead. This mirrors Pi 1.8's
 * ProgramResumeReporter. The token is taken out of the environment when this module loads:
 * Pi copies process.env each time it starts a shell or tool, so none of them receive it.
 * State lives on globalThis so /reload neither loses the token nor registers listeners twice.
 */
function programResumeState(): ProgramResumeState | undefined {
  const store = globalThis as Record<symbol, ProgramResumeState | null | undefined>;
  const existing = store[PROGRAM_RESUME_STATE];
  if (existing !== undefined) return existing ?? undefined;
  const token = Reflect.get(process.env, RESUME_TOKEN_VARIABLE) as string | undefined;
  const program = Reflect.get(process.env, RESUME_PROGRAM_VARIABLE) as string | undefined;
  const pid = Number(Reflect.get(process.env, RESUME_PID_VARIABLE));
  for (const name of [RESUME_TOKEN_VARIABLE, RESUME_PROGRAM_VARIABLE, RESUME_PID_VARIABLE]) {
    Reflect.deleteProperty(process.env, name);
  }
  if (!token || !program || !isAbsolute(program) || !Number.isSafeInteger(pid) || pid <= 0) {
    store[PROGRAM_RESUME_STATE] = null;
    return undefined;
  }
  const state: ProgramResumeState = {
    token,
    program,
    pid,
    reported: undefined,
    session: undefined,
    quit: false,
    signalled: false,
  };
  store[PROGRAM_RESUME_STATE] = state;
  // The terminal ending Pi (SIGHUP, SIGTERM) must keep the command: that is when it resumes it.
  // Pi emits session_shutdown "quit" for both, so decide at exit, after every signal listener ran.
  for (const signal of ["SIGHUP", "SIGTERM"] as const) {
    process.prependListener(signal, () => {
      state.signalled = true;
    });
  }
  // After Ctrl+Z, a program that ran in the foreground may have replaced the command.
  process.on("SIGCONT", () => reportProgramResume(state, true));
  process.on("exit", () => {
    if (state.quit && !state.signalled && state.reported !== undefined) {
      sendProgramResume(state, undefined);
    }
  });
  return state;
}

const programResume = programResumeState();

// Keep in sync with axon-auth.ts; each extension ships standalone.
function authRelayConfiguration(): { origin: string; capability: string } | undefined {
  const origin = Reflect.get(process.env, "PI_AXON_AUTH_RELAY_URL") as string | undefined;
  const capability = Reflect.get(process.env, "PI_AXON_AUTH_RELAY_KEY") as string | undefined;
  if (!origin || !capability) return undefined;
  try {
    const url = new URL(origin);
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      return undefined;
    }
    return { origin: url.origin, capability };
  } catch {
    return undefined;
  }
}

export default function axonExtension(pi: ExtensionAPI): void {
  // Keep AWS credentials available to tools, but never offer direct Bedrock models.
  // An explicit empty catalog also covers saved /login tokens, models.json, and
  // catalog refreshes. unregisterProvider would restore the built-in catalog.
  pi.registerProvider("amazon-bedrock", { models: [] });

  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections["axon"] =
      "You are running through Axon Pi, not Pi directly. " +
      "Use PI_CODING_AGENT_DIR (normally ~/.axon/pi), not ~/.pi/agent, for user-level configuration: " +
      "MCP servers in mcp.json, skills in skills/, and extensions in extensions/. " +
      "Project-local configuration still uses .pi/. " +
      "If a task needs a service you have no tool for (for example a Confluence, Jira, Google Docs or Figma link " +
      "that cannot be fetched), do not stop at reporting the failure: name the missing integration, recommend " +
      "installing its MCP server from the org catalog in Axon Hub (/axon-hub, Discover), or offer to add one to " +
      "mcp.json yourself, then /reload and retry.";
  });

  let backupState: BackupHeaderState | undefined;
  let terminalState: TerminalHeaderState | undefined;
  let dashboardUrl: string | undefined;
  let dailySpend: DailySpend | undefined;
  let usageTimer: ReturnType<typeof setTimeout> | undefined;
  let usageRequest: AbortController | undefined;
  let refreshHeader: (() => void) | undefined;
  const stopUsage = (): void => {
    if (usageTimer !== undefined) clearTimeout(usageTimer);
    usageTimer = undefined;
    usageRequest?.abort();
    usageRequest = undefined;
    dailySpend = undefined;
  };
  const refreshUsage = async (): Promise<void> => {
    const relay = authRelayConfiguration();
    if (relay === undefined) return;
    usageRequest?.abort();
    const lifetime = new AbortController();
    usageRequest = lifetime;
    let next: DailySpend | undefined;
    try {
      const response = await fetch(new URL("/_axon/litellm-usage", relay.origin), {
        headers: { Authorization: `Bearer ${relay.capability}` },
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)]),
      });
      if (response.ok) {
        const { date, spend } = (await response.json()) as { date?: unknown; spend?: unknown };
        if (typeof date === "string" && typeof spend === "number") next = { date, spend };
      } else await response.body?.cancel();
    } catch {
      // Usage is a hint: an unreachable service only hides it.
    }
    // A newer refresh, another account, or a closed session owns the header now.
    if (usageRequest !== lifetime) return;
    usageRequest = undefined;
    dailySpend = next;
    refreshHeader?.();
  };
  const scheduleUsage = (): void => {
    if (usageTimer !== undefined || authRelayConfiguration() === undefined) return;
    usageTimer = setTimeout(() => {
      usageTimer = undefined;
      void refreshUsage();
    }, USAGE_REFRESH_MS);
    usageTimer.unref?.();
  };
  pi.events.on(BACKUP_HEADER_CHANNEL, (data) => {
    if (typeof data !== "string" || !Object.hasOwn(BACKUP_LABELS, data)) return;
    backupState = data as BackupHeaderState;
    refreshHeader?.();
  });
  pi.events.on(TERMINAL_HEADER_CHANNEL, (data) => {
    if (typeof data !== "string" || !Object.hasOwn(TERMINAL_LABELS, data)) return;
    terminalState = data as TerminalHeaderState;
    refreshHeader?.();
  });
  pi.events.on(DASHBOARD_HEADER_CHANNEL, (data) => {
    dashboardUrl = safeDashboardUrl(data);
    refreshHeader?.();
  });
  let showsUsage = false;
  pi.events.on("axon:auth-changed", () => {
    if (!showsUsage) return;
    stopUsage();
    refreshHeader?.();
    void refreshUsage();
  });
  pi.on("agent_settled", () => {
    if (showsUsage) scheduleUsage();
  });
  // Replace opaque transport errors through Pi's normal message pipeline, never
  // console/stderr. Keep stopReason/content/usage intact so retries still work.
  pi.on("message_end", (event) => {
    const message = event.message;
    const logFile = process.env["PI_AXON_RELAY_LOG_FILE"];
    if (
      !logFile ||
      authRelayConfiguration() === undefined ||
      message.role !== "assistant" ||
      message.provider !== "litellm" ||
      message.stopReason !== "error" ||
      !/^(?:terminated|fetch failed|The socket connection was closed unexpectedly[^\n]*)$/i.test(
        message.errorMessage ?? "",
      )
    ) {
      return;
    }
    return {
      message: {
        ...message,
        errorMessage: `Connection error: the connection to Axon AI Gateway was interrupted. Retry if needed. Relay diagnostics: ${logFile.replace(/\p{Cc}/gu, "?")}`,
      },
    };
  });
  if (programResume !== undefined) {
    // A new session gets its file, and a command to resume, with its first message.
    const reportIfNone = () => {
      if (programResume.reported === undefined) reportProgramResume(programResume);
    };
    pi.on("message_start", reportIfNone);
    pi.on("agent_settled", reportIfNone);
  }
  pi.on("session_start", (_event, ctx) => {
    if (programResume !== undefined && ctx.mode === "tui") {
      programResume.session = ctx.sessionManager;
      programResume.quit = false;
      reportProgramResume(programResume);
    }
    if (ctx.mode === "tui") {
      ctx.ui.setHeader((tui, theme) => {
        const component = createAxonHeader(
          theme,
          () => backupState,
          () => terminalState,
          () => dashboardUrl,
          () => dailySpend,
          ctx.cwd,
        );
        const refresh = () => {
          component.invalidate();
          tui.requestRender();
        };
        refreshHeader = refresh;
        return {
          ...component,
          dispose() {
            if (refreshHeader === refresh) refreshHeader = undefined;
          },
        };
      });
      showsUsage = true;
      stopUsage();
      void refreshUsage();
    } else if (ctx.mode === "rpc") {
      // setHeader is a no-op over RPC; Pi's standard status entries carry the
      // same badges to any RPC client that renders them.
      const published = new Map<string, string | undefined>();
      const publish = (key: string, value: string | undefined) => {
        if (published.get(key) === value) return;
        published.set(key, value);
        ctx.ui.setStatus(key, value);
      };
      refreshHeader = () => {
        publish("axon-backup", backupState && `Backup: ${BACKUP_LABELS[backupState]}`);
        publish("axon-terminal", terminalState && `Terminal: ${TERMINAL_LABELS[terminalState]}`);
      };
      refreshHeader();
    }
  });
  pi.on("session_shutdown", (event, ctx) => {
    refreshHeader = undefined;
    backupState = undefined;
    terminalState = undefined;
    dashboardUrl = undefined;
    showsUsage = false;
    stopUsage();
    if (event?.reason === "quit" && ctx?.mode === "tui") {
      if (programResume !== undefined) programResume.quit = true;
      replaceResumeHint(ctx.sessionManager);
    }
  });

  pi.registerEntryRenderer(ENTRY_TYPE, (entry, _options, theme) => {
    const data = entry.data as { message?: unknown };
    const message = typeof data.message === "string" ? data.message : "Axon is active";
    return new Text(theme.fg("accent", message), 1, 0);
  });

  pi.registerCommand("axon-hub", {
    description: "Open Axon Hub in your browser to manage MCP servers",
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      if (args.trim()) {
        ctx.ui.notify("Usage: /axon-hub", "warning");
        return;
      }
      const relay = authRelayConfiguration();
      // The launcher serves the Hub only to the TUI and local RPC clients.
      if ((ctx.mode !== "tui" && ctx.mode !== "rpc") || relay === undefined) {
        ctx.ui.notify("Run axon hub from a terminal to open Axon Hub.", "warning");
        return;
      }
      try {
        const response = await fetch(new URL("/_axon/hub/open", relay.origin), {
          method: "POST",
          headers: { Authorization: `Bearer ${relay.capability}` },
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
        });
        if (response.status === 204) {
          ctx.ui.notify("Axon Hub opened. Run /reload after saving MCP changes.", "info");
          return;
        }
        if (response.ok) {
          const { launchUrl } = (await response.json()) as { launchUrl?: unknown };
          if (
            typeof launchUrl === "string" &&
            /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/_axon\/hub\/#token=[a-f0-9]{64}$/.test(launchUrl)
          ) {
            ctx.ui.notify(
              `Could not open the browser. Open this private link manually: ${launchUrl}`,
              "warning",
            );
            return;
          }
        } else {
          await response.body?.cancel();
        }
      } catch {
        // Do not surface raw fetch errors or relay credentials in the TUI.
      }
      ctx.ui.notify("Could not open Axon Hub. Try axon hub from a terminal.", "warning");
    },
  });

  pi.registerCommand("axon-status", {
    description: "Show the active Axon integration status",
    handler: async () => {
      pi.appendEntry(ENTRY_TYPE, {
        message: "Axon-managed Pi resources are active",
      });
    },
  });
}
