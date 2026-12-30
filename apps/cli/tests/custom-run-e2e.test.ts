import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type {
  JsonAgentSessionEvent,
  RpcCommand,
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
  RpcResponse,
} from "@earendil-works/pi-coding-agent";
import {
  CUSTOM_RUN_PI_ARGUMENTS,
  customRunWorkerArguments,
} from "../src/cli/commands/custom-run.ts";
import { createPiResourceArguments } from "../src/harnesses/pi/setup/resources.ts";
import { EMBEDDED_PI_RESOURCES } from "../src/product/manifest.ts";

interface Call {
  role: string;
  model: string;
  tools: string[];
  prompt: string;
}
type Message = { role: string; content: unknown; tool_call_id?: string };
type ToolSpec = {
  function: {
    name: string;
    parameters?: { properties?: Record<string, unknown>; required?: string[] };
  };
};

let root: string;
let agentDirectory: string;
let project: string;
let server: Server;
let launch: { worker: string; arguments: readonly string[] };
let resourceArguments: readonly string[];
let node: string;
let sdk: string;
const calls: Call[] = [];
const roleRequests = new Map<string, number>();

function text(content: unknown): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

/** A scripted model: each saved agent's instructions carry ROLE:<name>. */
function decide(
  messages: Message[],
  tools: ToolSpec[],
): { tool?: string; args?: unknown; text?: string } {
  const system = text(messages.find((message) => message.role === "system")?.content);
  const role = /ROLE:([a-z-]+)/.exec(system)?.[1] ?? "root";
  const lastUser = messages.findLastIndex((message) => message.role === "user");
  const results = messages
    .slice(lastUser + 1)
    .filter((message) => message.role === "tool")
    .map((message) => text(message.content));
  const names = tools.map((tool) => tool.function.name);
  if (role === "root" && results.length === 0) {
    const content = messages[lastUser]?.content;
    const user = Array.isArray(content)
      ? content.map((part) => part.text ?? "").join("\n")
      : text(content);
    if (user === "Inspect approval function" && names.includes("workflow_catalog"))
      return { tool: "workflow_catalog", args: { name: "axonApproval" } };
    const tool = /using (?:the )?(custom_workflow|custom_subagent|subagents_run)\b/.exec(user)?.[1];
    if (tool && names.includes(tool))
      return { tool, args: JSON.parse(user.slice(user.lastIndexOf("\n") + 1)) };
  }
  const finish = (value: string) => {
    const schema = tools.find((tool) => tool.function.name === "workflow_result")?.function
      .parameters;
    if (!schema?.properties || "result" in schema.properties)
      return { tool: "workflow_result", args: { result: value } };
    return {
      tool: "workflow_result",
      args: Object.fromEntries((schema.required ?? []).map((key) => [key, value])),
    };
  };
  if (role === "lead" && names.includes("agent")) {
    if (results.length === 0)
      return {
        tool: "agent",
        args: { prompt: "Check the fixture.", label: "child", axonAgent: "reviewer" },
      };
    if (results.length === 1)
      return { tool: "get_subagent_result", args: { id: JSON.parse(results[0] as string).id } };
    if (results.length === 2) return finish(`lead:${JSON.parse(results[1] as string).value}`);
  }
  if (role === "rogue" && results.length === 0)
    return { tool: "agent", args: { prompt: "Run it.", label: "child", axonAgent: "runner" } };
  if (role === "rogue" && results.length === 1) return finish(results[0] as string);
  if (results.length === 0 && names.includes("workflow_result")) return finish(`${role}-done`);
  return { text: `${role}-done` };
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "axon-custom-e2e-")));
  agentDirectory = join(root, "managed");
  project = join(root, "project");
  server = createServer(async (request, response) => {
    const body: Buffer[] = [];
    for await (const chunk of request) body.push(chunk as Buffer);
    if (!request.url?.endsWith("/chat/completions")) {
      response.writeHead(404).end();
      return;
    }
    const input = JSON.parse(Buffer.concat(body).toString()) as {
      model: string;
      messages: Message[];
      tools?: ToolSpec[];
    };
    const system = text(input.messages.find((message) => message.role === "system")?.content);
    const role = /ROLE:([a-z-]+)/.exec(system)?.[1] ?? "root";
    const user = input.messages
      .filter((message) => message.role === "user")
      .map((message) => text(message.content))
      .join("\n");
    calls.push({
      role,
      model: input.model,
      tools: (input.tools ?? []).map((tool) => tool.function.name),
      prompt: user,
    });
    const count = (roleRequests.get(role) ?? 0) + 1;
    roleRequests.set(role, count);
    if (role === "flaky" && count === 1) {
      // Not retryable by the provider: the first attempt fails, a recovered run succeeds.
      response
        .writeHead(400, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: "fixture rejection" } }));
      return;
    }
    const action = decide(input.messages, input.tools ?? []);
    const send = (delta: unknown, finish: string | null = null) =>
      response.write(
        `data: ${JSON.stringify({
          id: "fixture",
          object: "chat.completion.chunk",
          created: 1,
          model: input.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish
            ? { usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }
            : {}),
        })}\n\n`,
      );
    response.writeHead(200, { "content-type": "text/event-stream" });
    send({ role: "assistant" });
    if (action.tool) {
      send({
        tool_calls: [
          {
            index: 0,
            id: `call-${calls.length}`,
            type: "function",
            function: { name: action.tool, arguments: JSON.stringify(action.args) },
          },
        ],
      });
      send({}, "tool_calls");
    } else {
      send({ content: action.text });
      send({}, "stop");
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  for (const path of ["npm/node_modules", "extensions", "agents", "custom-workflows"])
    await mkdir(join(agentDirectory, path), { recursive: true });
  await mkdir(project);
  await writeFile(join(project, "notes.txt"), "NOTES-CONTENT");
  const modules = resolve(import.meta.dir, "../node_modules");
  for (const name of ["pi-extensible-workflows", "pi-provider-litellm"]) {
    await symlink(
      await realpath(join(modules, name)),
      join(agentDirectory, "npm/node_modules", name),
    );
  }
  await writeFile(
    join(agentDirectory, "settings.json"),
    JSON.stringify({
      packages: [await realpath(join(modules, "pi-extensible-workflows"))],
      defaultProvider: "fixture",
      defaultModel: "root-model",
      defaultThinkingLevel: "off",
    }),
  );
  // A discovered global extension, so child sessions load the same local provider.
  await writeFile(
    join(agentDirectory, "extensions/fixture-provider.ts"),
    `export default function (pi) {
    pi.registerProvider("fixture", { baseUrl: ${JSON.stringify(url)}, apiKey: "test-only", api: "openai-completions",
      models: ["root-model", "specialist-model"].map((id) => ({ id, name: id, reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 2048 })) });
  }\n`,
  );
  const saved = (name: string, tools: string, extra = "") =>
    writeFile(
      join(agentDirectory, `agents/${name}.md`),
      `---\ndescription: ${name} specialist.\ntools: [${tools}]\n${extra}---\n\nROLE:${name}\n`,
    );
  await saved("reviewer", "read, grep", "model: fixture/specialist-model\n");
  await saved("synth", "");
  await saved("runner", "bash");
  await saved("flaky", "read");
  await saved("lead", "read", "delegates: [reviewer]\n");
  await saved("rogue", "", "delegates: [reviewer]\n");
  const workflow = (name: string, value: Record<string, unknown>) =>
    writeFile(
      join(agentDirectory, `custom-workflows/${name}.json`),
      JSON.stringify({ name, description: `${name} workflow.`, ...value }),
    );
  const nodePath = Bun.which("node");
  if (!nodePath) throw new Error("Node is required for the Pi worker and RPC fixtures");
  node = nodePath;
  await workflow("host-flow", {
    schemaVersion: 2,
    inputs: { greeting: { type: "string", required: true } },
    stages: [
      {
        mode: "sequential",
        steps: [
          {
            type: "script",
            id: "say",
            command: [
              node,
              "-e",
              "process.stdout.write(process.argv.at(-1) + ':' + (process.env.LITELLM_API_KEY ?? 'scrubbed'))",
              { $input: "greeting" },
            ],
          },
        ],
      },
      {
        mode: "sequential",
        when: { step: "say", path: "exitCode", equals: 0 },
        steps: [{ type: "tool", id: "peek", tool: "read", arguments: { path: "notes.txt" } }],
      },
      {
        mode: "sequential",
        when: { input: "greeting", equals: "skip-me" },
        steps: [{ id: "never", agent: "runner", task: "Never runs." }],
      },
      {
        mode: "parallel",
        steps: [
          { id: "review", agent: "reviewer", task: "Review." },
          { type: "transform", id: "bundle", operation: "collect", from: ["say", "peek"] },
        ],
      },
      {
        mode: "sequential",
        steps: [
          { type: "input", id: "pick", prompt: "Which?", kind: "choice", choices: ["a", "b"] },
        ],
      },
      { mode: "sequential", steps: [{ id: "final", agent: "synth", task: "Summarize." }] },
    ],
  });
  await workflow("gated", {
    schemaVersion: 2,
    stages: [
      { mode: "sequential", steps: [{ type: "approval", id: "ship", prompt: "Ship it?" }] },
      { mode: "sequential", steps: [{ id: "after", agent: "reviewer", task: "After approval." }] },
    ],
  });
  await workflow("delegated", {
    schemaVersion: 2,
    stages: [
      { mode: "sequential", steps: [{ type: "workflow", id: "inner", workflow: "budgeted" }] },
      { mode: "sequential", steps: [{ id: "lead-step", agent: "lead", task: "Lead." }] },
      { mode: "sequential", steps: [{ id: "rogue-step", agent: "rogue", task: "Misbehave." }] },
    ],
  });
  await workflow("budgeted", {
    schemaVersion: 1,
    stages: [{ mode: "sequential", steps: [{ agent: "reviewer", task: "Budgeted review." }] }],
  });

  // Materialize managed resources exactly as setup does, then use the launcher's worker arguments.
  const runtime = join(root, "runtime");
  const managed = new Set([
    "axon-core",
    "custom-agents",
    "custom-workflows",
    "custom-run",
    "subagent-provider",
    "terminal-permissions",
  ]);
  const resources = EMBEDDED_PI_RESOURCES.filter((resource) => managed.has(resource.id));
  for (const resource of resources) {
    await mkdir(dirname(join(runtime, resource.destination)), { recursive: true });
    await copyFile(resource.sourcePath, join(runtime, resource.destination));
  }
  resourceArguments = createPiResourceArguments(runtime, resources);
  const worker = customRunWorkerArguments([...resourceArguments, ...CUSTOM_RUN_PI_ARGUMENTS]);
  if (!worker) throw new Error("Custom-run worker arguments are missing");
  launch = worker;
  sdk = await realpath(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((closed) => server.close(closed));
  await rm(root, { recursive: true, force: true });
});

function fixtureEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined) environment[key] = value;
  // Deterministic local terminal policy, and a credential the command steps must not see.
  for (const key of [
    "PI_TERMINAL_MANAGED_CONFIG",
    "PI_TERMINAL_BLOCKED_COMMANDS",
    "PI_TERMINAL_REQUIRE_APPROVAL_COMMANDS",
  ])
    delete environment[key];
  // The engine keeps run journals under $HOME/.pi/workflows; keep them in the fixture.
  Object.assign(environment, {
    HOME: root,
    PI_CODING_AGENT_DIR: agentDirectory,
    PI_AXON_SAFEHOUSE: "safehouse",
    PI_AXON_CONFIG_REFRESH_ENABLED: "false",
    LITELLM_OFFLINE: "1",
    LITELLM_ENABLE_MCP: "0",
    LITELLM_API_KEY: "secret-relay-key",
  });
  return environment;
}

async function invoke(request: Record<string, unknown>) {
  const child = Bun.spawn([node, launch.worker, sdk, ...launch.arguments], {
    cwd: project,
    env: fixtureEnvironment(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(
    JSON.stringify({
      cwd: project,
      output: "jsonl",
      dryRun: false,
      agentRetries: 0,
      timeoutMs: 30000,
      sessionId: crypto.randomUUID(),
      task: "Fixture task.",
      ...request,
    }),
  );
  child.stdin.end();
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const lines = stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { status, stderr, lines, envelope: lines.at(-1) };
}

type RpcFrame = JsonAgentSessionEvent | RpcExtensionUIRequest | RpcResponse;
type RpcAnswer = readonly [title: string, value: string | boolean | null];

function startPaseoRpc() {
  const child = spawn(node, [join(dirname(sdk), "cli.js"), "--mode", "rpc", ...resourceArguments], {
    cwd: project,
    env: { ...fixtureEnvironment(), PASEO_AGENT_ID: "axon-rpc-fixture" },
    stdio: ["pipe", "pipe", "pipe"],
    // This process handles every dialog and multiple child sessions. Cold SDK
    // and extension loading on CI needs more headroom than a single worker.
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  const closed = once(child, "close");
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (frame: RpcCommand | RpcExtensionUIResponse) =>
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  const received: RpcFrame[] = [];
  async function until(match: (frame: RpcFrame) => boolean, answers: RpcAnswer[] = []) {
    for (;;) {
      const line = await lines.next();
      if (line.done) {
        const [code, signal] = await closed;
        throw new Error(
          `RPC closed before the expected event (code: ${code}, signal: ${signal}). ${stderr}\nLast frames: ${received
            .slice(-8)
            .map((frame) => frame.type)
            .join(", ")}`,
        );
      }
      const frame = JSON.parse(line.value) as RpcFrame;
      received.push(frame);
      if (
        frame.type === "extension_ui_request" &&
        (frame.method === "select" ||
          frame.method === "input" ||
          frame.method === "editor" ||
          frame.method === "confirm")
      ) {
        const next = answers.shift();
        if (!next) throw new Error(`Unexpected RPC dialog: ${JSON.stringify(frame)}`);
        const [title, value] = next;
        expect(frame.title).toContain(title);
        const base = { type: "extension_ui_response", id: frame.id } as const;
        // Paseo does not forward editor prefills to the user; it returns text, Yes/No, or dismissal.
        if (value === null) send({ ...base, cancelled: true });
        else if (frame.method === "confirm") {
          expect(typeof value).toBe("boolean");
          send({ ...base, confirmed: value === true });
        } else {
          if (frame.method === "select") expect(frame.options).toContain(value as string);
          send({ ...base, value: String(value) });
        }
      }
      if (match(frame)) {
        expect(answers).toEqual([]);
        return frame;
      }
    }
  }
  return {
    received,
    until,
    async request(command: RpcCommand, answers: RpcAnswer[] = []) {
      const id = crypto.randomUUID();
      send({ ...command, id });
      const frame = await until((event) => event.type === "response" && event.id === id, answers);
      if (frame.type !== "response" || !frame.success)
        throw new Error(`RPC command failed: ${JSON.stringify(frame)}`);
      return frame;
    },
    async close() {
      child.kill("SIGKILL");
      await closed;
    },
  };
}

test("Paseo RPC can save and run custom definitions, including option, approval and question dialogs", async () => {
  calls.length = 0;
  const rpc = startPaseoRpc();
  try {
    const prompt = (message: string, answers: RpcAnswer[] = []) =>
      rpc.request({ type: "prompt", message, streamingBehavior: "followUp" }, answers);
    expect(await rpc.request({ type: "get_commands" })).toMatchObject({
      data: {
        commands: expect.arrayContaining(
          [
            { name: "custom-subagent", source: "extension", description: expect.any(String) },
            { name: "custom-workflow", source: "extension", description: expect.any(String) },
            { name: "workflow", source: "extension", description: expect.any(String) },
          ].map((command) => expect.objectContaining(command)),
        ),
      },
    });
    await prompt("/custom-subagent", [
      ["Custom subagents", "Create subagent"],
      ["Subagent name", "rpc-reviewer"],
      ["When should Pi use this subagent?", "RPC reviewer"],
      ["Subagent system prompt", "Enter text"],
      ["Subagent system prompt", "ROLE:rpc-reviewer"],
      ["Subagent model", "fixture/specialist-model"],
      ["Subagent tool access", "Read-only: read, grep, find, ls"],
      ["Thinking level", "low"],
      ["Nested delegation", "No nested delegation"],
      ["Create rpc-reviewer?", true],
    ]);
    const agentPath = join(agentDirectory, "agents/rpc-reviewer.md");
    const saved = await readFile(agentPath, "utf8");
    expect(saved).toContain('thinking: "low"');
    expect(saved).toContain('tools: "read, grep, find, ls"');
    await prompt("/custom-subagent edit rpc-reviewer", [
      ["RPC reviewer", "Use text shown above"],
      ["ROLE:rpc-reviewer", "Use text shown above"],
      ["Subagent model", "fixture/specialist-model"],
      ["Subagent tool access", "Read-only: read, grep, find, ls"],
      ["Thinking level", "low"],
      ["Nested delegation", "No nested delegation"],
      ["Update rpc-reviewer?", null],
    ]);
    expect(await readFile(agentPath, "utf8")).toBe(saved);

    await prompt("/custom-workflow create rpc-flow", [
      ["What does this workflow do?", "Review after user consent"],
      ["Workflow inputs:", "Add a named input"],
      ["Input name", "ticket"],
      ["Input type", "string"],
      ["Description", "Skip description"],
      ["Is it required?", "Optional"],
      ["Workflow inputs:", "Continue to stages"],
      ["Workflow stages:", "Add sequential step"],
      ["Step type", "Approval gate"],
      ["What should you approve", "Carry on?"],
      ["If you reject", "Stop the workflow"],
      ["Workflow stages:", "Add sequential step"],
      ["When does this stage run?", "Always"],
      ["Step type", "Question for the user"],
      ["What should the workflow ask", "Pick a report format"],
      ["Answer type", "One of several choices"],
      ["Choices", "brief, detailed"],
      ["Workflow stages:", "Add sequential step"],
      ["When does this stage run?", "Always"],
      ["Step type", "Subagent step"],
      ["Available custom subagents", "rpc-reviewer — RPC reviewer"],
      ["What should rpc-reviewer do?", "Review the fixture."],
      ["Workflow stages:", "Finish workflow"],
      ["Create rpc-flow?", true],
    ]);
    await prompt("/custom-workflow inspect rpc-flow");
    expect(rpc.received).toContainEqual(
      expect.objectContaining({
        type: "extension_ui_request",
        method: "notify",
        message: expect.stringContaining("Carry on?"),
      }),
    );
    await prompt("/custom-workflow run rpc-flow Declined", [
      ["ticket (string, optional)", "Skip input"],
      ["Run rpc-flow?", false],
    ]);
    expect(calls).toEqual([]);
    const workflowPath = join(agentDirectory, "custom-workflows/rpc-flow.json");
    const workflow = JSON.parse(await readFile(workflowPath, "utf8"));
    workflow.inputs.ticket.default = "RPC-123";
    await writeFile(workflowPath, JSON.stringify(workflow));
    await prompt("/custom-workflow run rpc-flow Test RPC", [
      ["ticket (string, optional)", 'Use default: "RPC-123"'],
      ["Run rpc-flow?", true],
    ]);
    const result = await rpc.until(
      (frame) =>
        frame.type === "message_end" &&
        frame.message.role === "custom" &&
        String(frame.message.content).includes("Workflow rpc-flow completed:"),
      [
        ["Approve rpc-flow step approval?", true],
        ["Pick a report format", "brief"],
      ],
    );
    if (result.type !== "message_end" || result.message.role !== "custom")
      throw new Error("Expected workflow completion");
    expect(String(result.message.content)).toContain("rpc-reviewer-done");
    expect(String(result.message.content)).toMatch(/"question":\s*"brief"/);
    expect(calls.find((call) => call.role === "rpc-reviewer")).toMatchObject({
      model: "specialist-model",
      prompt: expect.stringContaining("RPC-123"),
      // The saved profile can only narrow the parent session's reachable tools.
      tools: ["read", "workflow_result"],
    });
    await rpc.until((frame) => frame.type === "agent_settled");
    await prompt("/workflow", [["Workflows", "Close"]]);
    expect(rpc.received).toContainEqual(
      expect.objectContaining({
        method: "select",
        options: expect.arrayContaining([
          expect.stringContaining("rpc-flow  completed"),
          "Model aliases",
        ]),
      }),
    );

    await prompt("/custom-subagent run rpc-reviewer Standalone review", [
      ["Run rpc-reviewer?", true],
    ]);
    const standalone = await rpc.until(
      (frame) =>
        frame.type === "message_end" &&
        frame.message.role === "custom" &&
        String(frame.message.content).startsWith("Subagent rpc-reviewer (") &&
        String(frame.message.content).includes(" completed."),
    );
    expect(standalone).toMatchObject({
      message: { details: { state: "completed", label: "rpc-reviewer" } },
    });
    expect(calls.filter((call) => call.role === "rpc-reviewer").at(-1)?.prompt).toContain(
      "Standalone review",
    );
    await rpc.until((frame) => frame.type === "agent_settled");
    await prompt("Inspect approval function");
    const catalog = await rpc.until(
      (frame) => frame.type === "tool_execution_end" && frame.toolName === "workflow_catalog",
    );
    expect(catalog).toMatchObject({
      isError: false,
      result: { details: { name: "axonApproval", input: { required: ["step", "prompt"] } } },
    });
  } finally {
    await rpc.close();
  }
  // Let the process deadline fire and report diagnostics before Bun kills it.
}, 65_000);

test("single agents accept narrowing overrides, context files and an output schema", async () => {
  calls.length = 0;
  const run = await invoke({
    targetType: "agent",
    name: "reviewer",
    model: "fixture/root-model",
    excludeTools: ["grep"],
    contextFiles: [{ path: "ctx.md", content: "CTX-MARKER" }],
    outputSchema: {
      type: "object",
      properties: { verdict: { type: "string" } },
      required: ["verdict"],
    },
  });
  expect(run).toMatchObject({
    status: 0,
    envelope: { outcome: "completed", result: { verdict: "reviewer-done" } },
  });
  expect(run.envelope.definitionHash).toMatch(/^[0-9a-f]{64}$/);
  expect(calls[0]).toMatchObject({
    role: "reviewer",
    model: "root-model",
    tools: ["read", "workflow_result"],
  });
  expect(calls[0]?.prompt).toContain("CTX-MARKER");
  const widened = await invoke({ targetType: "agent", name: "reviewer", tools: ["bash"] });
  expect(widened).toMatchObject({
    status: 1,
    envelope: { outcome: "failed", error: { code: "TOOL_OUTSIDE_CEILING" } },
  });
}, 60000);

test("saved script, tool, transform, conditional and question steps run with consent and answers", async () => {
  const base = {
    targetType: "workflow",
    name: "host-flow",
    inputs: { greeting: "hello", pick: "b" },
    contextFiles: [{ path: "ctx.md", content: "CTX-MARKER" }],
    outputSchema: {
      type: "object",
      properties: { summary: { type: "string" } },
      required: ["summary"],
    },
  };
  const plan = await invoke({ ...base, dryRun: true });
  expect(plan.envelope.plan).toMatchObject({
    headlessReadiness: "needs --allow-host-steps",
    inputs: ["greeting"],
    questions: [{ id: "pick", answered: true }],
    outputSchema: "validates the final synthesis step",
  });
  expect(plan.envelope.plan.hostSteps.map((step: { id: string }) => step.id)).toEqual([
    "say",
    "peek",
  ]);
  const refused = await invoke(base);
  expect(refused).toMatchObject({
    status: 2,
    envelope: { outcome: "approval_blocked", error: { code: "HOST_STEPS_NOT_ALLOWED" } },
  });
  expect(refused.envelope.error.message).toContain("--allow-host-steps");
  const unanswered = await invoke({ ...base, inputs: { greeting: "hello" }, allowHostSteps: true });
  expect(unanswered).toMatchObject({ status: 1, envelope: { error: { code: "INPUT_REQUIRED" } } });
  calls.length = 0;
  const run = await invoke({ ...base, allowHostSteps: true });
  expect(run).toMatchObject({ status: 0, envelope: { outcome: "completed" } });
  const { results, skipped, declined } = run.envelope.result;
  expect(results.say).toMatchObject({ exitCode: 0, stdout: "hello:scrubbed" });
  expect(String(results.peek)).toContain("NOTES-CONTENT");
  expect(results.bundle.say.stdout).toBe("hello:scrubbed");
  expect(results.review).toBe("reviewer-done");
  expect(results.pick).toBe("b");
  expect(results.final).toEqual({ summary: "synth-done" });
  expect(skipped).toEqual(["stage-3"]);
  expect(declined).toBeNull();
  expect(calls.map((call) => call.role)).not.toContain("runner");
  expect(calls.find((call) => call.role === "synth")?.prompt).toContain("CTX-MARKER");
}, 90000);

test("approval steps fail closed in headless runs", async () => {
  const run = await invoke({ targetType: "workflow", name: "gated" });
  expect(run).toMatchObject({
    status: 2,
    envelope: { outcome: "approval_blocked", error: { code: "APPROVAL_UNAVAILABLE" } },
  });
  expect(run.envelope).not.toHaveProperty("runId");
}, 60000);

test("saved specialists delegate only to their declared delegates, inside nested workflows too", async () => {
  calls.length = 0;
  const run = await invoke({ targetType: "workflow", name: "delegated" });
  expect(run).toMatchObject({ status: 0, envelope: { outcome: "completed" } });
  const { results } = run.envelope.result;
  expect(results.inner).toEqual({ "stage-1": "reviewer-done" });
  expect(results["lead-step"]).toBe("lead:reviewer-done");
  expect(String(results["rogue-step"])).toContain("Delegate only to saved agents");
  const lead = calls.find((call) => call.role === "lead");
  expect(lead?.tools).toEqual(
    expect.arrayContaining(["agent", "get_subagent_result", "steer_subagent"]),
  );
  // The nested reviewer used its own saved model and tools, not its parent's.
  expect(
    calls
      .filter((call) => call.role === "reviewer")
      .every((call) => call.model === "specialist-model"),
  ).toBe(true);
  expect(
    calls.filter((call) => call.role === "reviewer").every((call) => !call.tools.includes("agent")),
  ).toBe(true);
  expect(calls.map((call) => call.role)).not.toContain("runner");
}, 90000);

test("budget-exhausted workflows resume and failed agents retry in their original session", async () => {
  const sessionId = crypto.randomUUID();
  const exhausted = await invoke({
    targetType: "workflow",
    name: "budgeted",
    sessionId,
    budget: { agentLaunches: { hard: 0 } },
  });
  expect(exhausted).toMatchObject({ status: 3, envelope: { outcome: "budget_exhausted" } });
  const resume = {
    targetType: "workflow",
    name: "budgeted",
    sessionId,
    mode: "resume",
    task: "",
    engineRunId: exhausted.envelope.runId,
    expectedDefinitionHash: exhausted.envelope.definitionHash,
    budget: { agentLaunches: { hard: 5 } },
  };
  // Raising a budget needs the user's explicit consent; without it the proposal stays pending.
  const unconfirmed = await invoke(resume);
  expect(unconfirmed).toMatchObject({ status: 2, envelope: { outcome: "approval_blocked" } });
  const resumed = await invoke({ ...resume, budgetConfirmed: true });
  expect(resumed).toMatchObject({ status: 0, envelope: { outcome: "completed" } });
  expect(JSON.stringify(resumed.envelope.result)).toContain("reviewer-done");

  const agentSession = crypto.randomUUID();
  const failed = await invoke({ targetType: "agent", name: "flaky", sessionId: agentSession });
  expect(failed.envelope.outcome).toBe("failed");
  expect(failed.envelope.runId).toBeString();
  const changed = await invoke({
    targetType: "agent",
    name: "flaky",
    sessionId: agentSession,
    mode: "retry",
    task: "",
    engineRunId: failed.envelope.runId,
    expectedDefinitionHash: "different",
  });
  expect(changed).toMatchObject({ status: 1, envelope: { error: { code: "DEFINITION_CHANGED" } } });
  const retried = await invoke({
    targetType: "agent",
    name: "flaky",
    sessionId: agentSession,
    mode: "retry",
    task: "",
    engineRunId: failed.envelope.runId,
    expectedDefinitionHash: failed.envelope.definitionHash,
  });
  expect(retried).toMatchObject({
    status: 0,
    envelope: { outcome: "completed", result: "flaky-done" },
  });
}, 120000);
