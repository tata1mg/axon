import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  type AppKeybinding,
  type BashOperations,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
  type ExtensionContext,
  keyText,
  type Theme,
  type ToolDefinition,
  VERSION,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  formatProgramResume,
  formatProgramResumeClear,
  getCapabilities,
  hyperlink,
  type ProgramResumeCommand,
  Spacer,
  Text,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

const ENTRY_TYPE = "axon-status";
const AXON_SAFEHOUSE_REQUEST_TIMEOUT_MS = 5_000;
// Silence on the operation connection, not command duration: the launcher sends heartbeats.
const AXON_SAFEHOUSE_OPERATION_IDLE_TIMEOUT_MS = 10 * 60_000;
// Keep this bus contract in sync with axon-auth.ts; both extensions ship standalone.
const AXON_SAFEHOUSE_EDITOR_CHANNEL = "axon:axon-safehouse-editor";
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
const AXON_SAFEHOUSE_LABELS = {
  on: "enabled",
  off: "off (not sandboxed)",
} as const;
type AxonSafehouseState = keyof typeof AXON_SAFEHOUSE_LABELS;

/**
 * The launcher sets PI_AXON_SAFEHOUSE only for sandboxed Pi processes and clears it
 * otherwise, while every Axon-launched Pi gets PI_AXON_CLI_VERSION (same rule as
 * pi-org-telemetry). Outside Axon there is no Safehouse to report.
 */
function axonSafehouseState(): AxonSafehouseState | undefined {
  if (process.env["PI_AXON_SAFEHOUSE"] === "safehouse") return "on";
  return process.env["PI_AXON_CLI_VERSION"] ? "off" : undefined;
}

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

  const axonSafehouseBadge = (): string | undefined => {
    const state = axonSafehouseState();
    if (state === undefined) return undefined;
    // An unsandboxed Axon session must stand out, not just lose its badge.
    const color: ThemeColor = state === "on" ? "success" : "error";
    return (
      theme.fg(color, state === "on" ? "●" : "○") +
      theme.fg("dim", " Axon Safehouse: ") +
      theme.fg(color, AXON_SAFEHOUSE_LABELS[state])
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

  /** Share the title row when possible; stack runtime status on smaller screens. */
  const heading = (width: number): { title: string; overflow: string[] } => {
    const title =
      theme.bold(theme.fg("accent", "Axon")) + theme.fg("dim", ` by DeputyDev${version}`);
    const backup = backupBadge();
    const terminal = terminalBadge();
    const combined = [backup, terminal]
      .filter((badge): badge is string => badge !== undefined)
      .join(separator);
    if (width - visibleWidth(combined) - 2 >= 4) {
      return { title: withBadge(title, width, 4, combined || undefined), overflow: [] };
    }
    const overflow = terminal ? rightAligned(terminal, width) : [];
    return { title: withBadge(title, width, 4, backup), overflow };
  };

  const rightAligned = (badge: string, width: number): string[] =>
    wrapTextWithAnsi(badge, width).map(
      (line) => " ".repeat(Math.max(0, width - visibleWidth(line))) + line,
    );

  /**
   * Safehouse on/off is fixed for the session, so its badge rides the static tagline row
   * (or its own line when narrow). Live badge changes then never shift the header height,
   * and the off warning is never dropped for lack of space.
   */
  const taglineRows = (tagline: string, width: number): { row: string; extra: string[] } => {
    const row = theme.fg("muted", truncateToWidth(tagline, width));
    const free = width - visibleWidth(tagline) - 2;
    const safehouse = axonSafehouseBadge();
    // Safehouse placement depends only on its own width, never on the live dashboard badge.
    const inline = safehouse !== undefined && visibleWidth(safehouse) <= free;
    const dashboardSpace = inline ? free - visibleWidth(safehouse) - visibleWidth(separator) : free;
    const dashboard = dashboardBadge(dashboardSpace);
    const right = [
      dashboard !== undefined && visibleWidth(dashboard) <= dashboardSpace ? dashboard : undefined,
      inline ? safehouse : undefined,
    ]
      .filter((badge): badge is string => badge !== undefined)
      .join(separator);
    return {
      row: right
        ? row + " ".repeat(width - visibleWidth(tagline) - visibleWidth(right)) + right
        : row,
      extra: safehouse !== undefined && !inline ? rightAligned(safehouse, width) : [],
    };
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
    const tagline = taglineRows(TAGLINE, textWidth);
    const rows = [
      title,
      tagline.row,
      directory === undefined ? "" : theme.fg("dim", truncatePathStart(directory, textWidth)),
      ...overflow,
      ...tagline.extra,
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
    const tagline = taglineRows("TATA 1mg", width);
    return [
      title,
      ...overflow,
      tagline.row,
      ...tagline.extra,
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
      const tipIndent = " ".repeat(Math.min(2, brandWidth - 1));
      const tips = tip
        ? [
            "",
            theme.fg("accent", "[Tips]"),
            ...wrapTextWithAnsi(tip, brandWidth - tipIndent.length).map(
              (line) => tipIndent + theme.fg("muted", line),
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

interface AxonSafehouseScope {
  readonly project: string;
  readonly projectMode: "read-only" | "read-write";
  readonly readPaths: string[];
  readonly writePaths: string[];
  readonly deletePaths: string[];
  readonly denyPaths: string[];
  readonly blockedHosts: string[];
}

function parseAxonSafehouseScope(value: unknown): AxonSafehouseScope {
  const raw = value as Partial<AxonSafehouseScope> | null;
  // Read/write/delete rules are newer than the other lists; an older parent omits them.
  const scope = raw && { ...raw, deletePaths: raw.deletePaths ?? [] };
  if (
    !scope ||
    typeof scope.project !== "string" ||
    scope.project.length > 4096 ||
    (scope.projectMode !== "read-only" && scope.projectMode !== "read-write") ||
    ![
      scope.readPaths,
      scope.writePaths,
      scope.deletePaths,
      scope.denyPaths,
      scope.blockedHosts,
    ].every(
      (paths) =>
        Array.isArray(paths) &&
        paths.length <= 64 &&
        paths.every((path) => typeof path === "string" && path.length <= 4096),
    )
  ) {
    throw new Error("Invalid Axon Safehouse status response");
  }
  return scope as AxonSafehouseScope;
}

/** A live, display-only section below Pi's startup resources; grants stay parent-owned. */
function createAxonSafehouseScopeDisplay(ctx: ExtensionContext) {
  const config = authRelayConfiguration();
  if (ctx.mode !== "tui" || config === undefined) return undefined;
  const controller = new AbortController();
  let scope: AxonSafehouseScope | undefined;
  let unavailable = false;
  let refreshDisplay: (() => void) | undefined;
  let removeSection: (() => void) | undefined;

  const createComponent = (theme: Theme): Component => {
    const pathsSummary = (paths: readonly string[]): string =>
      paths.length
        ? `${paths.length} · ${paths
            .slice(0, 2)
            .map((path) => displayDirectory(path))
            .join(", ")}${paths.length > 2 ? ` (+${paths.length - 2} more)` : ""}`
        : "(none)";
    const settingLine = (label: string, value: string, color: ThemeColor): string =>
      theme.fg("muted", `  ${label}: `) + theme.fg(color, value);
    return {
      invalidate() {},
      render(width: number): string[] {
        if (width <= 0) return [];
        // Match Pi's resource sections: flush-left headings, two-space body indent.
        const lines = [
          theme.fg("mdHeading", "[Axon Safehouse]"),
          settingLine("Scope", "this project", "accent") +
            theme.fg("dim", " · saved locally across restarts"),
        ];
        if (scope === undefined) {
          lines.push(
            theme.fg(
              unavailable ? "warning" : "accent",
              unavailable ? "  Current permissions unavailable" : "  Loading current permissions…",
            ),
          );
        } else {
          const projectLabel = `  Project (${scope.projectMode}): `;
          const projectWidth = Math.max(1, width - visibleWidth(projectLabel));
          lines.push(
            theme.fg("muted", "  Project (") +
              theme.fg(
                scope.projectMode === "read-only" ? "success" : "warning",
                scope.projectMode,
              ) +
              theme.fg("muted", "): ") +
              theme.fg(
                "dim",
                truncatePathStart(displayDirectory(scope.project) ?? "", projectWidth),
              ),
            settingLine(
              "Extra read-only",
              pathsSummary(scope.readPaths),
              scope.readPaths.length ? "success" : "dim",
            ),
            settingLine(
              "Extra read/write",
              pathsSummary(scope.writePaths),
              scope.writePaths.length ? "warning" : "dim",
            ),
            settingLine(
              "Extra read/write/delete",
              pathsSummary(scope.deletePaths),
              scope.deletePaths.length ? "warning" : "dim",
            ),
            settingLine(
              "Outside the project",
              "agent tools ask to read, write or delete",
              "accent",
            ),
            settingLine(
              "Blocked",
              pathsSummary(scope.denyPaths),
              scope.denyPaths.length ? "error" : "dim",
            ),
          );
          if (scope.blockedHosts.length) {
            lines.push(
              settingLine(
                "Blocked hosts (HTTP/S only, best-effort)",
                scope.blockedHosts.join(", "),
                "error",
              ),
            );
          }
        }
        lines.push(
          theme.fg("accent", "  /safehouse") +
            theme.fg("dim", " to review or edit · changes apply after saving"),
        );
        return lines.map((line) => truncateToWidth(line, width));
      },
    };
  };

  return {
    mount(tui: TUI, theme: Theme, header: Component): void {
      // setHeader installs its component after the factory returns.
      queueMicrotask(() => {
        if (controller.signal.aborted) return;
        removeSection?.();
        for (const parent of tui.children) {
          if (!(parent instanceof Container)) continue;
          const headerIndex = parent.children.findIndex(
            (child) => child instanceof Container && child.children.includes(header),
          );
          if (
            headerIndex === -1 ||
            !(parent.children[headerIndex + 1] instanceof Container) ||
            !(parent.children[headerIndex + 2] instanceof Container)
          ) {
            continue;
          }
          // Pi 1.4's document contains header, loaded resources, then chat.
          // Widgets only support editor placement, so insert a separate startup section.
          const section = new Container();
          section.addChild(createComponent(theme));
          section.addChild(new Spacer(1));
          parent.children.splice(headerIndex + 2, 0, section);
          refreshDisplay = () => tui.requestRender();
          removeSection = () => {
            parent.removeChild(section);
            refreshDisplay = undefined;
            removeSection = undefined;
            tui.requestRender();
          };
          tui.requestRender();
          return;
        }
      });
    },
    unmount(): void {
      removeSection?.();
    },
    async refresh(): Promise<void> {
      try {
        const response = await fetch(new URL("/_axon/axon-safehouse/status", config.origin), {
          headers: { Authorization: `Bearer ${config.capability}` },
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(AXON_SAFEHOUSE_REQUEST_TIMEOUT_MS),
          ]),
        });
        if (!response.ok) throw new Error("Axon Safehouse status unavailable");
        const current = parseAxonSafehouseScope(await response.json());
        if (controller.signal.aborted) return;
        scope = current;
        unavailable = false;
      } catch {
        if (controller.signal.aborted) return;
        // Never present an old snapshot as the current permissions after a failed refresh.
        scope = undefined;
        unavailable = true;
      }
      refreshDisplay?.();
    },
    dispose(): void {
      controller.abort();
      removeSection?.();
    },
  };
}

/** The parent's decision; `summary` names exactly which paths were allowed or remain blocked. */
export interface AxonSafehouseAccessReview {
  readonly saved: boolean;
  readonly summary?: string;
  readonly retry?: boolean;
}

const NOT_REVIEWED: AxonSafehouseAccessReview = Object.freeze({ saved: false });
const ACCESS_NOT_GRANTED =
  "[Safehouse access review: not granted. Keep these paths blocked and continue with permitted work; do not retry them.]";
const ACCESS_REVIEW_UNAVAILABLE =
  "[Safehouse access review: unavailable. No access was granted. Continue with permitted work; " +
  "do not route around the denial. Use /safehouse to review project permissions.]";

function accessReview(value: {
  saved?: unknown;
  summary?: unknown;
  retry?: unknown;
}): AxonSafehouseAccessReview {
  if (value.saved !== true) return NOT_REVIEWED;
  // Parent-written, but keep the model note bounded and free of control characters.
  return {
    saved: true,
    retry: value.retry === true,
    ...(typeof value.summary === "string"
      ? { summary: value.summary.replace(/\p{Cc}/gu, " ").slice(0, 2000) }
      : {}),
  };
}

/** Both standalone extension bundles use the same bus to serialize in-chat reviews. */
export function reviewAxonSafehouseAccessRequest(
  pi: ExtensionAPI,
  id: string,
  ctx: ExtensionContext,
  signal = ctx.signal,
): Promise<AxonSafehouseAccessReview> {
  if (!ctx.hasUI || signal?.aborted) return Promise.resolve(NOT_REVIEWED);
  return new Promise((resolve) => {
    const finish = (review: AxonSafehouseAccessReview) => {
      signal?.removeEventListener("abort", cancel);
      resolve(review);
    };
    const cancel = () => finish(NOT_REVIEWED);
    signal?.addEventListener("abort", cancel, { once: true });
    let queued = false;
    pi.events.emit("axon:safehouse-access-request", {
      id,
      ctx,
      signal,
      finish,
      queued: () => {
        queued = true;
      },
    });
    // A missing UI extension/listener must not leave an active tool waiting forever.
    if (!queued) cancel();
  });
}

async function openFilesystemAccessReview(
  id: string,
  ctx: ExtensionContext,
  signal?: AbortSignal,
): Promise<AxonSafehouseAccessReview> {
  const config = authRelayConfiguration();
  if (!config || !ctx.hasUI || signal?.aborted) return NOT_REVIEWED;
  const request = () =>
    fetch(new URL("/_axon/axon-safehouse/access", config.origin), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.capability}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ accessRequest: id }),
      ...(signal ? { signal } : {}),
      redirect: "error",
      cache: "no-store",
    });
  if (ctx.mode === "rpc") {
    const response = await request();
    if (!response.ok) return NOT_REVIEWED;
    return accessReview(
      (await response.json()) as { saved?: unknown; summary?: unknown; retry?: unknown },
    );
  }
  if (ctx.mode !== "tui") return NOT_REVIEWED;
  return ctx.ui.custom<AxonSafehouseAccessReview>((tui, theme, _keybindings, done) => {
    const component = new Text(theme.fg("warning", "Reviewing blocked filesystem access…"), 1, 1);
    // Release only terminal input, not the TUI renderer or the active agent turn. The
    // parent reads actual keystrokes and streams display state; the child cannot approve.
    tui.terminal.stop();
    void (async () => {
      let review = NOT_REVIEWED;
      try {
        const response = await request();
        if (!response.ok || !response.body) return;
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += chunk.value;
            let newline = buffer.indexOf("\n");
            while (newline !== -1) {
              const record = JSON.parse(buffer.slice(0, newline)) as {
                type?: string;
                title?: string;
                choices?: string[];
                selected?: number;
                saved?: unknown;
                summary?: unknown;
                retry?: unknown;
              };
              buffer = buffer.slice(newline + 1);
              newline = buffer.indexOf("\n");
              if (record.type === "complete") review = accessReview(record);
              if (record.type === "dialog" && record.title && Array.isArray(record.choices)) {
                component.setText(
                  [
                    theme.fg("warning", record.title),
                    "",
                    ...record.choices.map((choice, index) =>
                      index === record.selected ? theme.fg("accent", `› ${choice}`) : `  ${choice}`,
                    ),
                    "",
                    theme.fg("dim", "↑/↓ to choose · Enter to confirm · Esc to deny"),
                  ].join("\n"),
                );
                tui.requestRender();
              }
            }
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      } catch {
        // Dismissal, cancellation and failed reviews never grant access or abort the chat.
      } finally {
        tui.start();
        done(review);
        tui.requestRender();
      }
    })();
    return component;
  });
}

type AxonSafehouseOperationResult = {
  type?: string;
  data?: string;
  accessRequest?: unknown;
  error?: unknown;
  stdout?: string;
  stderr?: string;
} | null;

/**
 * Uses node:http because Pi's global fetch aborts after httpIdleTimeoutMs, a limit meant for
 * model requests. Shell output arrives as newline-delimited JSON; other tools reply with JSON.
 */
function postAxonSafehouseOperation(
  config: { origin: string; capability: string },
  payload: unknown,
  signal: AbortSignal | undefined,
  onOutput: ((data: string) => void) | undefined,
): Promise<{ ok: boolean; result: AxonSafehouseOperationResult }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      new URL("/_axon/axon-safehouse/execute", config.origin),
      {
        method: "POST",
        agent: false,
        headers: {
          Authorization: `Bearer ${config.capability}`,
          "Content-Type": "application/json",
        },
        ...(signal ? { signal } : {}),
      },
      (response) => {
        const ok = response.statusCode === 200;
        const streamed = response.headers["content-type"]?.startsWith("application/x-ndjson");
        const parts: string[] = [];
        let pending = "";
        let final: AxonSafehouseOperationResult | undefined;
        response.setEncoding("utf8");
        response.on("data", (text: string) => {
          if (!streamed) {
            parts.push(text);
            return;
          }
          try {
            const lines = (pending + text).split("\n");
            pending = lines.pop() ?? "";
            for (const line of lines) {
              const record = JSON.parse(line) as NonNullable<AxonSafehouseOperationResult>;
              if (record.type === "output") onOutput?.(record.data ?? "");
              else if (record.type !== "heartbeat") final = record;
            }
          } catch (error) {
            reject(error);
            request.destroy();
          }
        });
        // Node reports a dropped connection as "aborted", which Pi would show as a user cancel.
        response.on("error", (cause) =>
          reject(new Error("Axon stopped before the operation finished", { cause })),
        );
        response.on("end", () => {
          try {
            if (streamed) {
              if (!final) throw new Error("Axon stopped before the operation finished");
              resolve({ ok: ok && final.type === "result", result: final });
              return;
            }
            const result = JSON.parse(parts.join("")) as AxonSafehouseOperationResult;
            // A launcher from before streaming (extensions reloaded after an update) replies at once.
            if (ok && onOutput) onOutput((result?.stdout ?? "") + (result?.stderr ?? ""));
            resolve({ ok, result });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.setTimeout(AXON_SAFEHOUSE_OPERATION_IDLE_TIMEOUT_MS, () => {
      reject(new Error("Axon stopped responding to a Safehouse operation"));
      request.destroy();
    });
    request.on("error", reject);
    request.end(JSON.stringify(payload));
  });
}

/** Shell operations pass onOutput and receive all output and review notes through it. */
async function requestAxonSafehouseOperation(
  tool: string,
  input: unknown,
  cwd: string,
  signal?: AbortSignal,
  onAccessRequest?: (id: string) => Promise<AxonSafehouseAccessReview>,
  onOutput?: (data: string) => void,
  retryAttempt = false,
): Promise<unknown> {
  const config = authRelayConfiguration();
  if (!config) throw new Error("The parent-owned Axon Safehouse operation relay is unavailable");
  const { ok, result } = await postAxonSafehouseOperation(
    config,
    { tool, input, cwd },
    signal,
    onOutput,
  );
  let review: string | undefined;
  if (typeof result?.accessRequest === "string" && /^[a-f0-9-]{36}$/.test(result.accessRequest)) {
    const decision = retryAttempt
      ? NOT_REVIEWED
      : ((await onAccessRequest?.(result.accessRequest).catch(() => NOT_REVIEWED)) ?? NOT_REVIEWED);
    const saved = decision.saved;
    signal?.throwIfAborted();
    // The parent confirms a complete live grant. Retry through the same sandboxed
    // relay once, without another review; the prompt warns about repeated side effects.
    if (saved && decision.retry === true && tool !== "denial") {
      // The denied attempt's output is already shown; separate it from the retry's.
      onOutput?.(
        `\n[Safehouse access review: ${decision.summary ?? "allowed (saved for this project)"}. ` +
          "Retried automatically once.]\n",
      );
      return requestAxonSafehouseOperation(tool, input, cwd, signal, undefined, onOutput, true);
    }
    review = retryAttempt
      ? "[Safehouse access review: the automatic retry encountered another access denial. " +
        "No further retry was attempted. Continue with permitted work; use /safehouse to review remaining restrictions.]"
      : saved
        ? `[Safehouse access review: ${decision.summary ?? "allowed (saved for this project)"}. ` +
          "The operation was not retried because approval was partial or not eligible for automatic retry. " +
          "Check any partial effects before continuing; paths still blocked must not be retried.]"
        : ACCESS_NOT_GRANTED;
    if (tool === "denial")
      return {
        ...result,
        accessGranted: saved,
        ...(decision.summary ? { accessSummary: decision.summary } : {}),
      };
  }
  if (!ok)
    throw new Error(
      [typeof result?.error === "string" ? result.error : "Axon Safehouse operation failed", review]
        .filter(Boolean)
        .join("\n"),
    );
  if (review) onOutput?.(`\n${review}`);
  return result;
}

/** Shared by the bundled terminal guard; approvals still run before any shell operation. */
export function createAxonSafehouseShellOperations(
  shellPath?: string,
  onAccessRequest?: (id: string) => Promise<AxonSafehouseAccessReview>,
): BashOperations | undefined {
  if (process.env["PI_AXON_SAFEHOUSE_OPERATIONS"] !== "1") return undefined;
  return {
    async exec(command, cwd, options) {
      try {
        const result = (await requestAxonSafehouseOperation(
          "shell",
          {
            command,
            ...(shellPath ? { shellPath } : {}),
            ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
          },
          cwd,
          options.signal,
          onAccessRequest,
          (data) => options.onData(Buffer.from(data)),
        )) as { exitCode: number };
        return { exitCode: result.exitCode };
      } catch (error) {
        // Pi recognizes "aborted" and "timeout:<seconds>" and keeps the output received so far.
        if (options.signal?.aborted) throw new Error("aborted", { cause: error });
        throw error;
      }
    },
  };
}

function registerAxonSafehouseFileTools(pi: ExtensionAPI): void {
  if (process.env["PI_AXON_SAFEHOUSE_OPERATIONS"] !== "1") return;
  function register<TParams extends ToolDefinition["parameters"], TDetails>(
    nativeTool: ToolDefinition<TParams, TDetails>,
  ): void {
    pi.registerTool({
      ...nativeTool,
      defaultActive: false,
      async execute(_toolCallId, parameters, signal, _onUpdate, ctx) {
        return (await requestAxonSafehouseOperation(
          nativeTool.name,
          parameters,
          ctx.cwd,
          signal,
          (id) => reviewAxonSafehouseAccessRequest(pi, id, ctx, signal),
        )) as Awaited<ReturnType<typeof nativeTool.execute>>;
      },
    });
  }
  register(createReadToolDefinition(process.cwd()));
  register(createWriteToolDefinition(process.cwd()));
  register(createEditToolDefinition(process.cwd()));
  register(createGrepToolDefinition(process.cwd()));
  register(createFindToolDefinition(process.cwd()));
  register(createLsToolDefinition(process.cwd()));
}

export default function axonExtension(pi: ExtensionAPI): void {
  // Keep AWS credentials available to tools, but never offer direct Bedrock models.
  // An explicit empty catalog also covers saved /login tokens, models.json, and
  // catalog refreshes. unregisterProvider would restore the built-in catalog.
  pi.registerProvider("amazon-bedrock", { models: [] });

  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections["axon"] =
      "You are running through Axon Pi, not Pi directly. " +
      "Use PI_CODING_AGENT_DIR (Axon's shared user-level configuration directory), not ~/.pi/agent, for user-level configuration: " +
      "MCP servers in mcp.json, skills in skills/, and extensions in extensions/. " +
      "Project-local configuration still uses .pi/. " +
      "If a task needs a service you have no tool for (for example a Confluence, Jira, Google Docs or Figma link " +
      "that cannot be fetched), do not stop at reporting the failure: name the missing integration, recommend " +
      "installing its MCP server from the org catalog in Axon Hub (/axon-hub, Discover), or offer to add one to " +
      "mcp.json yourself, then /reload and retry." +
      // Only brokered (Safehouse-enforced) sessions can block access or show a review.
      (process.env["PI_AXON_SAFEHOUSE_OPERATIONS"] === "1"
        ? " Your file and shell tools run inside Safehouse and can read, write and delete anywhere on the filesystem, " +
          "inside and outside the project, except where the user's Safehouse rules make a path read-only or block it. " +
          "When Safehouse blocks filesystem access, reviewable paths prompt the user in chat when an interactive UI is available. " +
          "After approval, continue the same task using the granted access. If approval is denied or unavailable, continue only with permitted work. " +
          "Do not retry the same path through another tool or command to bypass the restriction. " +
          "macOS itself can still deny access (the sealed system volume, root-owned paths, or privacy-protected folders " +
          "without Full Disk Access); do not work around those denials with sudo."
        : "");
  });

  registerAxonSafehouseFileTools(pi);
  let axonSafehouseDisplay: ReturnType<typeof createAxonSafehouseScopeDisplay>;
  let axonSafehouseEditorOpen = false;
  let accessReviews = Promise.resolve();
  // Keep this channel in sync with the separately bundled terminal guard. Every tool
  // waits for its review; concurrent tools cannot replace each other's approval UI.
  pi.events.on("axon:safehouse-access-request", (data) => {
    const request = data as {
      id: string;
      ctx: ExtensionContext;
      signal?: AbortSignal;
      finish: (review: AxonSafehouseAccessReview) => void;
      queued: () => void;
    };
    if (!request || typeof request.id !== "string" || typeof request.finish !== "function") return;
    request.queued?.();
    accessReviews = accessReviews.then(async () => {
      let review = NOT_REVIEWED;
      try {
        if (!axonSafehouseEditorOpen && !request.signal?.aborted) {
          try {
            pi.events.emit(AXON_SAFEHOUSE_EDITOR_CHANNEL, true);
            review = await openFilesystemAccessReview(request.id, request.ctx, request.signal);
          } finally {
            pi.events.emit(AXON_SAFEHOUSE_EDITOR_CHANNEL, false);
          }
        }
      } catch {
        // A failed review is a denial, not a reason to abort the active task.
      } finally {
        request.finish(review);
      }
      if (review.saved) void axonSafehouseDisplay?.refresh().catch(() => {});
    });
  });
  pi.on("tool_result", async (event, ctx) => {
    if (event.isError && process.env["PI_AXON_SAFEHOUSE_OPERATIONS"] === "1") {
      const diagnostic = event.content
        .filter((content) => content.type === "text")
        .map((content) => content.text)
        .join("\n")
        .slice(0, 64 * 1024);
      if (
        !diagnostic.includes("[Safehouse access review:") &&
        /\b(?:EACCES|EPERM|permission denied|operation not permitted)\b/i.test(diagnostic)
      ) {
        // Also cover tools supplied by other extensions, without inspecting successful results.
        const review = ctx.hasUI
          ? ((await requestAxonSafehouseOperation(
              "denial",
              {
                tool: event.toolName,
                diagnostic,
                ...(typeof event.input["path"] === "string" ? { path: event.input["path"] } : {}),
              },
              ctx.cwd,
              ctx.signal,
              (id) => reviewAxonSafehouseAccessRequest(pi, id, ctx),
            ).catch(() => undefined)) as
              | { accessGranted?: boolean; accessSummary?: string }
              | undefined)
          : undefined;
        return {
          ...(event.structuredContent === undefined
            ? {}
            : { structuredContent: event.structuredContent }),
          content: [
            ...event.content,
            {
              type: "text" as const,
              text: review?.accessGranted
                ? `[Safehouse access review: ${review.accessSummary ?? "allowed (saved for this project)"}. ` +
                  "Retry with the brokered file or shell tools to use the new access, after checking any partial effects. " +
                  "Paths listed as still blocked stay blocked; do not retry them.]"
                : review?.accessGranted === false
                  ? ACCESS_NOT_GRANTED
                  : ACCESS_REVIEW_UNAVAILABLE,
            },
          ],
        };
      }
    }
    return undefined;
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
    axonSafehouseDisplay?.dispose();
    axonSafehouseDisplay = createAxonSafehouseScopeDisplay(ctx);
    void axonSafehouseDisplay?.refresh();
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
        const display = axonSafehouseDisplay;
        const header = {
          ...component,
          dispose() {
            display?.unmount();
            if (refreshHeader === refresh) refreshHeader = undefined;
          },
        };
        display?.mount(tui, theme, header);
        return header;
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
      const safehouseState = axonSafehouseState();
      refreshHeader = () => {
        publish("axon-backup", backupState && `Backup: ${BACKUP_LABELS[backupState]}`);
        publish("axon-terminal", terminalState && `Terminal: ${TERMINAL_LABELS[terminalState]}`);
        publish(
          "axon-safehouse",
          safehouseState && `Axon Safehouse: ${AXON_SAFEHOUSE_LABELS[safehouseState]}`,
        );
      };
      refreshHeader();
    }
  });
  pi.on("session_shutdown", (event, ctx) => {
    refreshHeader = undefined;
    backupState = undefined;
    terminalState = undefined;
    axonSafehouseDisplay?.dispose();
    axonSafehouseDisplay = undefined;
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

  const configureAxonSafehouse = async (args: string, ctx: ExtensionContext): Promise<void> => {
    // The parent intercepts the user's RPC command and owns every settings dialog.
    // These child-side checkpoints only suspend competing login cards and save the branch;
    // neither this command nor the HTTP relay can approve RPC permission changes.
    if (ctx.mode === "rpc" && args.trim() === "--rpc-close") {
      pi.events.emit(AXON_SAFEHOUSE_EDITOR_CHANNEL, false);
      return;
    }
    if (args.trim()) {
      ctx.ui.notify(
        "Use /safehouse without arguments to edit Axon Safehouse filesystem rules and blocked hosts.",
        "warning",
      );
      return;
    }
    const config = authRelayConfiguration();
    if ((ctx.mode !== "tui" && ctx.mode !== "rpc") || config === undefined) {
      ctx.ui.notify(
        "Open an interactive Axon session to save project-specific Axon Safehouse permissions.",
        "warning",
      );
      return;
    }
    if (axonSafehouseEditorOpen) return;
    if (!ctx.isIdle() || ctx.hasPendingMessages()) {
      ctx.ui.notify("Wait for the current turn to finish, then run /safehouse.", "warning");
      return;
    }
    const sessionId = ctx.sessionManager.getSessionId();
    const sessionFile = ctx.sessionManager.getSessionFile();
    const hasConversation = ctx.sessionManager
      .getEntries()
      .some(
        (entry) =>
          entry.type === "message" &&
          (entry.message.role === "user" || entry.message.role === "assistant"),
      );
    if (hasConversation && !sessionFile) {
      ctx.ui.notify(
        "Save or resume a persisted session before changing Axon Safehouse permissions; an in-memory chat cannot survive Pi's required restart.",
        "warning",
      );
      return;
    }
    if (hasConversation) {
      // Native resume chooses the last entry. This harmless checkpoint preserves
      // the selected branch, including a tree navigation without a subsequent turn.
      pi.appendEntry("axon-safehouse-restart", {});
    }
    if (ctx.mode === "rpc") {
      pi.events.emit(AXON_SAFEHOUSE_EDITOR_CHANNEL, true);
      return;
    }
    const resume = {
      sessionId,
      ...(hasConversation && sessionFile ? { sessionFile } : {}),
    };
    axonSafehouseEditorOpen = true;
    // Suspend login dialogs while the parent owns the terminal.
    pi.events.emit(AXON_SAFEHOUSE_EDITOR_CHANNEL, true);
    try {
      const outcome = await ctx.ui.custom<{ opened: boolean; saved: boolean }>(
        async (tui, _theme, _keybindings, done) => {
          // Release stdin and terminal protocols before Axon takes over the same terminal.
          tui.stop();
          let outcome = { opened: false, saved: false };
          try {
            process.stdout.write("\x1b[2J\x1b[H");
            const response = await fetch(
              new URL("/_axon/axon-safehouse/configure", config.origin),
              {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${config.capability}`,
                  "Content-Type": "application/json",
                },
                body: JSON.stringify(resume),
                redirect: "error",
                cache: "no-store",
              },
            );
            if (!response.ok) throw new Error("Axon Safehouse editor unavailable");
            const result: unknown = await response.json();
            const payload = result as { opened?: unknown; saved?: unknown } | null;
            if (typeof payload?.opened !== "boolean")
              throw new Error("Invalid Axon Safehouse editor response");
            outcome = { opened: payload.opened, saved: payload.saved === true };
          } finally {
            // Restore the chat even if the relay fails or the user cancels the editor.
            tui.start();
            tui.requestRender(true);
          }
          done(outcome);
          return { render: () => [], invalidate: () => {} };
        },
      );
      if (outcome.saved) {
        ctx.ui.notify(
          "Axon Safehouse permissions saved. Axon will restart Pi and resume this chat under the new rules.",
          "info",
        );
        return;
      }
      ctx.ui.notify(
        outcome.opened
          ? "Axon Safehouse editor closed without saving. Your chat is unchanged."
          : "Axon Safehouse configuration cancelled. Your chat is unchanged.",
        "info",
      );
    } catch {
      ctx.ui.notify(
        "Could not complete Axon Safehouse configuration. Run /safehouse again to review the current permissions.",
        "warning",
      );
    } finally {
      await axonSafehouseDisplay?.refresh();
      axonSafehouseEditorOpen = false;
      pi.events.emit(AXON_SAFEHOUSE_EDITOR_CHANNEL, false);
    }
  };

  pi.registerCommand("safehouse", {
    description: "Save project-specific Axon Safehouse filesystem rules and blocked hosts",
    handler: (args, ctx) => configureAxonSafehouse(args, ctx),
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
