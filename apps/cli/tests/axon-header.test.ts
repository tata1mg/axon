import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  getCapabilities,
  getKeybindings,
  KeybindingsManager,
  resetCapabilitiesCache,
  setCapabilities,
  setKeybindings,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { PI_INSTALL_VERSION } from "../src/harnesses/pi/installation.ts";
import axonExtension, {
  reviewAxonSafehouseAccessRequest,
} from "../src/harnesses/pi/resources/extensions/axon.ts";

type HeaderFactory = NonNullable<Parameters<ExtensionContext["ui"]["setHeader"]>[0]>;
type Header = ReturnType<HeaderFactory> & { setExpanded(value: boolean): void };
const environmentKeys = [
  "PI_AXON_CLI_VERSION",
  "PI_AXON_STARTUP_TIP",
  "PI_AXON_AUTH_RELAY_URL",
  "PI_AXON_AUTH_RELAY_KEY",
  "PI_AXON_RELAY_LOG_FILE",
  "PI_AXON_SAFEHOUSE",
  "PI_CODING_AGENT_SESSION_DIR",
] as const;
let savedEnvironment: Record<string, string | undefined>;
let savedKeybindings: ReturnType<typeof getKeybindings>;

beforeEach(() => {
  savedEnvironment = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
  for (const key of environmentKeys) delete process.env[key];
  savedKeybindings = getKeybindings();
  setKeybindings(
    new KeybindingsManager({
      "app.interrupt": { defaultKeys: "escape", description: "Interrupt" },
      "app.model.select": { defaultKeys: "ctrl+l", description: "Models" },
      "app.tools.expand": { defaultKeys: "ctrl+o", description: "Expand" },
      "app.clear": { defaultKeys: "ctrl+c", description: "Clear" },
      "app.exit": { defaultKeys: "ctrl+d", description: "Exit" },
      "app.thinking.cycle": { defaultKeys: "shift+tab", description: "Thinking" },
      "app.thinking.toggle": { defaultKeys: "ctrl+t", description: "Show thinking" },
      "app.editor.external": { defaultKeys: "ctrl+g", description: "Editor" },
      "app.message.followUp": { defaultKeys: "alt+enter", description: "Queue" },
      "app.clipboard.pasteImage": { defaultKeys: "ctrl+v", description: "Attach" },
    }),
  );
});

afterEach(() => {
  setKeybindings(savedKeybindings);
  for (const key of environmentKeys) {
    const value = savedEnvironment[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function setup(mode: ExtensionContext["mode"] = "tui", cwd?: string) {
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const listeners = new Map<string, (data: unknown) => void>();
  const emitBackup = (data: unknown) => listeners.get("axon:backup-status")?.(data);
  const emitTerminal = (data: unknown) => listeners.get("axon:terminal-status")?.(data);
  const emitDashboard = (data: unknown) => listeners.get("axon:litellm-dashboard")?.(data);
  const emitAuthChanged = (data: unknown) => listeners.get("axon:auth-changed")?.(data);
  const setHeader = mock((_factory: Parameters<ExtensionContext["ui"]["setHeader"]>[0]) => {});
  const setStatus = mock((_key: string, _text: string | undefined) => {});
  const registerCommand = mock((_name: string) => {});
  axonExtension({
    events: {
      on(channel: string, handler: (data: unknown) => void) {
        listeners.set(channel, handler);
        return () => listeners.delete(channel);
      },
    },
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      handlers.set(name, handler);
      return () => {};
    },
    registerProvider() {},
    registerEntryRenderer() {},
    registerCommand,
  } as unknown as ExtensionAPI);
  handlers.get("session_start")?.({}, {
    mode,
    cwd,
    hasUI: mode === "tui" || mode === "rpc",
    ui: { setHeader, setStatus },
  } as unknown as ExtensionContext);
  return {
    handlers,
    setHeader,
    setStatus,
    emitBackup,
    emitTerminal,
    emitDashboard,
    emitAuthChanged,
    registerCommand,
  };
}

test("registers /axon-hub and /safehouse exactly once", () => {
  const { registerCommand } = setup();
  const commands = registerCommand.mock.calls.map(([name]) => name);
  for (const name of ["axon-hub", "safehouse"]) {
    expect(commands.filter((command) => command === name)).toHaveLength(1);
  }
});

const plainTheme = (fg: (color: string, text: string) => string = (_color, text) => text): Theme =>
  ({ fg, bold: (text: string) => text }) as unknown as Theme;

function header(
  theme = plainTheme((_color, text) => `\u001b[36m${text}\u001b[0m`),
  backupState?: string,
  cwd?: string,
  terminalState?: string,
): Header {
  const { setHeader, emitBackup, emitTerminal } = setup("tui", cwd);
  if (backupState !== undefined) emitBackup(backupState);
  if (terminalState !== undefined) emitTerminal(terminalState);
  const factory = setHeader.mock.calls[0]?.[0];
  if (!factory) throw new Error("Axon header was not registered");
  return factory({} as Parameters<HeaderFactory>[0], theme) as Header;
}

const text = (component: Header, width = 100) =>
  component.render(width).map(stripVTControlCharacters).join("\n");
/** Zero-width color markers, so layout measures exactly as with a real theme. */
const COLOR_CODES = [
  "accent",
  "borderAccent",
  "borderMuted",
  "success",
  "warning",
  "dim",
  "muted",
  "error",
];
const sgr = (color: string) => `\u001b[38;5;${COLOR_CODES.indexOf(color) + 1}m`;
const markedTheme = () => plainTheme((color, value) => `${sgr(color)}${value}\u001b[39m`);
const marked = (color: string, value: string) => `${sgr(color)}${value}\u001b[39m`;
const collapsed = (value: string) => value.replace(/\s+/g, " ");
const WIDTHS = [1, 8, 24, 32, 40, 48, 55, 56, 57, 60, 80, 86, 120, 200];

describe("Axon prompt context", () => {
  for (const mode of ["tui", "rpc", "json", "print"] as const) {
    test(`adds concise Axon directory guidance without replacing the prompt in ${mode} mode`, () => {
      const { handlers } = setup(mode);
      const options = {
        customPrompt: "Custom preamble",
        appendSystemPrompt: "User addendum",
        sections: { existing: "Other extension guidance" } as Record<string, string>,
      };
      const original = structuredClone(options);
      for (const messageType of ["user", "custom"] as const) {
        const event = {
          messageType,
          systemPrompt: "Original prompt",
          systemPromptOptions: options,
        };
        handlers.get("before_agent_start")?.(event, {} as ExtensionContext);
        const guidance = options.sections["axon"] ?? "";
        expect(guidance).toContain("Axon Pi, not Pi directly");
        expect(guidance).toContain(
          "PI_CODING_AGENT_DIR (Axon's shared user-level configuration directory)",
        );
        expect(guidance).toContain("not ~/.pi/agent");
        expect(guidance).toContain("MCP servers in mcp.json");
        expect(guidance).toContain("skills in skills/");
        expect(guidance).toContain("extensions in extensions/");
        expect(guidance).toContain("Project-local configuration still uses .pi/");
        expect(guidance).toContain("name the missing integration");
        expect(guidance).toContain("Axon Hub (/axon-hub, Discover)");
        expect(options).toEqual({
          ...original,
          sections: { ...original.sections, axon: guidance },
        });
        expect(event.systemPrompt).toBe("Original prompt");
        handlers.get("before_agent_start")?.(event, {} as ExtensionContext);
        expect(options.sections["axon"]).toBe(guidance);
      }
    });
  }

  test("adds Safehouse review guidance only when Safehouse enforces the session", () => {
    const previous = process.env["PI_AXON_SAFEHOUSE_OPERATIONS"];
    const guidance = (value: string | undefined) => {
      // Register first: the brokered file tools need a fuller Pi API than this harness provides.
      delete process.env["PI_AXON_SAFEHOUSE_OPERATIONS"];
      const { handlers } = setup("tui");
      if (value !== undefined) process.env["PI_AXON_SAFEHOUSE_OPERATIONS"] = value;
      const options = { sections: {} as Record<string, string> };
      handlers.get("before_agent_start")?.(
        { messageType: "user", systemPrompt: "", systemPromptOptions: options },
        {} as ExtensionContext,
      );
      return options.sections["axon"] ?? "";
    };
    try {
      expect(guidance("1")).toContain("When Safehouse blocks filesystem access");
      expect(guidance("1")).toContain("Do not retry the same path");
      // --no-safehouse and backend-disabled launches never set it.
      expect(guidance(undefined)).not.toContain("Safehouse");
      expect(guidance(undefined)).toContain("Project-local configuration still uses .pi/.");
    } finally {
      if (previous === undefined) delete process.env["PI_AXON_SAFEHOUSE_OPERATIONS"];
      else process.env["PI_AXON_SAFEHOUSE_OPERATIONS"] = previous;
    }
  });
});

test("a missing review listener does not leave the tool waiting", async () => {
  const pi = { events: { emit() {} } } as unknown as ExtensionAPI;
  const ctx = { hasUI: true } as ExtensionContext;
  expect(await reviewAxonSafehouseAccessRequest(pi, crypto.randomUUID(), ctx)).toEqual({
    saved: false,
  });
});

test("an unreviewable extension denial keeps the original error and guides the next step", async () => {
  const { handlers } = setup("print");
  const previous = process.env["PI_AXON_SAFEHOUSE_OPERATIONS"];
  process.env["PI_AXON_SAFEHOUSE_OPERATIONS"] = "1";
  try {
    const content = [{ type: "text", text: "Operation not permitted" }];
    const ctx = { mode: "print", hasUI: false } as ExtensionContext;
    const result = await handlers.get("tool_result")?.({ content, isError: true }, ctx);
    expect(result).toEqual({
      content: [
        ...content,
        { type: "text", text: expect.stringContaining("No access was granted") },
      ],
    });
    expect(await handlers.get("tool_result")?.({ content, isError: false }, ctx)).toBeUndefined();
  } finally {
    if (previous === undefined) delete process.env["PI_AXON_SAFEHOUSE_OPERATIONS"];
    else process.env["PI_AXON_SAFEHOUSE_OPERATIONS"] = previous;
  }
});

describe("Axon resume hint", () => {
  let directory: string;
  let savedIsTTY: PropertyDescriptor | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "axon-resume-"));
    savedIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", {
      value: true,
      configurable: true,
      writable: true,
    });
  });

  afterEach(async () => {
    if (savedIsTTY) Object.defineProperty(process.stdout, "isTTY", savedIsTTY);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
    await rm(directory, { recursive: true, force: true });
  });

  async function quit(options: {
    reason?: string;
    mode?: ExtensionContext["mode"];
    sessionDir?: string;
    sessionFile?: string;
    persisted?: boolean;
  }) {
    const sessionDir = options.sessionDir ?? directory;
    const sessionFile = options.sessionFile ?? join(sessionDir, "session.jsonl");
    if (options.persisted !== false) await Bun.write(sessionFile, "{}\n");
    const { handlers } = setup(options.mode ?? "tui");
    let exitListener: (() => void) | undefined;
    const once = spyOn(process, "once").mockImplementation(((
      name: string,
      listener: () => void,
    ) => {
      if (name === "exit") exitListener = listener;
      return process;
    }) as typeof process.once);
    const write = spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      handlers.get("session_shutdown")?.(
        { type: "session_shutdown", reason: options.reason ?? "quit" },
        {
          mode: options.mode ?? "tui",
          sessionManager: {
            getSessionId: () => "01a21646-816f-73ae-a326-25c78cd14e64",
            getSessionDir: () => sessionDir,
            getSessionFile: () => sessionFile,
          },
        } as unknown as ExtensionContext,
      );
      const isTTY = process.stdout.isTTY;
      exitListener?.();
      return {
        isTTY,
        output: write.mock.calls.map(([chunk]) => stripVTControlCharacters(String(chunk))).join(""),
      };
    } finally {
      once.mockRestore();
      write.mockRestore();
    }
  }

  test("replaces Pi's quit hint with axon pi, omitting the launcher's session directory", async () => {
    process.env["PI_CODING_AGENT_SESSION_DIR"] = directory;
    const result = await quit({});
    expect(result.isTTY).toBe(false);
    expect(result.output).toBe(
      "To resume this session:\naxon pi --session 01a21646-816f-73ae-a326-25c78cd14e64\n",
    );
  });

  test("keeps an explicitly chosen session directory, quoted for the shell", async () => {
    process.env["PI_CODING_AGENT_SESSION_DIR"] = join(directory, "elsewhere");
    const sessionDir = join(directory, "it's mine");
    await mkdir(sessionDir);
    const result = await quit({ sessionDir });
    expect(result.output).toBe(
      `To resume this session:\naxon pi --session-dir '${sessionDir.replace("'", "'\\''")}' --session 01a21646-816f-73ae-a326-25c78cd14e64\n`,
    );
  });

  test("writes a session directory with control characters as ANSI-C escapes", async () => {
    process.env["PI_CODING_AGENT_SESSION_DIR"] = join(directory, "elsewhere");
    const sessionDir = join(directory, "a\tb\\c");
    await mkdir(sessionDir);
    const result = await quit({ sessionDir });
    expect(result.output).toBe(
      `To resume this session:\naxon pi --session-dir $'${join(directory, "a\\x09b\\\\c")}' --session 01a21646-816f-73ae-a326-25c78cd14e64\n`,
    );
  });

  test("names a session file opened from outside the session directory by its path", async () => {
    process.env["PI_CODING_AGENT_SESSION_DIR"] = directory;
    const outside = join(directory, "shared copy");
    await mkdir(outside);
    const sessionFile = join(outside, "session.jsonl");
    const result = await quit({ sessionFile });
    expect(result.output).toBe(`To resume this session:\naxon pi --session '${sessionFile}'\n`);
  });

  test("prints nothing for a session that never reached disk", async () => {
    process.env["PI_CODING_AGENT_SESSION_DIR"] = directory;
    expect((await quit({ persisted: false })).output).toBe("");
  });

  for (const [label, options] of [
    ["session replacement", { reason: "new" }],
    ["reload", { reason: "reload" }],
    ["RPC mode", { mode: "rpc" }],
    ["print mode", { mode: "print" }],
  ] as const) {
    test(`leaves Pi alone on ${label}`, async () => {
      const result = await quit(options);
      expect(result.isTTY).toBe(true);
      expect(result.output).toBe("");
    });
  }

  test("leaves Pi alone when stdout is not a terminal", async () => {
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    expect((await quit({})).output).toBe("");
  });
});

describe("Axon relay error placement", () => {
  function transform(message: unknown) {
    const { handlers } = setup("print");
    return handlers.get("message_end")?.({ message }, {} as ExtensionContext) as
      | { message: Record<string, unknown> }
      | undefined;
  }

  function managedRelay() {
    process.env["PI_AXON_AUTH_RELAY_URL"] = "http://127.0.0.1:12345";
    process.env["PI_AXON_AUTH_RELAY_KEY"] = "test-capability";
    process.env["PI_AXON_RELAY_LOG_FILE"] = "/managed/axon/logs/relay.log";
  }

  for (const errorMessage of [
    "terminated",
    "fetch failed",
    "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
  ]) {
    test(`replaces ${errorMessage.split(".")[0]} in Pi's normal error pipeline`, () => {
      managedRelay();
      const original = {
        role: "assistant",
        provider: "litellm",
        model: "test",
        stopReason: "error",
        errorMessage,
        content: [{ type: "text", text: "partial answer" }],
        usage: { totalTokens: 123 },
      };
      const result = transform(original);
      expect(result?.message).toEqual({ ...original, errorMessage: expect.any(String) });
      expect(result?.message["errorMessage"]).toContain("Connection error:");
      expect(result?.message["errorMessage"]).toContain("/managed/axon/logs/relay.log");
      expect(result?.message["errorMessage"]).not.toContain("verbose:");
      expect(original.errorMessage).toBe(errorMessage);
    });
  }

  test("does not rewrite cancellations, successful messages, unrelated errors or other providers", () => {
    managedRelay();
    const message = {
      role: "assistant",
      provider: "litellm",
      stopReason: "error",
      errorMessage: "terminated",
    };
    for (const change of [
      { stopReason: "aborted" },
      { stopReason: "stop" },
      { role: "user" },
      { provider: "openai" },
      { errorMessage: "Insufficient budget" },
      {
        errorMessage: "The model service rejected this request; your Axon session is still valid.",
      },
    ])
      expect(transform({ ...message, ...change })).toBeUndefined();
    delete process.env["PI_AXON_RELAY_LOG_FILE"];
    expect(transform(message)).toBeUndefined();
    managedRelay();
    delete process.env["PI_AXON_AUTH_RELAY_URL"];
    expect(transform(message)).toBeUndefined();
  });

  test("does not render control characters from a configured diagnostic path", () => {
    managedRelay();
    process.env["PI_AXON_RELAY_LOG_FILE"] = "/tmp/evil\u001b]0;owned\u0007\n/relay.log";
    const result = transform({
      role: "assistant",
      provider: "litellm",
      stopReason: "error",
      errorMessage: "terminated",
    });
    expect(result?.message["errorMessage"]).not.toMatch(/\p{Cc}/u);
  });
});

describe("Axon startup tips", () => {
  test("shows one themed Tips section below shortcuts, outside the branding card", () => {
    process.env["PI_AXON_STARTUP_TIP"] =
      "Use /yolo to toggle approval-free terminal commands.\nOnly when your policy allows it.";
    const component = header(markedTheme());
    const output = text(component);
    expect(output.match(/\[Tips\]/g)).toHaveLength(1);
    expect(output).toContain(
      "[Tips]\n   Use /yolo to toggle approval-free terminal commands.\n   Only when your policy allows it.",
    );
    expect(output.indexOf("[Tips]")).toBeGreaterThan(output.indexOf("/hotkeys"));
    expect(output.indexOf("[Tips]")).toBeGreaterThan(output.indexOf("──╯"));
    expect(component.render(100).join("\n")).toContain(marked("accent", "[Tips]"));
    expect(component.render(100).join("\n")).toContain(
      marked("muted", "Use /yolo to toggle approval-free terminal commands."),
    );
  });

  test("keeps the selected tip through redraws, status updates, expansion, and resizing", () => {
    process.env["PI_AXON_STARTUP_TIP"] = "Use /yolo when your policy allows it.";
    const { setHeader, emitBackup, emitTerminal } = setup();
    const component = setHeader.mock.calls[0]?.[0]?.(
      { requestRender() {} } as unknown as Parameters<HeaderFactory>[0],
      plainTheme(),
    ) as Header;
    process.env["PI_AXON_STARTUP_TIP"] = "A different tip for a later launch.";
    emitBackup("saved");
    emitTerminal("standard");
    for (const expanded of [false, true]) {
      component.setExpanded(expanded);
      component.invalidate();
      for (const width of [40, 60, 100, 200]) {
        const output = collapsed(text(component, width));
        expect(output).toContain("Use /yolo when your policy allows it.");
        expect(output).not.toContain("A different tip");
        expect(output.match(/\[Tips\]/g)).toHaveLength(1);
      }
    }
  });

  test("wraps the full tip to fit narrow terminals without dropping words", () => {
    const tip = "Use /yolo to toggle approval-free terminal commands for this session.";
    process.env["PI_AXON_STARTUP_TIP"] = tip;
    const component = header();
    for (const width of WIDTHS) {
      for (const line of component.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
      if (width >= 24) expect(collapsed(text(component, width))).toContain(tip);
    }
    expect(component.render(0)).toEqual([]);
  });

  test("omits tips when no launcher tip is supplied", () => {
    for (const tip of [undefined, "", "   \n   "]) {
      if (tip === undefined) delete process.env["PI_AXON_STARTUP_TIP"];
      else process.env["PI_AXON_STARTUP_TIP"] = tip;
      expect(text(header())).not.toContain("[Tips]");
    }
  });

  test("does not let tip text inject terminal controls", () => {
    process.env["PI_AXON_STARTUP_TIP"] = "Use /yolo\u001b]0;owned\u0007\nSecond line\t.";
    const output = header(plainTheme()).render(100).join("\n");
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("\u0007");
    expect(output).not.toContain("\t");
    expect(output).toContain("Second line?.");
  });
});

describe("Axon startup header", () => {
  test("frames the neuron logo, launcher version, tagline, and Pi attribution in a card", () => {
    process.env["PI_AXON_CLI_VERSION"] = "0.1.0-dev";
    const lines = text(header()).split("\n");
    expect(lines[0]).toStartWith(" ╭─");
    expect(lines[0]).toEndWith("─╮");
    expect(lines[1]).toContain("◉─╮    Axon by DeputyDev v0.1.0-dev");
    expect(lines[2]).toContain("├─●  TATA 1mg · Your coding workspace");
    expect(lines[3]).toContain("╰─●");
    expect(lines[4]).toStartWith(" ╰─");
    expect(lines[4]).toEndWith(` Powered by Pi v${PI_INSTALL_VERSION} ──╯`);
    expect(lines[4]).not.toContain("DeputyDev");
    const output = text(header());
    expect(output).toContain("escape interrupt");
    expect(output).toContain("ctrl+l models");
    expect(output).toContain("/ commands");
    expect(output).toContain("/hotkeys all shortcuts");
  });

  test("dims the DeputyDev credit beside Axon in both card and compact headers", () => {
    process.env["PI_AXON_CLI_VERSION"] = "0.2.7";
    const component = header(markedTheme());
    for (const width of [40, 100]) {
      const lines = component.render(width);
      const title = lines[width === 100 ? 1 : 0] ?? "";
      expect(title).toContain(marked("accent", "Axon"));
      expect(title).toContain(marked("dim", " by DeputyDev v0.2.7"));
      const output = lines.map(stripVTControlCharacters).join("\n");
      expect(output).toContain(`Powered by Pi v${PI_INSTALL_VERSION}`);
      expect(output.match(/DeputyDev/g)).toHaveLength(1);
    }
  });

  test("keeps the full release title beside both status badges at the standard card width", () => {
    process.env["PI_AXON_CLI_VERSION"] = "0.2.7";
    const component = header(undefined, "ready", undefined, "standard");
    const title = stripVTControlCharacters(component.render(100)[1] ?? "");
    expect(title).toContain("Axon by DeputyDev v0.2.7");
    expect(title).toEndWith("● Backup: on · ● Terminal: standard  │");
  });

  test("caps the card width on wide terminals and aligns hints to it", () => {
    const component = header();
    for (const width of [86, 120, 200]) {
      const lines = component.render(width).map(stripVTControlCharacters);
      for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(85);
      expect(visibleWidth(lines[0] ?? "")).toBe(85);
    }
  });

  test("omits the launcher version when loaded outside Axon", () => {
    const output = text(header());
    expect(output).toContain("Axon by DeputyDev");
    expect(output).not.toContain("DeputyDev v");
    expect(output).toContain(`Powered by Pi v${PI_INSTALL_VERSION}`);
  });

  test("does not render terminal controls or multiline values from version metadata", () => {
    process.env["PI_AXON_CLI_VERSION"] = "1.0\n\u001b]0;untrusted\u0007";
    const output = text(header());
    expect(output).not.toContain("DeputyDev v");
    expect(output).not.toContain("untrusted");
  });

  test("shows the working directory relative to home, keeping its most specific end", () => {
    const project = join(homedir(), "work", "tata-1mg", "deputydev-cli");
    expect(text(header(undefined, undefined, project))).toContain("~/work/tata-1mg/deputydev-cli");
    expect(text(header(undefined, undefined, "/srv/app"))).toContain("/srv/app");
    const deep = join(homedir(), ...Array.from({ length: 12 }, (_, index) => `segment-${index}`));
    const narrow = text(header(undefined, undefined, deep), 60);
    expect(narrow).toContain("…/");
    expect(narrow).toContain("segment-11");
    expect(narrow).not.toContain("segment-0/");
    expect(text(header())).not.toContain("~");
  });

  test("never writes terminal controls from the working directory", () => {
    const output = header(plainTheme(), undefined, "/tmp/evil\u001b]0;owned\u0007\nname")
      .render(100)
      .join("\n");
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("\u0007");
    expect(output).toContain("/tmp/evil?]0;owned??name");
  });

  test("shows concise live backup states beside the wordmark without adding header lines", () => {
    process.env["PI_AXON_CLI_VERSION"] = "0.1.0-dev";
    const { setHeader, emitBackup } = setup();
    const requestRender = mock(() => {});
    const component = setHeader.mock.calls[0]?.[0]?.(
      { requestRender } as unknown as Parameters<HeaderFactory>[0],
      plainTheme(),
    ) as Header;
    const lineCount = component.render(100).length;
    expect(text(component)).not.toContain("Backup:");
    for (const [state, label] of [
      ["checking", "checking…"],
      ["syncing", "syncing…"],
      ["saved", "saved"],
      ["pending", "pending"],
      ["paused", "paused"],
      ["off", "off"],
      ["ready", "on"],
    ]) {
      emitBackup(state);
      expect(component.render(100)[1]).toContain(`Backup: ${label}`);
      expect(component.render(100)).toHaveLength(lineCount);
      expect(text(component)).not.toContain("/axon-backups");
      for (const width of WIDTHS) {
        for (const line of component.render(width))
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
      expect(component.render(40)[0]).toContain(`Backup: ${label}`);
    }
    expect(requestRender).toHaveBeenCalledTimes(7);
    component.dispose?.();
    emitBackup("saved");
    expect(requestRender).toHaveBeenCalledTimes(7);
  });

  test("shows live terminal permissions beside backup and refreshes on mode changes", () => {
    const { setHeader, emitBackup, emitTerminal } = setup();
    emitBackup("saved");
    emitTerminal("standard");
    const requestRender = mock(() => {});
    const component = setHeader.mock.calls[0]?.[0]?.(
      { requestRender } as unknown as Parameters<HeaderFactory>[0],
      markedTheme(),
    ) as Header;
    const lineCount = component.render(100).length;
    expect(stripVTControlCharacters(component.render(100)[1] ?? "")).toContain(
      "● Backup: saved · ● Terminal: standard",
    );
    for (const [state, label, color] of [
      ["yolo", "YOLO", "warning"],
      ["standard", "standard", "success"],
      ["blocked", "blocked (invalid config)", "error"],
    ] as const) {
      emitTerminal(state);
      const row = component.render(100)[1];
      expect(row).toContain(marked(color, label));
      expect(stripVTControlCharacters(row ?? "")).toContain("Backup: saved");
      expect(component.render(100)).toHaveLength(lineCount);
    }
    expect(requestRender).toHaveBeenCalledTimes(3);
    component.dispose?.();
    emitTerminal("yolo");
    expect(requestRender).toHaveBeenCalledTimes(3);
  });

  test("stacks terminal status when both badges cannot fit beside the wordmark", () => {
    process.env["PI_AXON_CLI_VERSION"] = `1.0.0-${"a".repeat(65)}`;
    for (const state of ["standard", "yolo", "blocked"]) {
      const component = header(undefined, "checking", "/srv/app", state);
      for (const expanded of [false, true]) {
        component.setExpanded(expanded);
        for (const width of WIDTHS) {
          for (const line of component.render(width))
            expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
      }
      for (const width of [40, 48, 58, 60, 80]) {
        const output = text(component, width);
        expect(output).toContain("Axon");
        expect(output).toContain("Backup: checking…");
        expect(output).toContain(`Terminal: ${state === "yolo" ? "YOLO" : state}`);
      }
    }
  });

  test("shows Safehouse enabled, a red off warning when unsandboxed, and nothing outside Axon", () => {
    for (const [marker, version, expected] of [
      ["safehouse", "0.2.7", marked("success", "enabled")],
      [undefined, "0.2.7", marked("error", "off (not sandboxed)")],
      ["unexpected", "0.2.7", marked("error", "off (not sandboxed)")],
      [undefined, undefined, undefined],
    ] as const) {
      if (marker === undefined) delete process.env["PI_AXON_SAFEHOUSE"];
      else process.env["PI_AXON_SAFEHOUSE"] = marker;
      if (version === undefined) delete process.env["PI_AXON_CLI_VERSION"];
      else process.env["PI_AXON_CLI_VERSION"] = version;
      const component = header(markedTheme(), "saved", undefined, "standard");
      const rendered = component.render(120).join("\n");
      if (expected === undefined) expect(rendered).not.toContain("Axon Safehouse");
      else expect(rendered).toContain(expected);
    }
  });

  test("keeps the Safehouse off warning visible and within width when space is tight", () => {
    process.env["PI_AXON_CLI_VERSION"] = `1.0.0-${"a".repeat(65)}`;
    const component = header(undefined, "checking", "/srv/app", "yolo");
    for (const expanded of [false, true]) {
      component.setExpanded(expanded);
      for (const width of WIDTHS) {
        for (const line of component.render(width))
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
    for (const width of [48, 60, 80])
      expect(collapsed(text(component, width))).toContain("Axon Safehouse: off (not sandboxed)");
  });

  test("ignores untrusted terminal states and clears status on session shutdown", () => {
    const { setHeader, emitTerminal, handlers } = setup();
    emitTerminal("standard");
    const requestRender = mock(() => {});
    const component = setHeader.mock.calls[0]?.[0]?.(
      { requestRender } as unknown as Parameters<HeaderFactory>[0],
      plainTheme(),
    ) as Header;
    for (const value of ["__proto__", "private-name secret-token", null, { state: "yolo" }])
      emitTerminal(value);
    expect(requestRender).not.toHaveBeenCalled();
    expect(text(component)).toContain("Terminal: standard");
    expect(text(component)).not.toContain("secret-token");
    handlers.get("session_shutdown")?.({}, {} as ExtensionContext);
    expect(text(component)).not.toContain("Terminal:");
  });

  test("right-aligns backup status inside the card and preserves the title", () => {
    process.env["PI_AXON_CLI_VERSION"] = "0.1.0-dev";
    const component = header(undefined, "saved");
    for (const width of [58, 60, 80, 86]) {
      const row = stripVTControlCharacters(component.render(width)[1] ?? "");
      expect(row).toContain("Axon by DeputyDev");
      if (width >= 80) expect(row).toContain("Axon by DeputyDev v0.1.0-dev");
      expect(row).toEndWith("● Backup: saved  │");
      expect(visibleWidth(row)).toBe(width - 1);
    }
    for (const width of [40, 48]) {
      const row = stripVTControlCharacters(component.render(width)[0] ?? "");
      expect(row).toContain("Axon by DeputyDev");
      if (width >= 48) expect(row).toContain("Axon by DeputyDev v0.1.0-dev");
      expect(row).toEndWith("● Backup: saved");
      expect(visibleWidth(row)).toBe(width - 1);
    }
  });

  test("keeps the wordmark and logo intact when a long version competes with backup status", () => {
    process.env["PI_AXON_CLI_VERSION"] = `1.0.0-${"a".repeat(65)}`;
    const component = header(undefined, "checking");
    for (const width of [32, 40, 48, 58, 80, 120]) {
      const row = stripVTControlCharacters(component.render(width)[width > 57 ? 1 : 0] ?? "");
      expect(row).toContain("Axon");
      expect(row).toContain("● Backup: checking…");
      if (width > 57) expect(row).toStartWith(" │  ◉─╮    Axon");
    }
    expect(text(component, 20).split("\n")[0]).toContain("Axon");
    expect(text(component, 20).split("\n")[0]).not.toContain("Backup:");
  });

  test("uses semantic colors for backup activity, success, warnings, and disabled backup", () => {
    const theme = markedTheme();
    for (const [state, label, color, dot] of [
      ["checking", "checking…", "accent", "●"],
      ["syncing", "syncing…", "accent", "●"],
      ["saved", "saved", "success", "●"],
      ["ready", "on", "success", "●"],
      ["pending", "pending", "warning", "●"],
      ["paused", "paused", "warning", "●"],
      ["off", "off", "dim", "○"],
    ] as const) {
      const row = header(theme, state).render(200)[1];
      expect(row).toContain(marked(color, dot));
      expect(row).toContain(marked(color, label));
    }
  });

  test("brands the wordmark and logo with the accent color", () => {
    const output = header(markedTheme()).render(100).join("\n");
    expect(output).toContain(marked("accent", "Axon"));
    expect(output).toContain(marked("accent", "◉"));
    expect(output).toContain(marked("borderAccent", "├─"));
    expect(output).toContain(marked("borderMuted", "│"));
  });

  test("retains early backup updates and ignores untrusted status payloads", () => {
    const { setHeader, emitBackup } = setup();
    emitBackup("pending");
    const requestRender = mock(() => {});
    const component = setHeader.mock.calls[0]?.[0]?.(
      { requestRender } as unknown as Parameters<HeaderFactory>[0],
      plainTheme(),
    ) as Header;
    expect(text(component)).toContain("Backup: pending");
    for (const value of [
      "private-name /private/path secret-token",
      "__proto__",
      null,
      { state: "saved" },
    ])
      emitBackup(value);
    expect(requestRender).not.toHaveBeenCalled();
    expect(text(component)).toContain("Backup: pending");
    expect(text(component)).not.toContain("secret-token");
  });

  test("uses active shortcuts and omits disabled actions", () => {
    getKeybindings().setUserBindings({
      "app.interrupt": "ctrl+x",
      "app.model.select": [],
    });
    const output = text(header());
    expect(output).toContain("ctrl+x interrupt");
    expect(output).not.toContain("escape interrupt");
    expect(output).not.toContain("models");
  });

  test("expands into an aligned shortcut reference with Pi's header expansion contract", () => {
    const component = header();
    expect(text(component)).not.toContain("external editor");
    component.setExpanded(true);
    const expanded = text(component).split("\n");
    expect(collapsed(text(component))).toContain("ctrl+g external editor");
    expect(collapsed(text(component))).toContain("ctrl+c clear / twice to exit");
    expect(collapsed(text(component))).toContain("ctrl+o less");
    const columns = expanded
      .filter((line) => /^ (escape|ctrl\+l|shift\+tab|ctrl\+g) /.test(line))
      .map((line) => line.search(/ {2}\S/) + 2);
    expect(columns).toHaveLength(4);
    expect(new Set(columns).size).toBe(1);
    component.setExpanded(false);
    expect(text(component)).not.toContain("external editor");
    expect(text(component)).toContain("ctrl+o more");
  });

  test("wraps complete shortcut groups instead of clipping later actions", () => {
    const component = header();
    for (const width of [24, 32, 40, 48, 60, 80, 120]) {
      const output = text(component, width);
      for (const label of [
        "escape interrupt",
        "ctrl+l models",
        "/ commands",
        "! shell",
        "ctrl+o more",
        "/hotkeys all shortcuts",
      ]) {
        expect(output).toContain(label);
      }
      for (const line of output.split("\n")) {
        expect(line.trim()).not.toStartWith("·");
        expect(line.trim()).not.toEndWith("·");
      }
    }
    // Card (5) + spacer + two hint rows at the capped card width.
    expect(component.render(100)).toHaveLength(8);
  });

  test("wraps expanded help and adapts to keybinding changes on the same component", () => {
    const component = header();
    component.setExpanded(true);
    const output = collapsed(text(component, 24));
    expect(output).toContain("external editor");
    expect(output).toContain("ctrl+c clear / twice to exit");
    expect(output).toContain("ctrl+v attach files/images");
    getKeybindings().setUserBindings({
      "app.interrupt": "ctrl+shift+x",
      "app.model.select": [],
    });
    component.invalidate();
    expect(collapsed(text(component, 40))).toContain("ctrl+shift+x interrupt");
    expect(text(component, 40)).not.toContain("ctrl+l");
    expect(text(component, 40)).not.toContain("escape");
    component.setExpanded(false);
    expect(text(component, 40)).toContain("ctrl+o more");
  });

  test("falls back to plain stacked lines in narrow terminals and fits every line", () => {
    const component = header(undefined, "syncing", "/srv/app");
    expect(text(component, 57)).not.toContain("◉");
    expect(text(component, 57)).not.toContain("╭");
    expect(text(component, 57)).toContain("Axon");
    expect(text(component, 57)).toContain("TATA 1mg");
    expect(text(component, 58)).toContain("◉");
    for (const expanded of [false, true]) {
      component.setExpanded(expanded);
      for (const width of WIDTHS) {
        for (const line of component.render(width))
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
    expect(component.render(0)).toEqual([]);
  });

  test("rebuilds themed text after invalidation instead of caching styled lines", () => {
    let color = "36";
    const component = header(plainTheme((_role, value) => `\u001b[${color}m${value}\u001b[0m`));
    expect(component.render(100).join("\n")).toContain("\u001b[36mAxon");
    color = "35";
    component.invalidate();
    expect(component.render(100).join("\n")).toContain("\u001b[35mAxon");
  });

  for (const mode of ["rpc", "json", "print"] as const) {
    test(`does not install terminal components in ${mode} mode`, () => {
      expect(setup(mode).setHeader).not.toHaveBeenCalled();
    });
  }

  test("publishes backup and terminal badges as RPC status entries, only on change", () => {
    const { setStatus, emitBackup, emitTerminal } = setup("rpc");
    expect(setStatus).not.toHaveBeenCalled();
    emitBackup("syncing");
    emitTerminal("standard");
    emitBackup("syncing");
    emitTerminal("yolo");
    expect(setStatus.mock.calls).toEqual([
      ["axon-backup", "Backup: syncing…"],
      ["axon-terminal", "Terminal: standard"],
      ["axon-terminal", "Terminal: YOLO"],
    ]);
  });

  test("publishes the Safehouse state as an RPC status entry once, including when off", () => {
    for (const [marker, version, expected] of [
      ["safehouse", "0.2.7", "Axon Safehouse: enabled"],
      [undefined, "0.2.7", "Axon Safehouse: off (not sandboxed)"],
      [undefined, undefined, undefined],
    ] as const) {
      if (marker === undefined) delete process.env["PI_AXON_SAFEHOUSE"];
      else process.env["PI_AXON_SAFEHOUSE"] = marker;
      if (version === undefined) delete process.env["PI_AXON_CLI_VERSION"];
      else process.env["PI_AXON_CLI_VERSION"] = version;
      const { setStatus, emitTerminal } = setup("rpc");
      emitTerminal("standard");
      emitTerminal("yolo");
      const safehouseCalls = setStatus.mock.calls.filter(([key]) => key === "axon-safehouse");
      expect(safehouseCalls).toEqual(expected === undefined ? [] : [["axon-safehouse", expected]]);
    }
  });

  for (const mode of ["tui", "json", "print"] as const) {
    test(`does not publish status entries in ${mode} mode`, () => {
      const { setStatus, emitBackup, emitTerminal } = setup(mode);
      emitBackup("saved");
      emitTerminal("yolo");
      expect(setStatus).not.toHaveBeenCalled();
    });
  }

  test("loads as a standalone extension in the pinned native Pi runtime", async () => {
    const root = resolve(import.meta.dir, "..");
    const home = await mkdtemp(join(tmpdir(), "axon-header-"));
    try {
      const child = Bun.spawn(
        [
          join(root, "node_modules", ".bin", "pi"),
          "--offline",
          "--no-extensions",
          "--extension",
          join(root, "src/harnesses/pi/resources/extensions/axon.ts"),
          "--list-models",
        ],
        {
          cwd: home,
          env: {
            HOME: home,
            PATH: process.env["PATH"] ?? "",
            PI_CODING_AGENT_DIR: join(home, "pi"),
            PI_SKIP_VERSION_CHECK: "1",
            // Pi 1.6+ reports "No models available" on stderr; a dummy key keeps that diagnostic out of the clean-load check.
            ANTHROPIC_API_KEY: "test",
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [exitCode, stderr, stdout] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
        new Response(child.stdout).text(),
      ]);
      expect(exitCode).toBe(0);
      expect(stderr).toBe("");
      expect(stdout.length).toBeGreaterThan(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("Axon header dashboard link", () => {
  const url = "https://axon.example/litellm-admin/ui/";
  const osc = `\u001b]8;;${url}\u001b\\`;
  afterEach(() => resetCapabilitiesCache());

  function dashboardHeader(hyperlinks: boolean) {
    setCapabilities({ ...getCapabilities(), hyperlinks });
    const { setHeader, emitDashboard, handlers } = setup("tui", "/work/project");
    const factory = setHeader.mock.calls[0]?.[0];
    if (!factory) throw new Error("Axon header was not registered");
    const requestRender = mock(() => {});
    const component = factory(
      { requestRender } as unknown as Parameters<HeaderFactory>[0],
      plainTheme(),
    ) as Header;
    return { component, emitDashboard, requestRender, handlers };
  }

  test("appears once the URL is known and disappears with it", () => {
    const { component, emitDashboard, requestRender } = dashboardHeader(true);
    expect(text(component)).not.toContain("LiteLLM");
    emitDashboard(url);
    expect(requestRender).toHaveBeenCalledTimes(1);
    expect(component.render(100).join("\n")).toContain(`${osc}LiteLLM ↗`);
    expect(text(component)).toContain("Your coding workspace");
    emitDashboard(undefined);
    expect(text(component)).not.toContain("LiteLLM");
  });

  test("shows the command where links are not clickable", () => {
    const { component, emitDashboard } = dashboardHeader(false);
    emitDashboard(url);
    expect(component.render(100).join("\n")).not.toContain("\u001b]8;;");
    expect(text(component)).toContain("/axon-litellm");
  });

  test("rejects anything that is not a plain web URL", () => {
    const { component, emitDashboard } = dashboardHeader(true);
    for (const value of [`${url}\u001b\\`, "file:///etc/passwd", "javascript:x", "https://", 1]) {
      emitDashboard(value);
      expect(text(component)).not.toContain("LiteLLM");
    }
  });

  test("never overflows or breaks the card at any width", () => {
    for (const hyperlinks of [true, false]) {
      const { component, emitDashboard } = dashboardHeader(hyperlinks);
      const before = new Map(WIDTHS.map((width) => [width, component.render(width).length]));
      emitDashboard(url);
      for (const width of WIDTHS) {
        const lines = component.render(width);
        expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
        expect(lines).toHaveLength(before.get(width) ?? -1);
      }
    }
  });
});

describe("Axon header daily spend", () => {
  const today = () => new Date().toISOString().slice(0, 10);
  const actualFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = actualFetch;
    resetCapabilitiesCache();
  });

  async function spendHeader(...replies: (() => Response)[]) {
    process.env["PI_AXON_AUTH_RELAY_URL"] = "http://127.0.0.1:4100";
    process.env["PI_AXON_AUTH_RELAY_KEY"] = "capability";
    setCapabilities({ ...getCapabilities(), hyperlinks: true });
    const requests: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      // The Safehouse display shares the relay; only usage requests consume replies.
      if (!String(input).endsWith("/_axon/litellm-usage"))
        return new Response(null, { status: 404 });
      requests.push(String(input));
      return (replies[requests.length - 1] ?? replies.at(-1))?.();
    }) as typeof fetch;
    const { setHeader, emitDashboard, emitAuthChanged, handlers } = setup("tui", "/work/project");
    // A real TUI has children; the Safehouse section mounts beside the header after setup.
    const component = setHeader.mock.calls[0]?.[0]?.(
      { requestRender() {}, children: [] } as unknown as Parameters<HeaderFactory>[0],
      plainTheme(),
    ) as Header;
    await Bun.sleep(5);
    return { component, emitDashboard, emitAuthChanged, handlers, requests };
  }
  const spent =
    (spend: number | null, date = today()) =>
    () =>
      Response.json({ date, spend });

  test("shows today's spend beside the link, and the link alone when narrow", async () => {
    const { component, emitDashboard, requests } = await spendHeader(spent(2.409));
    expect(requests).toEqual(["http://127.0.0.1:4100/_axon/litellm-usage"]);
    expect(text(component)).toContain("$2.41 today");
    emitDashboard("https://axon.example/ui/");
    expect(text(component)).toContain("$2.41 today · LiteLLM ↗");
    expect(text(component, 60)).toContain("LiteLLM ↗");
    expect(text(component, 60)).not.toContain("today");
    for (const width of WIDTHS)
      expect(component.render(width).every((line) => visibleWidth(line) <= width)).toBe(true);
  });

  test("formats zero, tiny, and large amounts", async () => {
    for (const [spend, shown] of [
      [0, "$0.00 today"],
      [0.004, "<$0.01 today"],
      [1234.5, "$1,235 today"],
    ] as const) {
      const { component } = await spendHeader(spent(spend));
      expect(text(component)).toContain(shown);
    }
  });

  test("hides unknown, failed, and previous-day spend", async () => {
    for (const response of [
      spent(null),
      spent(5, "2020-01-01"),
      () => new Response("no", { status: 503 }),
    ]) {
      const { component } = await spendHeader(response);
      expect(text(component)).not.toContain("today");
    }
  });

  test("another account's spend is dropped at once and fetched again", async () => {
    const { component, emitAuthChanged, requests } = await spendHeader(spent(9), spent(1));
    expect(text(component)).toContain("$9.00 today");
    emitAuthChanged({});
    expect(text(component)).not.toContain("$9.00");
    await Bun.sleep(5);
    expect(text(component)).toContain("$1.00 today");
    expect(requests).toHaveLength(2);
  });
});
