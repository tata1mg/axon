import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, link, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import * as workflowToolSelection from "pi-extensible-workflows/utils";
import customAgents, {
  AGENT_INSTRUCTION_TEMPLATE,
  agentDraft,
  availableAgents,
  readAgent,
  type SavedAgent,
  writeAgentFile,
} from "../src/harnesses/pi/resources/extensions/custom-agents.ts";
import customWorkflows, {
  compileWorkflow,
  describeWorkflow,
  parseWorkflow,
} from "../src/harnesses/pi/resources/extensions/custom-workflows.ts";
import workflowProvider, {
  isWorkflowRuntimeReady,
  restrictAgentTools,
} from "../src/harnesses/pi/resources/extensions/subagent-provider.ts";

let directory: string;
let previousAgentDirectory: string | undefined;
const content = `---\nname: reviewer\ndescription: Review delegated changes.\ntools: [read, grep]\n---\n\nReview the task and report evidence.\n`;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "axon-custom-definitions-"));
  previousAgentDirectory = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = directory;
  await writeAgentFile("reviewer", content);
});
afterAll(async () => {
  if (previousAgentDirectory === undefined) delete process.env["PI_CODING_AGENT_DIR"];
  else process.env["PI_CODING_AGENT_DIR"] = previousAgentDirectory;
  await rm(directory, { recursive: true, force: true });
});

function draft(text: string) {
  return agentDraft({ name: "reviewer", content: text } as SavedAgent);
}

function workflow(
  stages: unknown[] = [
    { mode: "sequential", steps: [{ agent: "reviewer", task: "Review input." }] },
  ],
) {
  return { schemaVersion: 1, name: "review-process", description: "Review and report.", stages };
}

type Handler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;
function extensionHarness(conflicts: string[] = [], ready = true) {
  const handlers = new Map<string, Handler>();
  const events = new Map<string, ((...args: any[]) => any)[]>();
  const bus = new Map<string, ((value: any) => void)[]>();
  const sent: string[] = [];
  const notices: string[] = [];
  let confirmed = true;
  let interactive = true;
  let idle = true;
  const pi = {
    registerCommand: (name: string, options: { handler: Handler }) =>
      handlers.set(name, options.handler),
    registerTool: () => {},
    on: (name: string, handler: (...args: any[]) => any) => {
      events.set(name, [...(events.get(name) ?? []), handler]);
    },
    getCommands: () => [...conflicts, ...handlers.keys()].map((name) => ({ name })),
    sendUserMessage: (message: string) => sent.push(message),
    events: {
      emit: (name: string, value: any) => {
        if (name === "axon:workflow-runtime-status" && ready) value.respond(true);
        for (const handler of bus.get(name) ?? []) handler(value);
      },
      on: (name: string, handler: (value: any) => void) => {
        bus.set(name, [...(bus.get(name) ?? []), handler]);
        return () =>
          bus.set(
            name,
            (bus.get(name) ?? []).filter((entry) => entry !== handler),
          );
      },
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    get hasUI() {
      return interactive;
    },
    cwd: directory,
    isIdle: () => idle,
    hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "test-session" },
    ui: {
      notify: (message: string) => notices.push(message),
      confirm: async () => confirmed,
      editor: async () => "Editor task",
    },
  } as unknown as ExtensionCommandContext;
  return {
    pi,
    ctx,
    handlers,
    events,
    sent,
    notices,
    confirm: (value: boolean) => {
      confirmed = value;
    },
    interactive: (value: boolean) => {
      interactive = value;
    },
    idle: (value: boolean) => {
      idle = value;
    },
    async start() {
      for (const handler of events.get("session_start") ?? []) await handler({}, ctx);
    },
  };
}

describe("saved agent validation and safe files", () => {
  test("requires actual YAML frontmatter and typed metadata", () => {
    expect(() => draft("Plain markdown instructions")).toThrow("frontmatter");
    expect(() => draft(content.replace("Review delegated changes.", "42"))).toThrow("description");
    expect(() => draft(content.replace("tools: [read, grep]", "model: 42"))).toThrow("model");
    expect(() => draft(content.replace("tools: [read, grep]", "thinking: true"))).toThrow(
      "thinking",
    );
    expect(() => draft(content.replace("tools: [read, grep]", "tools: ['!*', read]"))).toThrow(
      "exact",
    );
    expect(() => draft(content.replace("tools: [read, grep]", "thinking: impossible"))).toThrow(
      "thinking",
    );
  });

  test("keeps filename identity, freeform bodies, and no-tools default", () => {
    expect(draft(content.replace("name: reviewer", "name: another-name")).name).toBe("reviewer");
    expect(draft(content.replace("tools: [read, grep]\n", "")).tools).toEqual([]);
    expect(draft(content).systemPrompt.trim()).toBe("Review the task and report evidence.");
    for (const heading of [
      "Purpose",
      "When to use",
      "Inputs",
      "Steps",
      "Output requirements",
      "Constraints",
      "Failure handling",
    ]) {
      expect(AGENT_INSTRUCTION_TEMPLATE).toContain(`## ${heading}`);
    }
  });

  test("cannot overwrite definitions and rejects links, invalid UTF-8, and oversized files", async () => {
    await expect(writeAgentFile("reviewer", "changed")).rejects.toThrow();
    await symlink(join(directory, "agents/reviewer.md"), join(directory, "agents/linked.md"));
    await expect(readAgent("linked")).rejects.toThrow();
    await writeFile(join(directory, "agents/broken.md"), Buffer.from([0xff]));
    await expect(readAgent("broken")).rejects.toThrow();
    await writeFile(join(directory, "agents/huge.md"), "a".repeat(128 * 1024 + 1));
    await expect(readAgent("huge")).rejects.toThrow();
    await writeFile(join(directory, "agents/source.md"), content);
    await link(join(directory, "agents/source.md"), join(directory, "agents/hard-linked.md"));
    await expect(readAgent("hard-linked")).rejects.toThrow();
    const invalid: string[] = [];
    expect(
      (await availableAgents((name) => invalid.push(name))).map((entry) => entry.name),
    ).toContain("reviewer");
    expect(invalid).toContain("broken");
    await expect(readAgent("../outside")).rejects.toThrow();
    const saved = await readAgent("reviewer");
    await writeFile(saved.path, `${content}\nChanged concurrently.`);
    await expect(writeAgentFile("reviewer", "replacement", saved)).rejects.toThrow("changed");
    await writeFile(saved.path, content);
    await chmod(saved.path, 0o600);
  });
});

describe("ordered tool ceilings", () => {
  const saved = ["read", "grep", "find", "ls"];
  test.each([
    [undefined, saved],
    [[], saved],
    [["!grep"], ["read", "find", "ls"]],
    [["!*", "read", "!read"], []],
    [["!*", "read", "!read", "grep"], ["grep"]],
    [["!*", "read", "write", "bash"], ["read"]],
    [
      ["!*", "*", "!g*"],
      ["read", "find", "ls"],
    ],
    [
      ["!*", "{read,grep}"],
      ["read", "grep"],
    ],
    [
      ["!*", "r?ad", "[fg]*"],
      ["read", "grep", "find"],
    ],
    [["read"], saved],
  ])("applies selectors %j without widening", (selectors, expected) => {
    expect(restrictAgentTools(saved, selectors, workflowToolSelection)).toEqual(expected);
  });
  test("rejects invalid selector containers", () => {
    expect(() => restrictAgentTools(saved, "read", workflowToolSelection)).toThrow();
    expect(() => restrictAgentTools(saved, [1], workflowToolSelection)).toThrow();
    expect(() => restrictAgentTools(saved, ["!"], workflowToolSelection)).toThrow();
  });
});

describe("saved workflow validation and compiler", () => {
  test("rejects extra executable fields at every level", () => {
    const valid = workflow();
    expect(() =>
      parseWorkflow(JSON.stringify({ ...valid, script: "evil()" }), valid.name),
    ).toThrow();
    expect(() =>
      parseWorkflow(
        JSON.stringify(
          workflow([
            { mode: "sequential", shell: "evil()", steps: [{ agent: "reviewer", task: "Review" }] },
          ]),
        ),
        valid.name,
      ),
    ).toThrow();
    for (const extra of [
      { type: "shell" },
      { tools: ["bash"] },
      { script: "evil()" },
      { model: "other" },
    ]) {
      expect(() =>
        parseWorkflow(
          JSON.stringify(
            workflow([
              { mode: "sequential", steps: [{ agent: "reviewer", task: "Review", ...extra }] },
            ]),
          ),
          valid.name,
        ),
      ).toThrow();
    }
  });

  test("preserves stages, encodes data literally, and passes per-call limits", () => {
    const saved = workflow([
      {
        mode: "parallel",
        steps: [
          { agent: "reviewer", task: "Inspect `quotes` ${notCode}; {braces}" },
          { agent: "reviewer", task: "Check inputs" },
        ],
      },
      { mode: "sequential", steps: [{ agent: "reviewer", task: "Combine completed reviews." }] },
    ]);
    const parsed = parseWorkflow(JSON.stringify(saved), saved.name);
    const compiled = compileWorkflow(parsed, [draft(content)], { timeoutMs: 1234, retries: 2 });
    expect(compiled).toContain("await parallel");
    expect(compiled).toContain('phase("stage-2")');
    expect(compiled).toContain('"timeoutMs":1234');
    expect(compiled).toContain('"retries":2');
    expect(compiled).toContain("previous: results");
    expect(describeWorkflow(parsed, [draft(content)])).toContain("combining step: yes");
    expect(
      describeWorkflow(parseWorkflow(JSON.stringify(workflow()), saved.name), [draft(content)]),
    ).toContain("combining step: no");
    expect(() => compileWorkflow(parsed, [])).toThrow("missing");
  });
});

describe("interactive delegation and shortcuts", () => {
  test("bare names delegate via the same confirmed explicit run handler", async () => {
    const harness = extensionHarness();
    await customAgents(harness.pi);
    await harness.start();
    expect(harness.handlers.has("reviewer")).toBe(true);
    await harness.handlers.get("reviewer")!('Task {literal} with "quotes"', harness.ctx);
    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]).toContain('"name":"reviewer"');
    expect(harness.sent[0]).toContain("custom_subagent");
    harness.confirm(false);
    await harness.handlers.get("custom-subagent")!("run reviewer second task", harness.ctx);
    expect(harness.sent).toHaveLength(1);
    harness.confirm(true);
    harness.idle(false);
    await harness.handlers.get("reviewer")!("ignored", harness.ctx);
    expect(harness.sent).toHaveLength(1);
  });

  test("does not shadow builtins, extensions, prompts, skills or cross-kind duplicates", async () => {
    await writeAgentFile("model", content);
    await writeAgentFile("blocked-name", content);
    await writeAgentFile("skill-name", content);
    await writeAgentFile("duplicate", content);
    await writeAgentFile(
      "duplicate",
      JSON.stringify({ ...workflow(), name: "duplicate" }),
      undefined,
      "custom-workflows",
    );
    const harness = extensionHarness(["blocked-name", "skill:skill-name"]);
    await customAgents(harness.pi);
    await customWorkflows(harness.pi);
    await harness.start();
    for (const name of ["model", "blocked-name", "skill-name", "duplicate"])
      expect(harness.handlers.has(name)).toBe(false);
    await writeAgentFile("after-load", content);
    expect(harness.handlers.has("after-load")).toBe(false);
  });

  test("run refuses unavailable protection and authoring stays registered", async () => {
    const harness = extensionHarness([], false);
    await customAgents(harness.pi);
    await harness.handlers.get("custom-subagent")!("run reviewer task", harness.ctx);
    expect(harness.sent).toHaveLength(0);
    expect(harness.notices.join("\n")).toContain("Protected runtime unavailable");
    expect(harness.handlers.has("custom-subagent")).toBe(true);
  });

  test("runtime failure blocks every launch/recovery surface including standalone retry", async () => {
    const harness = extensionHarness([], false);
    await workflowProvider(harness.pi);
    for (const name of [
      "workflow",
      "subagents_run",
      "workflow_resume",
      "workflow_retry",
      "subagents_retry",
    ]) {
      const results = await Promise.all(
        (harness.events.get("tool_call") ?? []).map((handler) => handler({ toolName: name })),
      );
      expect(results.some((result) => result?.block)).toBe(true);
    }
    expect(isWorkflowRuntimeReady(harness.pi, "another-session")).toBe(false);
  });
});
