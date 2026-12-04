import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createProgramResumeOverrides,
  PROGRAM_RESUME_REMOVALS,
} from "../src/harnesses/pi/program-resume-environment.ts";

const EXTENSION = join(import.meta.dir, "../src/harnesses/pi/resources/extensions/axon.ts");
const SESSION_ID = "01a21646-816f-73ae-a326-25c78cd14e64";
const TOKEN = "terminal-token";
const PROGRAM = "/Users/someone/.axon/bin/axon";

describe("program resume environment", () => {
  const options = { interactive: true, userArguments: [], program: PROGRAM, pid: 4242 };

  test("hands the terminal's token to the axon extension, never to Pi", () => {
    expect(createProgramResumeOverrides({ OSC7577_TOKEN: TOKEN }, options)).toEqual({
      ...PROGRAM_RESUME_REMOVALS,
      OSC7577_TOKEN: undefined,
      PI_AXON_RESUME_TOKEN: TOKEN,
      PI_AXON_RESUME_PROGRAM: PROGRAM,
      PI_AXON_RESUME_PID: "4242",
    });
  });

  for (const [label, environment, overrides] of [
    ["without a terminal token", {}, {}],
    ["with an empty token", { OSC7577_TOKEN: "" }, {}],
    ["for non-interactive launches", { OSC7577_TOKEN: TOKEN }, { interactive: false }],
    ["without a program to resume", { OSC7577_TOKEN: TOKEN }, { program: undefined }],
    ["with a restriction flag", { OSC7577_TOKEN: TOKEN }, { userArguments: ["-t", "read"] }],
    [
      "with a restriction flag in --flag=value form",
      { OSC7577_TOKEN: TOKEN },
      { userArguments: ["--tools=read"] },
    ],
  ] as const) {
    test(`removes every resume variable ${label}`, () => {
      expect(
        createProgramResumeOverrides(
          { ...environment, PI_AXON_RESUME_TOKEN: "inherited" },
          { ...options, ...overrides },
        ),
      ).toEqual(PROGRAM_RESUME_REMOVALS);
    });
  }

  test("ignores restriction-looking messages after --", () => {
    const overrides = createProgramResumeOverrides(
      { OSC7577_TOKEN: TOKEN },
      { ...options, userArguments: ["--", "-t"] },
    );
    expect(overrides["PI_AXON_RESUME_TOKEN"]).toBe(TOKEN);
  });
});

interface Report {
  pid: string;
  time: string;
  argv?: string[];
  cwd?: string;
  clear?: boolean;
}

/** Decode OSC 7577 reports and check each one is signed with the terminal's token. */
function reports(output: string): Report[] {
  const start = "\u001b]7577;";
  const end = "\u001b\\";
  const payloads = output
    .split(start)
    .slice(1)
    .map((chunk) => chunk.slice(0, chunk.indexOf(end)));
  return payloads.map((payload) => {
    const macIndex = payload.lastIndexOf(":mac=");
    const body = payload.slice(0, macIndex);
    const mac = payload.slice(macIndex + 5);
    expect(mac).toBe(createHash("sha256").update(`${body}:${TOKEN}`, "utf8").digest("hex"));
    const fields = Object.fromEntries(
      // Base64 values end in "=" padding, so split each pair at its first "=" only.
      body
        .split(":")
        .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]),
    );
    const decode = (value: string) => Buffer.from(value, "base64").toString("utf8");
    return {
      pid: fields["pid"] ?? "",
      time: fields["time"] ?? "",
      ...(fields["argv"] === undefined ? {} : { argv: fields["argv"].split(",").map(decode) }),
      ...(fields["cwd"] === undefined ? {} : { cwd: decode(fields["cwd"]) }),
      ...(fields["clear"] === "1" ? { clear: true } : {}),
    };
  });
}

describe("axon extension program resume", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "axon-program-resume-"));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  /**
   * Run the extension in its own process: it registers process-wide signal and exit listeners.
   * `steps` drive it; each is one of the events below.
   */
  async function run(
    steps: string[],
    environment: Record<string, string> = {},
    sessionFile = join(directory, "sessions", "session.jsonl"),
  ) {
    const sessionDir = join(directory, "sessions");
    const outputFile = join(directory, "output.json");
    const script = join(directory, "drive.ts");
    await Bun.write(
      script,
      `
// The exit listener must write synchronously; everything else uses Bun's file API.
import { writeFileSync } from "node:fs";
const written: string[] = [];
process.stdout.write = ((chunk: unknown) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
const { default: axonExtension } = await import(${JSON.stringify(EXTENSION)});
const leaked = ["PI_AXON_RESUME_TOKEN", "PI_AXON_RESUME_PROGRAM", "PI_AXON_RESUME_PID"].filter((name) => name in process.env);
process.on("exit", () => writeFileSync(${JSON.stringify(outputFile)}, JSON.stringify({ written: written.join(""), leaked })));
const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
axonExtension({
  events: { on: () => () => {} },
  on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { handlers.set(name, handler); return () => {}; },
  registerProvider() {}, registerEntryRenderer() {}, registerCommand() {},
});
const sessionManager = {
  getSessionId: () => ${JSON.stringify(SESSION_ID)},
  getSessionDir: () => ${JSON.stringify(sessionDir)},
  getSessionFile: () => ${JSON.stringify(sessionFile)},
  getCwd: () => ${JSON.stringify(directory)},
};
const ctx = { mode: "tui", cwd: ${JSON.stringify(directory)}, hasUI: true, sessionManager, ui: { setHeader() {}, setStatus() {} } };
for (const step of ${JSON.stringify(steps)}) {
  if (step === "start") handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
  else if (step === "persist") await Bun.write(${JSON.stringify(sessionFile)}, "{}\\n");
  else if (step === "message") handlers.get("message_start")?.({ type: "message_start" }, ctx);
  else if (step === "settled") handlers.get("agent_settled")?.({ type: "agent_settled" }, ctx);
  else if (step === "continue") process.emit("SIGCONT");
  else if (step === "hangup") process.emit("SIGHUP");
  else if (step === "quit") handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx);
}
process.exit(0);
`,
    );
    const subprocess = Bun.spawn([process.execPath, script], {
      cwd: directory,
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: directory,
        PI_CODING_AGENT_SESSION_DIR: sessionDir,
        PI_AXON_RESUME_TOKEN: TOKEN,
        PI_AXON_RESUME_PROGRAM: PROGRAM,
        PI_AXON_RESUME_PID: "4242",
        ...environment,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, exitCode] = await Promise.all([
      new Response(subprocess.stderr).text(),
      subprocess.exited,
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    const result = (await Bun.file(outputFile).json()) as { written: string; leaked: string[] };
    return { reports: reports(result.written), leaked: result.leaked };
  }

  const resume = { argv: [PROGRAM, "pi", "--session", SESSION_ID], pid: "4242" };

  test("takes its variables out of the environment as it loads", async () => {
    expect((await run([])).leaked).toEqual([]);
  });

  test("reports axon pi once the session reaches disk, and clears it when the user quits", async () => {
    const result = await run(["start", "message", "persist", "message", "settled", "quit"]);
    expect(result.reports).toEqual([
      { ...resume, time: expect.any(String), cwd: directory },
      { pid: "4242", time: expect.any(String), clear: true },
    ]);
  });

  test("reports a resumed session at start and repeats it after Ctrl+Z", async () => {
    const result = await run(["persist", "start", "message", "continue"]);
    expect(result.reports).toEqual([
      { ...resume, time: expect.any(String), cwd: directory },
      { ...resume, time: expect.any(String), cwd: directory },
    ]);
  });

  test("keeps the command when the terminal ends Pi", async () => {
    const result = await run(["persist", "start", "hangup", "quit"]);
    expect(result.reports).toEqual([{ ...resume, time: expect.any(String), cwd: directory }]);
  });

  test("names a session directory other than the launcher's", async () => {
    const result = await run(["persist", "start"], {
      PI_CODING_AGENT_SESSION_DIR: join(directory, "elsewhere"),
    });
    expect(result.reports[0]?.argv).toEqual([
      PROGRAM,
      "pi",
      "--session-dir",
      join(directory, "sessions"),
      "--session",
      SESSION_ID,
    ]);
  });

  test("names a session file opened from outside the session directory by its path", async () => {
    const sessionFile = join(directory, "elsewhere", "session.jsonl");
    const result = await run(["persist", "start"], {}, sessionFile);
    expect(result.reports[0]?.argv).toEqual([PROGRAM, "pi", "--session", sessionFile]);
  });

  test("reports nothing without a token", async () => {
    const result = await run(["persist", "start", "message", "quit"], { PI_AXON_RESUME_TOKEN: "" });
    expect(result.reports).toEqual([]);
  });
});
