import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { runCustomRun, runCustomRunManagement } from "../src/cli/commands/custom-run.ts";
import {
  type RunRecord,
  readRunRecord,
  readRunResult,
  writeRunRecord,
  writeRunResult,
} from "../src/cli/commands/custom-run-registry.ts";
import {
  agentDraft,
  definitionReferences,
  type SavedAgent,
  validateDelegation,
  writeAgentFile,
} from "../src/harnesses/pi/resources/extensions/custom-agents.ts";
import customWorkflows, {
  type CustomWorkflow,
  compileWorkflow,
  definitionsDigest,
  describeWorkflow,
  loadWorkflowTree,
  parseWorkflow,
  resolveWorkflowInputs,
  workflowRequirements,
} from "../src/harnesses/pi/resources/extensions/custom-workflows.ts";
import {
  runStepCommand,
  stepCommandEnvironment,
  workflowFunctions,
} from "../src/harnesses/pi/resources/extensions/subagent-provider.ts";
import type { AxonPaths } from "../src/product/paths.ts";

let directory: string;
let previousAgentDirectory: string | undefined;
const agent = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: ${name} specialist.\ntools: [read, grep]\n${extra}---\n\nDo ${name} work.\n`;

beforeAll(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "axon-workflow-steps-")));
  previousAgentDirectory = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = join(directory, "agent");
  for (const name of ["reviewer", "synth"]) await writeAgentFile(name, agent(name));
  await writeAgentFile("lead", agent("lead", "delegates: [reviewer]\n"));
});
afterAll(async () => {
  if (previousAgentDirectory === undefined) delete process.env["PI_CODING_AGENT_DIR"];
  else process.env["PI_CODING_AGENT_DIR"] = previousAgentDirectory;
  await rm(directory, { recursive: true, force: true });
});

const full = {
  schemaVersion: 2,
  name: "release-check",
  description: "Check, ask, review and summarize.",
  inputs: {
    ticket: { type: "string", required: true },
    strict: { type: "boolean", default: false },
  },
  stages: [
    {
      mode: "sequential",
      steps: [
        {
          type: "script",
          id: "tests",
          command: ["npm", "test", { $input: "ticket" }],
          timeoutMs: 60000,
        },
      ],
    },
    {
      mode: "sequential",
      when: { step: "tests", path: "exitCode", equals: 0 },
      steps: [{ type: "approval", id: "ship-it", prompt: "Ship {it}?" }],
    },
    {
      mode: "parallel",
      steps: [
        { id: "review", agent: "reviewer", task: "Review `quotes` ${notCode}" },
        {
          type: "tool",
          id: "peek",
          tool: "read",
          arguments: { path: { $step: "tests", path: "stdout" } },
          onFailure: "continue",
        },
      ],
    },
    {
      mode: "sequential",
      when: { input: "strict", equals: true },
      steps: [
        { type: "input", id: "mode", prompt: "Mode?", kind: "choice", choices: ["fast", "full"] },
      ],
    },
    {
      mode: "sequential",
      steps: [{ type: "transform", id: "bundle", operation: "collect", from: ["review", "peek"] }],
    },
    { mode: "sequential", steps: [{ id: "final", agent: "synth", task: "Summarize everything." }] },
  ],
};

function workflow(value: unknown, name = "release-check"): CustomWorkflow {
  return parseWorkflow(JSON.stringify(value), name);
}

describe("schema version 2", () => {
  test("accepts every step type, conditions and declared inputs", () => {
    const parsed = workflow(full);
    const requirements = workflowRequirements(parsed);
    expect(requirements.hostSteps.map((step) => step.id)).toEqual(["tests", "peek"]);
    expect(requirements.hostSteps[0]?.summary).toBe("npm test <input:ticket>");
    expect(requirements.approvals).toEqual(["ship-it"]);
    expect(requirements.questions).toEqual([{ id: "mode", kind: "choice", prompt: "Mode?" }]);
    const description = describeWorkflow(parsed, []);
    expect(description).toContain("command on this machine (no shell): npm test <input:ticket>");
    expect(description).toContain("only if step tests.exitCode equals 0");
    expect(description).toContain("ticket (string, required)");
  });

  test.each([
    [
      "a later step reference",
      (value: any) => {
        value.stages[0].steps[0].command[2] = { $step: "final" };
      },
    ],
    [
      "an undeclared input",
      (value: any) => {
        value.stages[0].steps[0].command[2] = { $input: "nope" };
      },
    ],
    [
      "a shell string instead of argv",
      (value: any) => {
        value.stages[0].steps[0].command = "npm test && rm -rf /";
      },
    ],
    [
      "a referenced executable",
      (value: any) => {
        value.stages[0].steps[0].command[0] = { $input: "ticket" };
      },
    ],
    [
      "an approval in a parallel stage",
      (value: any) => {
        value.stages[2].steps[1] = { type: "approval", id: "late", prompt: "ok?" };
      },
    ],
    [
      "a reserved tool",
      (value: any) => {
        value.stages[2].steps[1] = { type: "tool", id: "nest", tool: "subagents_run" };
      },
    ],
    [
      "a duplicate step id",
      (value: any) => {
        value.stages[5].steps[0].id = "tests";
      },
    ],
    [
      "a step without an id",
      (value: any) => {
        delete value.stages[5].steps[0].id;
      },
    ],
    [
      "extra executable fields",
      (value: any) => {
        value.stages[5].steps[0].script = "evil()";
      },
    ],
    [
      "a condition on a later step",
      (value: any) => {
        value.stages[1].when = { step: "final", exists: true };
      },
    ],
    [
      "a condition with two tests",
      (value: any) => {
        value.stages[1].when = { step: "tests", exists: true, equals: 1 };
      },
    ],
    [
      "a choice question without choices",
      (value: any) => {
        delete value.stages[3].steps[0].choices;
      },
    ],
    [
      "a mistyped input default",
      (value: any) => {
        value.inputs.strict.default = "no";
      },
    ],
    [
      "a self-referencing workflow",
      (value: any) => {
        value.stages[5].steps[0] = { type: "workflow", id: "again", workflow: "release-check" };
      },
    ],
    [
      "a timeout out of range",
      (value: any) => {
        value.stages[0].steps[0].timeoutMs = 10;
      },
    ],
  ])("rejects %s", (_label, mutate) => {
    const value = structuredClone(full);
    mutate(value);
    expect(() => workflow(value)).toThrow();
  });
});

type Stubs = {
  commands: unknown[];
  agents: { prompt: string; options: Record<string, unknown> }[];
  tools: unknown[];
  approvals: unknown[];
  approval?: "approved" | "rejected";
};

/** Execute compiled source with stand-ins for the engine globals. */
async function execute(source: string, args: unknown, stubs: Stubs): Promise<any> {
  const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
    ...names: string[]
  ) => (...values: unknown[]) => Promise<unknown>;
  const run = new AsyncFunction(
    "args",
    "agent",
    "parallel",
    "phase",
    "prompt",
    "tools",
    "axonCommand",
    "axonApproval",
    "axonInput",
    source,
  );
  return run(
    args,
    async (prompt: string, options: Record<string, unknown>) => {
      stubs.agents.push({ prompt, options });
      return `${options["axonAgent"]}-done`;
    },
    async (_name: string, tasks: Record<string, () => Promise<unknown>>) =>
      Object.fromEntries(
        await Promise.all(Object.entries(tasks).map(async ([key, task]) => [key, await task()])),
      ),
    () => undefined,
    (template: string, values: Record<string, unknown>) => `${template}\n${JSON.stringify(values)}`,
    {
      read: async (value: unknown) => {
        stubs.tools.push(value);
        return "file text";
      },
    },
    async (value: { command: string[] }) => {
      stubs.commands.push(value.command);
      return { exitCode: 0, stdout: "notes.txt", stderr: "" };
    },
    async (value: unknown) => {
      stubs.approvals.push(value);
      return { decision: stubs.approval ?? "approved" };
    },
    async () => {
      throw new Error("questions must be answered");
    },
  );
}

describe("compiled saved steps", () => {
  test("passes data as argv/JSON values, honours conditions, and gates on approval", async () => {
    const parsed = workflow(full);
    const source = compileWorkflow(
      parsed,
      [
        agentDraft({ name: "reviewer", content: agent("reviewer") } as SavedAgent),
        agentDraft({ name: "synth", content: agent("synth") } as SavedAgent),
      ],
      {
        outputSchema: {
          type: "object",
          properties: { summary: { type: "string" } },
          required: ["summary"],
        },
        agentOverrides: { reviewer: { model: "p/m", thinking: "low", tools: ["read"] } },
        hasContext: true,
      },
    );
    // User text is embedded only as JSON string literals, never template or code.
    expect(source).toContain(JSON.stringify("Review `quotes` ${notCode}"));
    const stubs: Stubs = { commands: [], agents: [], tools: [], approvals: [] };
    const result = await execute(
      source,
      {
        task: "Release 7; rm -rf /",
        inputs: { ticket: "T-1 $(boom)", strict: false },
        context: [{ path: "a.md", content: "A" }],
      },
      stubs,
    );
    // Input values stay single argv entries; nothing is interpolated into a shell.
    expect(stubs.commands).toEqual([["npm", "test", "T-1 $(boom)"]]);
    expect(stubs.tools).toEqual([{ path: "notes.txt" }]);
    expect(stubs.approvals).toHaveLength(1);
    expect(result.skipped).toEqual(["stage-4"]);
    expect(result.declined).toBeNull();
    expect(result.results.bundle).toEqual({ review: "reviewer-done", peek: "file text" });
    expect(result.results.final).toBe("synth-done");
    const reviewer = stubs.agents.find((call) => call.options["axonAgent"] === "reviewer");
    expect(reviewer?.options).toMatchObject({
      axonModel: "p/m",
      axonThinking: "low",
      tools: ["!*", "read"],
    });
    expect(reviewer?.options["outputSchema"]).toBeUndefined();
    const final = stubs.agents.find((call) => call.options["axonAgent"] === "synth");
    expect(final?.options["outputSchema"]).toMatchObject({ required: ["summary"] });
    expect(final?.prompt).toContain('"context":[{"path":"a.md","content":"A"}]');
    expect(final?.prompt).toContain('"inputs":{"ticket":"T-1 $(boom)","strict":false}');

    const declined: Stubs = {
      commands: [],
      agents: [],
      tools: [],
      approvals: [],
      approval: "rejected",
    };
    const stopped = await execute(
      source,
      { task: "x", inputs: { ticket: "T", strict: false } },
      declined,
    );
    expect(stopped.declined).toBe("ship-it");
    expect(declined.agents).toHaveLength(0);
  });

  test("questions use supplied answers and nested workflows expand inline with cycle limits", async () => {
    await writeAgentFile(
      "inner-check",
      JSON.stringify({
        schemaVersion: 1,
        name: "inner-check",
        description: "Inner.",
        stages: [{ mode: "sequential", steps: [{ agent: "reviewer", task: "Inner review" }] }],
      }),
      undefined,
      "custom-workflows",
    );
    const outer = workflow(
      {
        schemaVersion: 2,
        name: "outer",
        description: "Outer.",
        stages: [
          {
            mode: "sequential",
            steps: [{ type: "input", id: "mode", prompt: "Mode?", kind: "text" }],
          },
          {
            mode: "sequential",
            steps: [
              { type: "workflow", id: "inner", workflow: "inner-check", task: "Nested task" },
            ],
          },
        ],
      },
      "outer",
    );
    const tree = await loadWorkflowTree(outer);
    const source = compileWorkflow(
      outer,
      [agentDraft({ name: "reviewer", content: agent("reviewer") } as SavedAgent)],
      { workflows: tree },
    );
    const stubs: Stubs = { commands: [], agents: [], tools: [], approvals: [] };
    const result = await execute(
      source,
      { task: "Outer task", inputs: {}, answers: { mode: "full" } },
      stubs,
    );
    expect(result.results.mode).toBe("full");
    expect(result.results.inner).toEqual({ "stage-1": "reviewer-done" });
    expect(stubs.agents[0]?.prompt).toContain('"task":"Nested task"');

    await writeAgentFile(
      "loop-a",
      JSON.stringify({
        schemaVersion: 2,
        name: "loop-a",
        description: "A.",
        stages: [
          { mode: "sequential", steps: [{ type: "workflow", id: "b", workflow: "loop-b" }] },
        ],
      }),
      undefined,
      "custom-workflows",
    );
    await writeAgentFile(
      "loop-b",
      JSON.stringify({
        schemaVersion: 2,
        name: "loop-b",
        description: "B.",
        stages: [
          { mode: "sequential", steps: [{ type: "workflow", id: "a", workflow: "loop-a" }] },
        ],
      }),
      undefined,
      "custom-workflows",
    );
    await expect(
      loadWorkflowTree(
        workflow(
          JSON.parse(await readFile(join(directory, "agent/custom-workflows/loop-a.json"), "utf8")),
          "loop-a",
        ),
      ),
    ).rejects.toThrow("cycle");
    expect((await definitionReferences("inner-check", "custom-workflows")).workflows).toEqual([]);
  });

  test("output schemas need a final synthesis step and unknown agents fail compilation", () => {
    const parallelEnd = workflow(
      {
        schemaVersion: 2,
        name: "fan",
        description: "Fan out.",
        stages: [
          {
            mode: "parallel",
            steps: [
              { id: "a", agent: "reviewer", task: "A" },
              { id: "b", agent: "reviewer", task: "B" },
            ],
          },
        ],
      },
      "fan",
    );
    const agents = [agentDraft({ name: "reviewer", content: agent("reviewer") } as SavedAgent)];
    expect(() =>
      compileWorkflow(parallelEnd, agents, { outputSchema: { type: "object" } }),
    ).toThrow("final synthesis");
    expect(() => compileWorkflow(parallelEnd, [])).toThrow("missing");
  });
});

describe("launch inputs", () => {
  const parsed = () => workflow(full);
  test("apply defaults, require declared inputs, and validate types", () => {
    expect(
      resolveWorkflowInputs(parsed(), new Map(), { ticket: "T" }, { allowAnswers: false }),
    ).toEqual({ inputs: { ticket: "T", strict: false }, answers: {} });
    expect(() => resolveWorkflowInputs(parsed(), new Map(), {}, { allowAnswers: false })).toThrow(
      "ticket is required",
    );
    expect(() =>
      resolveWorkflowInputs(parsed(), new Map(), { ticket: 4 }, { allowAnswers: false }),
    ).toThrow("string");
    expect(() =>
      resolveWorkflowInputs(
        parsed(),
        new Map(),
        { ticket: "T", other: 1 },
        { allowAnswers: false },
      ),
    ).toThrow("Unknown");
  });
  test("only the user answers questions, and only with listed choices", () => {
    expect(() =>
      resolveWorkflowInputs(
        parsed(),
        new Map(),
        { ticket: "T", mode: "fast" },
        { allowAnswers: false },
      ),
    ).toThrow("answered by the user");
    expect(
      resolveWorkflowInputs(
        parsed(),
        new Map(),
        { ticket: "T", mode: "fast" },
        { allowAnswers: true },
      ).answers,
    ).toEqual({ mode: "fast" });
    expect(() =>
      resolveWorkflowInputs(
        parsed(),
        new Map(),
        { ticket: "T", mode: "warp" },
        { allowAnswers: true },
      ),
    ).toThrow("valid choice");
  });
});

describe("nested delegation definitions", () => {
  test("delegates are saved agents, never nested-control tool names, and form a bounded acyclic graph", async () => {
    expect(
      agentDraft({ name: "lead", content: agent("lead", "delegates: [reviewer]\n") } as SavedAgent)
        .delegates,
    ).toEqual(["reviewer"]);
    expect(() =>
      agentDraft({
        name: "lead",
        content: agent("lead").replace("[read, grep]", "[read, agent]"),
      } as SavedAgent),
    ).toThrow("delegates");
    expect(() =>
      agentDraft({ name: "lead", content: agent("lead", "delegates: [lead]\n") } as SavedAgent),
    ).toThrow("other saved agent");
    await validateDelegation(
      agentDraft({ name: "lead", content: agent("lead", "delegates: [reviewer]\n") } as SavedAgent),
    );
    await writeAgentFile("ping", agent("ping", "delegates: [pong]\n"));
    await writeAgentFile("pong", agent("pong", "delegates: [ping]\n"));
    await expect(
      validateDelegation(
        agentDraft({ name: "ping", content: agent("ping", "delegates: [pong]\n") } as SavedAgent),
      ),
    ).rejects.toThrow("cycle");
    await expect(
      validateDelegation(
        agentDraft({ name: "solo", content: agent("solo", "delegates: [ghost]\n") } as SavedAgent),
      ),
    ).rejects.toThrow("missing");
    expect((await definitionReferences("reviewer", "agents")).agents).toContain("lead");
  });

  test("definition digests change when anything a run expands changes", async () => {
    const before = await definitionsDigest("agent", "lead");
    await writeAgentFile(
      "reviewer",
      agent("reviewer").replace("Do reviewer work.", "Do careful review work."),
      await (await import("../src/harnesses/pi/resources/extensions/custom-agents.ts")).readAgent(
        "reviewer",
      ),
    );
    expect(await definitionsDigest("agent", "lead")).not.toBe(before);
  });
});

describe("host step functions", () => {
  const bus: { name: string; value: any }[] = [];
  const functions = workflowFunctions({
    events: { emit: (name: string, value: unknown) => bus.push({ name, value }) },
  } as unknown as ExtensionAPI);
  const run = (sessionId = "headless") => ({
    run: { cwd: directory, sessionId, signal: new AbortController().signal },
  });
  const uiKey = Symbol.for("axon.workflow-session-ui");
  const sessions = (globalThis as unknown as Record<symbol, Map<string, unknown>>)[uiKey] as Map<
    string,
    unknown
  >;

  test("commands run without a shell, scrub credentials, bound output and time out", async () => {
    const previous = process.env["LITELLM_API_KEY"];
    process.env["LITELLM_API_KEY"] = "secret";
    try {
      const result = await runStepCommand(
        [
          process.execPath,
          "-e",
          "process.stdout.write(String(process.argv.at(-1)) + ':' + (process.env.LITELLM_API_KEY ?? 'none'))",
          "$(whoami); echo hi",
        ],
        directory,
        10000,
        new AbortController().signal,
      );
      expect(result).toMatchObject({
        exitCode: 0,
        stdout: "$(whoami); echo hi:none",
        timedOut: false,
      });
    } finally {
      if (previous === undefined) delete process.env["LITELLM_API_KEY"];
      else process.env["LITELLM_API_KEY"] = previous;
    }
    expect(
      stepCommandEnvironment({ PI_AXON_AUTH_RELAY_KEY: "k", GITHUB_TOKEN: "t", PATH: "/bin" }),
    ).toEqual({ PATH: "/bin" });
    const slow = await runStepCommand(
      [process.execPath, "-e", "setTimeout(() => {}, 10000)"],
      directory,
      1000,
      new AbortController().signal,
    );
    expect(slow).toMatchObject({ timedOut: true });
    const missing = await runStepCommand(
      ["definitely-not-a-command-axon"],
      directory,
      1000,
      new AbortController().signal,
    );
    expect(missing["exitCode"]).toBe(127);
  });

  test("terminal policy blocks or demands approval, and missing people fail closed", async () => {
    const previous = {
      blocked: process.env["PI_TERMINAL_BLOCKED_COMMANDS"],
      approval: process.env["PI_TERMINAL_REQUIRE_APPROVAL_COMMANDS"],
      managed: process.env["PI_TERMINAL_MANAGED_CONFIG"],
    };
    // Local lists apply only without a launcher-managed policy (as when tests run inside Axon).
    delete process.env["PI_TERMINAL_MANAGED_CONFIG"];
    process.env["PI_TERMINAL_BLOCKED_COMMANDS"] = JSON.stringify(["rm"]);
    process.env["PI_TERMINAL_REQUIRE_APPROVAL_COMMANDS"] = JSON.stringify(["touch"]);
    try {
      await expect(
        functions.axonCommand.run({ step: "s", command: ["rm", "-rf", "x"] }, run()),
      ).rejects.toThrow("blocked");
      await expect(
        functions.axonCommand.run({ step: "s", command: ["touch", "x"] }, run()),
      ).rejects.toThrow("unavailable");
      expect(bus.at(-1)).toEqual({
        name: "axon:workflow-approval-blocked",
        value: { sessionId: "headless" },
      });
      sessions.set("interactive", { confirm: async () => true });
      const approved = await functions.axonCommand.run(
        { step: "s", command: ["touch", join(directory, "touched")] },
        run("interactive"),
      );
      expect(approved["exitCode"]).toBe(0);
    } finally {
      for (const [key, value] of [
        ["PI_TERMINAL_BLOCKED_COMMANDS", previous.blocked],
        ["PI_TERMINAL_REQUIRE_APPROVAL_COMMANDS", previous.approval],
        ["PI_TERMINAL_MANAGED_CONFIG", previous.managed],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    await expect(
      functions.axonApproval.run({ step: "gate", prompt: "Ship?" }, run()),
    ).rejects.toThrow("interactive");
    await expect(
      functions.axonInput.run({ step: "q", prompt: "Q?", kind: "text" }, run()),
    ).rejects.toThrow("--input-json");
    sessions.set("interactive", {
      confirm: async () => false,
      select: async () => "b",
      editor: async () => '{"a":1}',
    });
    expect(
      await functions.axonApproval.run({ step: "gate", prompt: "Ship?" }, run("interactive")),
    ).toEqual({ decision: "rejected" });
    expect(
      await functions.axonInput.run(
        { step: "q", prompt: "Q?", kind: "choice", choices: ["a", "b"] },
        run("interactive"),
      ),
    ).toEqual({ value: "b" });
    expect(
      await functions.axonInput.run({ step: "q", prompt: "Q?", kind: "json" }, run("interactive")),
    ).toEqual({ value: { a: 1 } });
    sessions.delete("interactive");
  });
});

describe("custom_workflow host-step confirmation", () => {
  test("model-initiated runs need a person; user-confirmed command launches pass once", async () => {
    await writeAgentFile(
      "checked",
      JSON.stringify({
        schemaVersion: 2,
        name: "checked",
        description: "Run checks.",
        inputs: { target: { type: "string", required: true } },
        stages: [
          { mode: "sequential", steps: [{ type: "script", id: "check", command: ["true"] }] },
          { mode: "sequential", steps: [{ id: "final", agent: "reviewer", task: "Report." }] },
        ],
      }),
      undefined,
      "custom-workflows",
    );
    const tools = new Map<string, any>();
    const handlers = new Map<
      string,
      (args: string, ctx: ExtensionCommandContext) => Promise<void>
    >();
    const sent: string[] = [];
    const pi = {
      registerCommand: (name: string, options: { handler: any }) =>
        handlers.set(name, options.handler),
      registerTool: (tool: any) => tools.set(tool.name, tool),
      on: () => {},
      getCommands: () => [],
      sendUserMessage: (message: string) => sent.push(message),
      events: {
        on: () => () => {},
        emit: (name: string, value: any) => {
          if (name === "axon:workflow-runtime-status") value.respond(true);
        },
      },
    } as unknown as ExtensionAPI;
    await customWorkflows(pi);
    const launches: any[] = [];
    let confirmations = 0;
    const context = (hasUI: boolean, confirm: boolean) => ({
      hasUI,
      sessionManager: { getSessionId: () => "session" },
      ui: {
        confirm: async () => {
          confirmations += 1;
          return confirm;
        },
        input: async () => "src",
        editor: async () => "Check it",
        notify: () => {},
      },
      isIdle: () => true,
      hasPendingMessages: () => false,
      executeTool: async (name: string, input: unknown) => {
        launches.push({ name, input });
        return {
          isError: false,
          result: { content: [{ type: "text", text: "started" }], details: { runId: "r" } },
        };
      },
    });
    const tool = tools.get("custom_workflow");
    const request = { action: "run", name: "checked", task: "Check it", inputs: { target: "src" } };
    await expect(
      tool.execute("id", request, undefined, undefined, context(false, true)),
    ).rejects.toThrow("interactive session");
    const declined = await tool.execute("id", request, undefined, undefined, context(true, false));
    expect(declined.details).toEqual({ declined: true });
    await expect(
      tool.execute(
        "id",
        { ...request, inputs: { target: "src", check: "x" } },
        undefined,
        undefined,
        context(true, true),
      ),
    ).rejects.toThrow();
    await tool.execute("id", request, undefined, undefined, context(true, true));
    expect(launches.at(-1)?.input.args).toEqual({ task: "Check it", inputs: { target: "src" } });
    expect(launches.at(-1)?.input.script).toContain(
      'axonCommand({ step: "check", command: ["true"]',
    );

    // The interactive command confirms once, and the following tool call reuses that decision.
    confirmations = 0;
    await handlers.get("custom-workflow")!(
      "run checked Check it",
      context(true, true) as unknown as ExtensionCommandContext,
    );
    expect(confirmations).toBe(1);
    const message = JSON.parse(sent.at(-1)!.split("\n").at(-1)!);
    expect(message).toEqual(request);
    await tool.execute("id", message, undefined, undefined, context(true, true));
    expect(confirmations).toBe(1);
  });
});

describe("run registry and management", () => {
  const paths = () => ({ home: join(directory, "axon") }) as AxonPaths;
  const record = (overrides: Partial<RunRecord> = {}): RunRecord => ({
    schemaVersion: 1,
    id: crypto.randomUUID(),
    targetType: "workflow",
    name: "release-check",
    cwd: directory,
    uid: process.getuid?.() ?? null,
    sessionId: crypto.randomUUID(),
    mode: "run",
    background: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    state: "finished",
    engineRunId: crypto.randomUUID(),
    outcome: "failed",
    definitionHash: "hash",
    ...overrides,
  });
  async function captured(run: () => Promise<void>) {
    const [stdoutWrite, stderrWrite, exitCode, cwd] = [
      process.stdout.write,
      process.stderr.write,
      process.exitCode,
      process.cwd(),
    ];
    const stdout: string[] = [];
    const stderr: string[] = [];
    process.stdout.write = ((chunk: string) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    process.chdir(directory);
    process.exitCode = 0;
    try {
      await run();
      return { stdout: stdout.join(""), stderr: stderr.join(""), exitCode: process.exitCode };
    } finally {
      process.chdir(cwd);
      process.stdout.write = stdoutWrite;
      process.stderr.write = stderrWrite;
      process.exitCode = exitCode ?? 0;
    }
  }
  const fakes = (requests: any[]) => ({
    paths: paths(),
    authenticate: async () => "verified",
    withSafehouse: async (context: any, operation: any) =>
      operation({ ...context, axonSafehouse: { disabled: false, dispose() {} } }),
    prepareWorker: async () => ({ specification: {} as never, dispose() {} }),
    runWorker: async (_spec: unknown, request: any, options: any) => {
      requests.push(request);
      await options.onEnvelope?.({
        type: "progress",
        targetType: request.targetType,
        name: request.name,
        runId: "engine-2",
        definitionHash: "hash",
      });
      const terminal = {
        type: "result",
        targetType: request.targetType,
        name: request.name,
        runId: "engine-2",
        outcome: "completed",
        result: "ok",
      };
      options.onTerminal?.(terminal);
      options.write(`${JSON.stringify({ ...terminal, ...options.annotate?.() })}\n`);
    },
  });

  test("status and list are scoped to your project; others need --cwd", async () => {
    const mine = record();
    await writeRunRecord(paths(), mine);
    await writeRunResult(paths(), mine.id, {
      result: "partial output",
      error: { code: "EXECUTION_FAILED", message: "failed" },
    });
    await writeRunRecord(paths(), record({ cwd: "/elsewhere" }));
    const listed = await captured(() =>
      runCustomRunManagement(["list", "--output", "json"], false, fakes([])),
    );
    expect(JSON.parse(listed.stdout).runs.map((run: any) => run.axonRunId)).toEqual([mine.id]);
    const status = await captured(() =>
      runCustomRunManagement(["status", mine.engineRunId!, "--output", "json"], false, fakes([])),
    );
    expect(JSON.parse(status.stdout)).toMatchObject({
      axonRunId: mine.id,
      state: "finished",
      outcome: "failed",
      result: "partial output",
    });
    const foreign = record({ cwd: "/elsewhere" });
    await writeRunRecord(paths(), foreign);
    const refused = await captured(() =>
      runCustomRunManagement(["status", foreign.id, "--output", "json"], false, fakes([])),
    );
    expect(refused.exitCode).toBe(120);
    expect(JSON.parse(refused.stdout).error.message).toContain("--cwd");
  });

  test("retry and resume reopen the original session with consent and source checks", async () => {
    const failed = record();
    await writeRunRecord(paths(), failed);
    const requests: any[] = [];
    expect(
      (await captured(() => runCustomRunManagement(["retry", failed.id], false, fakes(requests))))
        .exitCode,
    ).toBe(120);
    const retried = await captured(() =>
      runCustomRunManagement(
        ["retry", failed.id, "--yes", "--allow-host-steps", "--output", "json"],
        false,
        fakes(requests),
      ),
    );
    expect(retried.stderr).toContain("repeat side effects");
    expect(requests.at(-1)).toMatchObject({
      mode: "retry",
      sessionId: failed.sessionId,
      engineRunId: failed.engineRunId,
      expectedDefinitionHash: "hash",
      allowHostSteps: true,
    });
    const retryRecord = await readRunRecord(paths(), JSON.parse(retried.stdout).axonRunId);
    expect(retryRecord).toMatchObject({
      retryOf: failed.id,
      sessionId: failed.sessionId,
      state: "finished",
      outcome: "completed",
    });

    const exhausted = record({ outcome: "budget_exhausted" });
    await writeRunRecord(paths(), exhausted);
    await writeFile(
      join(directory, "budget.json"),
      JSON.stringify({ agentLaunches: { hard: 10 } }),
    );
    expect(
      (
        await captured(() =>
          runCustomRunManagement(["retry", exhausted.id, "--yes"], false, fakes(requests)),
        )
      ).exitCode,
    ).toBe(120);
    expect(
      (
        await captured(() =>
          runCustomRunManagement(
            ["resume", exhausted.id, "--yes", "--budget-file", "budget.json"],
            false,
            fakes(requests),
          ),
        )
      ).exitCode,
    ).toBe(120);
    const resumed = await captured(() =>
      runCustomRunManagement(
        [
          "resume",
          exhausted.id,
          "--yes",
          "--budget-file",
          "budget.json",
          "--confirm-budget",
          "--output",
          "json",
        ],
        false,
        fakes(requests),
      ),
    );
    expect(resumed.exitCode).toBe(0);
    expect(requests.at(-1)).toMatchObject({
      mode: "resume",
      budget: { agentLaunches: { hard: 10 } },
      sessionId: exhausted.sessionId,
    });
  });

  test("background runs return an ID, hand off the request, and their owner records the result", async () => {
    let spawned: string | undefined;
    const requests: any[] = [];
    const dependencies = {
      ...fakes(requests),
      spawnOwner: async (_paths: AxonPaths, id: string) => {
        spawned = id;
      },
    };
    const accepted = await captured(() =>
      runCustomRun(
        [
          "workflow",
          "release-check",
          "Ship it",
          "--yes",
          "--background",
          "--output",
          "json",
          "--input-json",
          '{"ticket":"T-9"}',
        ],
        false,
        dependencies,
      ),
    );
    const envelope = JSON.parse(accepted.stdout);
    expect(envelope).toMatchObject({ type: "accepted", axonRunId: spawned, state: "running" });
    expect(await readRunRecord(paths(), envelope.axonRunId)).toMatchObject({
      state: "starting",
      background: true,
    });
    const owned = await captured(() =>
      runCustomRun(["--background-owner", envelope.axonRunId], false, dependencies),
    );
    expect(requests.at(-1)).toMatchObject({
      task: "Ship it",
      inputs: { ticket: "T-9" },
      output: "jsonl",
    });
    expect(JSON.parse(owned.stdout.trim())).toMatchObject({
      outcome: "completed",
      axonRunId: envelope.axonRunId,
    });
    expect(await readRunRecord(paths(), envelope.axonRunId)).toMatchObject({
      state: "finished",
      outcome: "completed",
      engineRunId: "engine-2",
      ownerPid: process.pid,
    });
    expect(await readRunResult(paths(), envelope.axonRunId)).toMatchObject({ result: "ok" });
    // The request (task text) is removed once the owner takes it; a second owner is refused.
    expect(
      (
        await captured(() =>
          runCustomRun(["--background-owner", envelope.axonRunId], false, dependencies),
        )
      ).exitCode,
    ).toBe(120);
  });

  test("stop signals a live owner and refuses exited ones", async () => {
    const owner = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    const { outcome: _outcome, ...running } = record({ state: "running", ownerPid: owner.pid });
    const live = running as RunRecord;
    await writeRunRecord(paths(), live);
    const stopped = await captured(() =>
      runCustomRunManagement(["stop", live.id, "--output", "json"], false, {
        ...fakes([]),
        stopWaitMs: 300,
      }),
    );
    expect(await owner.exited).not.toBe(0);
    expect(stopped.stderr).toContain("still shutting down");
    const exited = record({
      state: "running",
      ownerPid: owner.pid,
      updatedAt: Date.now() - 60_000,
    });
    await writeRunRecord(paths(), exited);
    const refused = await captured(() =>
      runCustomRunManagement(["stop", exited.id, "--output", "json"], false, fakes([])),
    );
    expect(JSON.parse(refused.stdout).error.message).toContain("not active");
  });
});
