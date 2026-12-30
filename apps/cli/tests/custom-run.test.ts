import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CUSTOM_RUN_PI_ARGUMENTS,
  customRunWorkerArguments,
  parseCustomRunArguments,
  parseDuration,
  readBoundedUtf8,
  runCustomRun,
  runOwnedWorker,
  validateRunBudget,
} from "../src/cli/commands/custom-run.ts";
import {
  executeHeadlessTool,
  selectedProgress,
  standaloneUsage,
  terminalEnvelope,
  workerExtensionPaths,
} from "../src/harnesses/pi/resources/extensions/custom-run.mjs";
import { isApprovalBlocked } from "../src/harnesses/pi/resources/extensions/subagent-provider.ts";
import { createPiResourceArguments } from "../src/harnesses/pi/setup/resources.ts";
import type { AxonSafehouseSession, LaunchSpec } from "../src/launcher/contracts.ts";
import { EMBEDDED_PI_RESOURCES } from "../src/product/manifest.ts";

let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "axon-custom-run-"));
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function* bytes(...chunks: Uint8Array[]) {
  yield* chunks;
}
const request = { targetType: "agent", name: "reviewer" };

describe("headless task and option contract", () => {
  test("task inputs are exclusive, bounded, literal, and never read implicitly", async () => {
    let consumed = false;
    async function* input() {
      consumed = true;
      yield Buffer.from("stdin task");
    }
    await expect(
      parseCustomRunArguments(["agent", "reviewer", "--yes"], directory, input()),
    ).rejects.toThrow("exactly one");
    expect(consumed).toBe(false);
    const literal = '{literal} `$(no shell)` "quotes"\nsecond line';
    const parsed = await parseCustomRunArguments(
      ["agent", "reviewer", literal, "--yes"],
      directory,
      input(),
    );
    expect(parsed?.task).toBe(literal);
    expect(parsed?.agentRetries).toBe(0);
    expect(consumed).toBe(false);
    expect(
      (
        await parseCustomRunArguments(
          ["agent", "reviewer", "--task-stdin", "--yes"],
          directory,
          input(),
        )
      )?.task,
    ).toBe("stdin task");
    expect(consumed).toBe(true);
    for (const args of [
      ["task", "--task", "other"],
      ["--task", "", "--task-stdin"],
      ["--task", " "],
      ["one", "two"],
      ["a".repeat(64 * 1024 + 1)],
      ["\ud800"],
    ])
      await expect(
        parseCustomRunArguments(["agent", "reviewer", ...args, "--yes"], directory),
      ).rejects.toThrow();
  });

  test("paths resolve against invocation directory, not effective project", async () => {
    await writeFile(join(directory, "task.txt"), "file task\n");
    await writeFile(
      join(directory, "budget.json"),
      JSON.stringify({ tokens: { soft: 10, hard: 20 } }),
    );
    const parsed = await parseCustomRunArguments(
      [
        "workflow",
        "review-process",
        "--task-file",
        "task.txt",
        "--cwd",
        "..",
        "--yes",
        "--budget-file",
        "budget.json",
        "--output",
        "jsonl",
        "--concurrency",
        "1",
        "--timeout",
        "2m",
        "--agent-timeout",
        "5s",
        "--agent-retries",
        "2",
      ],
      directory,
    );
    expect(parsed).toMatchObject({
      task: "file task\n",
      cwd: await realpath(resolve(directory, "..")),
      output: "jsonl",
      concurrency: 1,
      timeoutMs: 120000,
      agentTimeoutMs: 5000,
      agentRetries: 2,
      budget: { tokens: { soft: 10, hard: 20 } },
    });
  });

  test("rejects invalid UTF-8, oversized streams, and non-regular input", async () => {
    await expect(readBoundedUtf8(bytes(Buffer.from([0xff])), 10)).rejects.toThrow("UTF-8");
    await expect(readBoundedUtf8(bytes(Buffer.from("123"), Buffer.from("456")), 5)).rejects.toThrow(
      "exceeds",
    );
    await writeFile(join(directory, "invalid-utf8.txt"), Buffer.from([0xc3, 0x28]));
    await expect(
      parseCustomRunArguments(
        ["agent", "reviewer", "--task-file", "invalid-utf8.txt", "--yes"],
        directory,
      ),
    ).rejects.toThrow("UTF-8");
    await expect(
      parseCustomRunArguments(["agent", "reviewer", "--task-file", directory, "--yes"], directory),
    ).rejects.toThrow();
    expect(await readBoundedUtf8(bytes(Buffer.from([0xc3]), Buffer.from([0xa9])), 2)).toBe("é");
  });

  test("enforces consent, target types, unsupported combinations, duplicates, and flag terminator", async () => {
    for (const args of [
      ["agent", "../path", "task", "--yes"],
      ["other", "reviewer", "task", "--yes"],
      ["agent", "reviewer", "task"],
      ["agent", "reviewer", "task", "--yes", "--yes"],
      ["agent", "reviewer", "task", "--yes", "--model", "provider/model:high"],
      ["workflow", "reviewer", "task", "--yes", "--model", "provider/model"],
      ["agent", "reviewer", "task", "--yes", "--agent-model", "reviewer=provider/model"],
      ["agent", "reviewer", "task", "--yes", "--thinking", "maximum"],
      ["agent", "reviewer", "task", "--yes", "--tools", "read,read"],
      ["agent", "reviewer", "task", "--yes", "--exclude-tools", ""],
      ["workflow", "reviewer", "task", "--yes", "--agent-model", "=provider/model"],
      [
        "workflow",
        "reviewer",
        "task",
        "--yes",
        "--agent-thinking",
        "a=high",
        "--agent-thinking",
        "a=low",
      ],
      ["workflow", "reviewer", "task", "--yes", "--input-json", "[]"],
      ["workflow", "reviewer", "task", "--yes", "--input-json", "{}", "--input-file", "x.json"],
      ["workflow", "reviewer", "task", "--dry-run", "--background"],
      ["agent", "reviewer", "task", "--yes", "--allow-host-steps"],
      ["workflow", "reviewer", "task", "--yes", "--confirm-budget"],
      ["agent", "reviewer", "task", "--yes", "--concurrency", "2"],
      ["agent", "reviewer", "task", "--yes", "--budget-file", "budget.json"],
      ["workflow", "reviewer", "task", "--yes", "--concurrency", "17"],
      ["agent", "reviewer", "task", "--yes", "--agent-retries", "-1"],
      ["agent", "reviewer", "task", "--yes", "--agent-retries", "1.5"],
      ["agent", "reviewer", "task", "--yes", "--output", "xml"],
    ])
      await expect(parseCustomRunArguments(args, directory)).rejects.toThrow();
    expect(
      (await parseCustomRunArguments(["agent", "reviewer", "task", "--dry-run"], directory))
        ?.dryRun,
    ).toBe(true);
    expect(
      (
        await parseCustomRunArguments(
          ["agent", "reviewer", "--yes", "--", "--literal-task"],
          directory,
        )
      )?.task,
    ).toBe("--literal-task");
    expect(
      await parseCustomRunArguments(["agent", "reviewer", "--help"], directory),
    ).toBeUndefined();
  });

  test("durations have explicit units and positive integer bounds", () => {
    expect(parseDuration("1ms")).toBe(1);
    expect(parseDuration("1h")).toBe(3600000);
    for (const value of ["0ms", "1.5s", "1", "-1s", "Infinitys", "9999999999999999h", "1S"]) {
      expect(() => parseDuration(value)).toThrow();
    }
  });

  test("budgets accept all dimensions but reject unknown keys, NaN, fractions, and non-increasing limits", () => {
    expect(
      validateRunBudget({
        tokens: { hard: 0 },
        costUsd: { soft: 0.01, hard: 1 },
        durationMs: { hard: 10 },
        agentLaunches: { hard: 3 },
      }),
    ).toHaveProperty("costUsd");
    for (const value of [
      [],
      null,
      { unknown: { hard: 1 } },
      { tokens: {} },
      { tokens: { max: 1 } },
      { tokens: { hard: 1.5 } },
      { tokens: { hard: -1 } },
      { costUsd: { hard: NaN } },
      { costUsd: { hard: Infinity } },
      { tokens: { soft: 1, hard: 1 } },
      { tokens: { soft: 2, hard: 1 } },
    ]) {
      expect(() => validateRunBudget(value)).toThrow();
    }
  });
});

describe("headless execution and result ownership", () => {
  test("only terminal completion can succeed; acceptance, recovery and budgets stay distinct", () => {
    expect(
      terminalEnvelope(request, {
        runId: "run-1",
        value: "done",
        run: { id: "run-1", state: "completed", usage: { tokens: 12 } },
      }),
    ).toMatchObject({
      runId: "run-1",
      outcome: "completed",
      result: "done",
      usage: { tokens: 12 },
    });
    for (const [state, outcome] of [
      ["running", "recovery_required"],
      ["budget_exhausted", "budget_exhausted"],
      ["awaiting_approval", "approval_blocked"],
      ["partial", "partial"],
      ["failed", "failed"],
      ["stopped", "cancelled"],
    ]) {
      expect(terminalEnvelope(request, { id: "run-2", state })).toMatchObject({
        runId: "run-2",
        outcome,
      });
    }
    expect(terminalEnvelope(request, { state: "completed" }, true).outcome).toBe("failed");
  });

  test("prelaunch failures invent no run IDs and diagnostics do not leak requests or credentials", () => {
    const envelope = terminalEnvelope(
      request,
      {
        error: { code: "BAD", message: "secret-token", prompt: "private task" },
        request: "private",
      },
      true,
    );
    expect(envelope).not.toHaveProperty("runId");
    expect(JSON.stringify(envelope)).not.toContain("secret-token");
    expect(JSON.stringify(envelope)).not.toContain("private");
    expect(
      selectedProgress({
        runId: "run",
        request: "secret",
        run: {
          id: "run",
          state: "running",
          prompt: "private",
          agents: [{ id: "child", state: "running", prompt: "secret" }],
        },
      }),
    ).toEqual({
      runId: "run",
      state: "running",
      agents: [{ id: "child", state: "running", label: undefined }],
    });
    expect(
      terminalEnvelope(request, { id: "run", state: "completed" }, false, {
        outcome: "timeout",
        code: "TIMEOUT",
      }).outcome,
    ).toBe("timeout");
  });

  function sessionFixture(options: { blocked?: boolean; fail?: boolean; disabled?: boolean } = {}) {
    const calls: string[] = [];
    let receivedSignal: AbortSignal | undefined;
    const session = {
      getActiveToolNames: () => (options.disabled ? [] : ["workflow"]),
      getCallableToolNames: () => [],
      extensionRunner: {
        getAllRegisteredTools: () => [
          {
            definition: {
              name: "workflow",
              async execute(
                _id: string,
                input: unknown,
                signal: AbortSignal,
                update: (value: unknown) => void,
                ctx: { headless: boolean },
              ) {
                calls.push("execute");
                receivedSignal = signal;
                expect(input).toEqual({ foreground: true });
                expect(ctx.headless).toBe(true);
                if (options.fail)
                  throw Object.assign(new Error("secret task/provider data"), {
                    code: "CANCELLED",
                  });
                update?.({ details: { runId: "run", run: { state: "running" } } });
                return {
                  content: [{ type: "text", text: "done" }],
                  details: { runId: "run", state: "completed" },
                };
              },
            },
          },
        ],
        emitToolCall: async () => {
          calls.push("tool_call");
          return options.blocked ? { block: true } : undefined;
        },
        createToolContext: () => ({}),
        emitToolResult: async () => {
          calls.push("tool_result");
        },
      },
    };
    return { session, calls, signal: () => receivedSignal };
  }

  test("executes deterministic foreground tool with both policy hooks and cancellation signal, without a parent model call", async () => {
    const fixture = sessionFixture();
    const controller = new AbortController();
    const updates: unknown[] = [];
    const result = await executeHeadlessTool(
      fixture.session,
      "workflow",
      { foreground: true },
      controller.signal,
      (update: unknown) => updates.push(update),
    );
    expect(fixture.calls).toEqual(["tool_call", "execute", "tool_result"]);
    expect(fixture.signal()).toBe(controller.signal);
    expect(result.isError).toBe(false);
    expect(updates).toHaveLength(1);
  });

  test("cannot execute denied, inactive or already-cancelled tools", async () => {
    const denied = sessionFixture({ blocked: true });
    await expect(executeHeadlessTool(denied.session, "workflow", {}, undefined)).rejects.toThrow();
    expect(denied.calls).toEqual(["tool_call"]);
    const disabled = sessionFixture({ disabled: true });
    await expect(
      executeHeadlessTool(disabled.session, "workflow", {}, undefined),
    ).rejects.toThrow();
    expect(disabled.calls).toEqual([]);
    const cancelled = sessionFixture();
    await expect(
      executeHeadlessTool(cancelled.session, "workflow", {}, AbortSignal.abort()),
    ).rejects.toThrow();
    expect(cancelled.calls).not.toContain("execute");
  });

  test("failed tools still run result hooks, preserving structured engine failures", async () => {
    const fixture = sessionFixture({ fail: true });
    const result = await executeHeadlessTool(
      fixture.session,
      "workflow",
      { foreground: true },
      new AbortController().signal,
    );
    expect(fixture.calls).toEqual(["tool_call", "execute", "tool_result"]);
    expect(result.isError).toBe(true);
    expect(result.details.error?.code).toBe("CANCELLED");
    expect(JSON.stringify(result)).not.toContain("secret task");
  });
});

test("owned worker cancels deadlines, retains allocated IDs, and emits only final JSON", async () => {
  const stdout = process.stdout.write;
  const previousExitCode = process.exitCode;
  const output: string[] = [];
  process.stdout.write = ((chunk: string | Uint8Array) => {
    output.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    await runOwnedWorker(
      {
        executable: Bun.which("node")!,
        arguments: [
          "-e",
          `
      process.stdout.write(JSON.stringify({ type: "progress", targetType: "agent", name: "reviewer", runId: "allocated-run", state: "running" }) + "\\n");
      setInterval(() => {}, 1000);
    `,
        ],
        cwd: directory,
        environment: process.env,
      },
      {
        targetType: "agent",
        name: "reviewer",
        task: "literal input",
        cwd: directory,
        output: "json",
        dryRun: false,
        agentRetries: 0,
        // Leave room for a cold Node start, or the deadline precedes the allocated run ID.
        timeoutMs: 1_500,
      },
    );
    expect(process.exitCode).toBe(124);
    const lines = output.join("").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      outcome: "timeout",
      runId: "allocated-run",
      error: { code: "TIMEOUT" },
    });
  } finally {
    process.stdout.write = stdout;
    process.exitCode = previousExitCode ?? 0;
  }
});

test("real SDK worker dry-run uses protected preparation without model calls", async () => {
  const agentDirectory = join(directory, "managed");
  const extensionDirectory = resolve(import.meta.dir, "../src/harnesses/pi/resources/extensions");
  const engineDirectory = resolve(
    dirname(fileURLToPath(import.meta.resolve("pi-extensible-workflows"))),
    "../..",
  );
  await mkdir(join(agentDirectory, "npm/node_modules"), { recursive: true });
  await mkdir(join(agentDirectory, "agents"), { recursive: true });
  await symlink(engineDirectory, join(agentDirectory, "npm/node_modules/pi-extensible-workflows"));
  await writeFile(
    join(agentDirectory, "settings.json"),
    JSON.stringify({
      packages: [engineDirectory],
      defaultProvider: "litellm",
      defaultModel: "fixture",
      defaultThinkingLevel: "off",
    }),
  );
  await writeFile(
    join(agentDirectory, "agents/reviewer.md"),
    "---\ndescription: Inspect delegated inputs.\ntools: [read]\n---\n\nInspect the task and report evidence.\n",
  );
  const providerPath = join(agentDirectory, "fixture-provider.mjs");
  await writeFile(
    providerPath,
    `export default function(pi) {
    pi.registerProvider("litellm", {
      baseUrl: "http://127.0.0.1:9/v1", apiKey: "test-only", api: "openai-completions",
      models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 4096, maxTokens: 1024 }]
    });
  }`,
  );
  const worker = join(extensionDirectory, "custom-run.mjs");
  const resourceArguments = [
    "--extension",
    providerPath,
    ...[
      "custom-agents.ts",
      "custom-workflows.ts",
      "subagent-provider.ts",
      "axon.ts",
      "terminal-permissions.mjs",
    ].flatMap((name) => ["--extension", join(extensionDirectory, name)]),
  ];
  // Each invocation loads a fresh SDK and transpiles managed extensions. Keep the
  // worker deadline below the process deadline so timeout envelopes can flush.
  const workerTimeoutMs = 30_000;
  const processTimeoutMs = workerTimeoutMs + 5_000;
  async function invoke(targetType: "agent" | "workflow", dryRun = true) {
    const child = Bun.spawn(
      [
        Bun.which("node")!,
        worker,
        fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")),
        ...resourceArguments,
      ],
      {
        cwd: directory,
        // The engine keeps run journals under $HOME/.pi/workflows; keep them in the fixture.
        env: {
          ...process.env,
          HOME: directory,
          PI_CODING_AGENT_DIR: agentDirectory,
          PI_AXON_SAFEHOUSE: "safehouse",
          PI_AXON_CONFIG_REFRESH_ENABLED: "false",
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        timeout: processTimeoutMs,
        killSignal: "SIGKILL",
      },
    );
    child.stdin.write(
      JSON.stringify({
        targetType,
        name: "reviewer",
        task: "Do not contact any model.",
        cwd: await realpath(directory),
        dryRun,
        output: "json",
        agentRetries: 3,
        timeoutMs: workerTimeoutMs,
        ...(targetType === "workflow"
          ? { concurrency: 1, budget: { agentLaunches: { hard: 4 } } }
          : {}),
      }),
    );
    child.stdin.end();
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { status, stdout, stderr, envelope: JSON.parse(stdout.trim().split("\n").at(-1)!) };
  }
  const agentRun = await invoke("agent");
  expect(agentRun).toMatchObject({ status: 0 });
  expect(agentRun.envelope).toMatchObject({
    outcome: "dry_run",
    plan: { agents: [{ name: "reviewer", model: "litellm/fixture", tools: ["read"] }] },
  });
  expect(agentRun.envelope).not.toHaveProperty("runId");
  await mkdir(join(agentDirectory, "custom-workflows"), { recursive: true });
  await mkdir(join(agentDirectory, "pi-extensible-workflows"), { recursive: true });
  await writeFile(
    join(agentDirectory, "pi-extensible-workflows/settings.json"),
    JSON.stringify({
      concurrency: 3,
      worktreeSetup: ["exit 99"],
    }),
  );
  await writeFile(
    join(agentDirectory, "custom-workflows/reviewer.json"),
    JSON.stringify({
      schemaVersion: 1,
      name: "reviewer",
      description: "Review then combine results.",
      stages: [
        {
          mode: "parallel",
          steps: [
            { agent: "reviewer", task: "Inspect first input." },
            { agent: "reviewer", task: "Inspect second input." },
          ],
        },
        { mode: "sequential", steps: [{ agent: "reviewer", task: "Combine completed results." }] },
      ],
    }),
  );
  const workflowRun = await invoke("workflow");
  expect(workflowRun).toMatchObject({ status: 0 });
  expect(workflowRun.envelope).toMatchObject({
    outcome: "dry_run",
    plan: {
      concurrency: 1,
      synthesis: true,
      budget: { agentLaunches: { hard: 4 } },
    },
  });
  expect(workflowRun.envelope.plan.stages).toHaveLength(2);
  // No managed LiteLLM provider is installed in this fixture. Actual execution
  // must stop before prompting a child, even with retries explicitly requested.
  const unprotected = await invoke("agent", false);
  expect(unprotected).toMatchObject({
    status: 4,
    envelope: {
      outcome: "recovery_required",
      error: { code: "RESUME_INCOMPATIBLE" },
    },
  });
  expect(unprotected.envelope.runId).toBeString();
  const persistedStatus = JSON.parse(
    await readFile(
      join(agentDirectory, "subagents", unprotected.envelope.runId, "status.json"),
      "utf8",
    ),
  );
  expect(persistedStatus.attempts).toBe(1);
  // Three sequential workers must finish (or hit their own deadlines) before
  // Bun times out the test and sends SIGTERM to the currently running worker.
}, 110_000);

test("CLI routes saved runs before Pi forwarding and emits parse errors as clean JSON", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "run",
      join(import.meta.dir, "../src/index.ts"),
      "pi",
      "run",
      "agent",
      "reviewer",
      "--output",
      "json",
    ],
    {
      cwd: directory,
      env: {
        ...process.env,
        AXON_HOME: join(directory, "unauthenticated"),
        AXON_STARTUP_UPDATE: "0",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [status, stdout] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(status).toBe(120);
  expect(JSON.parse(stdout)).toMatchObject({
    type: "result",
    targetType: "agent",
    name: "reviewer",
    outcome: "failed",
    error: { code: "USAGE" },
  });
});
describe("headless worker launch contract", () => {
  test("the materialized worker is the entry point, never one of its own extensions", () => {
    const launch = [
      "--extension",
      "/rt/pi/extensions/axon.ts",
      "--extension",
      "/rt/pi/extensions/custom-run.mjs",
      "--extension",
      "/rt/pi/extensions/subagent-provider.ts",
      "--print",
      "--no-session",
    ];
    expect(customRunWorkerArguments(launch)).toEqual({
      worker: "/rt/pi/extensions/custom-run.mjs",
      arguments: [
        "--extension",
        "/rt/pi/extensions/axon.ts",
        "--extension",
        "/rt/pi/extensions/subagent-provider.ts",
        "--print",
        "--no-session",
      ],
    });
    expect(
      customRunWorkerArguments(["--extension", "/rt/pi/extensions/other.mjs"]),
    ).toBeUndefined();
    expect(workerExtensionPaths(["/rt/a.ts", "/rt/custom-run.mjs"], "/rt/custom-run.mjs")).toEqual([
      "/rt/a.ts",
    ]);
  });

  test("standalone usage reports the engine's accounting in the workflow budget shape", () => {
    expect(
      standaloneUsage({
        attempts: 2,
        startedAt: 1000,
        finishedAt: 1750,
        progress: { accounting: { input: 20, output: 5, cacheRead: 3, cacheWrite: 0, cost: 0.01 } },
      }),
    ).toEqual({ tokens: 25, costUsd: 0.01, durationMs: 750, agentLaunches: 2 });
    expect(standaloneUsage({ id: "run", state: "completed" })).toBeUndefined();
  });

  test("only structured terminal approval blocks stop a run", () => {
    expect(
      isApprovalBlocked({
        category: "terminal",
        stage: "approval",
        outcome: "blocked",
        reason: "approval_unavailable",
      }),
    ).toBe(true);
    expect(
      isApprovalBlocked({
        category: "terminal",
        stage: "decision",
        outcome: "blocked",
        reason: "blocked_command",
      }),
    ).toBe(false);
    expect(isApprovalBlocked(undefined)).toBe(false);
  });
});

test("real SDK worker executes from the launcher's managed arguments, reports usage, and stops on unobtainable approval", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "axon-custom-exec-")));
  const agentDirectory = join(root, "managed");
  const project = join(root, "project");
  const runtime = join(root, "runtime");
  const marker = join(project, "approval-marker");
  const calls: { model: string; tools: string[] }[] = [];
  const reply = "fixture-complete";
  const server = createServer(async (request, response) => {
    const body: Buffer[] = [];
    for await (const chunk of request) body.push(chunk as Buffer);
    if (!request.url?.endsWith("/chat/completions")) {
      response.writeHead(404).end();
      return;
    }
    const input = JSON.parse(Buffer.concat(body).toString()) as {
      model: string;
      messages: { role: string; content: unknown; tool_call_id?: string }[];
      tools?: { function: { name: string } }[];
    };
    const tools = (input.tools ?? []).map((tool) => tool.function.name);
    calls.push({ model: input.model, tools });
    const answered = input.messages.some((message) => message.role === "tool");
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
    const call = (name: string, args: unknown) => {
      send({
        tool_calls: [
          {
            index: 0,
            id: `call-${name}`,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      });
      send({}, "tool_calls");
    };
    if (!answered && tools.includes("bash"))
      call("bash", { command: `touch ${JSON.stringify(marker)}`, requires_approval: true });
    else if (!answered && tools.includes("workflow_result"))
      call("workflow_result", { result: reply });
    else {
      send({ content: reply });
      send({}, "stop");
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    for (const path of ["npm/node_modules", "extensions", "agents"])
      await mkdir(join(agentDirectory, path), { recursive: true });
    await mkdir(project);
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
    await writeFile(
      join(agentDirectory, "agents/reviewer.md"),
      "---\ndescription: Review inputs.\nmodel: fixture/specialist-model\ntools: [read]\n---\n\nReview the task.\n",
    );
    await writeFile(
      join(agentDirectory, "agents/runner.md"),
      "---\ndescription: Run commands.\ntools: [bash]\n---\n\nRun the task.\n",
    );

    // Materialize managed resources exactly as setup does, then build the launcher's argument list.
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
    const launchArguments = [
      ...createPiResourceArguments(runtime, resources),
      ...CUSTOM_RUN_PI_ARGUMENTS,
    ];
    const launch = customRunWorkerArguments(launchArguments)!;
    expect(launch.arguments).not.toContain(launch.worker);
    const sdk = await realpath(
      fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")),
    );

    async function invoke(
      name: string,
      task: string,
      options: { dryRun?: boolean; selfLoaded?: boolean } = {},
    ) {
      const child = Bun.spawn(
        [
          Bun.which("node")!,
          launch.worker,
          sdk,
          ...(options.selfLoaded ? launchArguments : launch.arguments),
        ],
        {
          cwd: project,
          env: {
            ...process.env,
            HOME: root,
            PI_CODING_AGENT_DIR: agentDirectory,
            PI_AXON_SAFEHOUSE: "safehouse",
            PI_AXON_CONFIG_REFRESH_ENABLED: "false",
            LITELLM_OFFLINE: "1",
            LITELLM_ENABLE_MCP: "0",
          },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      child.stdin.write(
        JSON.stringify({
          targetType: "agent",
          name,
          task,
          cwd: project,
          output: "json",
          dryRun: options.dryRun ?? false,
          agentRetries: 0,
          timeoutMs: 15000,
        }),
      );
      child.stdin.end();
      const [status, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { status, stderr, envelope: JSON.parse(stdout.trim().split("\n").at(-1)!) };
    }

    const completed = await invoke("reviewer", "Review the fixture.");
    expect(completed).toMatchObject({
      status: 0,
      envelope: {
        outcome: "completed",
        result: reply,
        usage: { tokens: 25, costUsd: 0, agentLaunches: 1 },
      },
    });
    expect(completed.envelope.usage.durationMs).toBeGreaterThanOrEqual(0);
    expect(calls[0]).toEqual({ model: "specialist-model", tools: ["read", "workflow_result"] });

    const blocked = await invoke("runner", "Run the fixture command.");
    expect(blocked).toMatchObject({
      status: 2,
      envelope: { outcome: "approval_blocked", error: { code: "APPROVAL_BLOCKED" } },
    });
    expect(blocked.envelope.runId).toBeString();
    await expect(stat(marker)).rejects.toThrow();

    // Even when handed its own extension path, the worker never re-enters itself.
    const selfLoaded = await invoke("reviewer", "Plan only.", { dryRun: true, selfLoaded: true });
    expect(selfLoaded).toMatchObject({ status: 0, envelope: { outcome: "dry_run" } });
  } finally {
    server.closeAllConnections();
    await new Promise((closed) => server.close(closed));
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

describe("initialization deadline and stdout ownership", () => {
  const timedRun = ["agent", "reviewer", "Task", "--yes", "--output", "json", "--timeout", "100ms"];
  async function captured(run: () => Promise<void>) {
    const [stdoutWrite, stderrWrite, exitCode] = [
      process.stdout.write,
      process.stderr.write,
      process.exitCode,
    ];
    const stdout: string[] = [];
    const stderr: string[] = [];
    const sink = (target: string[]) =>
      ((chunk: string | Uint8Array) => {
        target.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }) as typeof process.stdout.write;
    process.stdout.write = sink(stdout);
    process.stderr.write = sink(stderr);
    const capture = process.stdout.write;
    try {
      const started = Date.now();
      await run();
      return {
        stdout,
        stderr,
        elapsedMs: Date.now() - started,
        exitCode: process.exitCode,
        capture,
      };
    } finally {
      await Bun.sleep(100);
      process.stdout.write = stdoutWrite;
      process.stderr.write = stderrWrite;
      process.exitCode = exitCode ?? 0;
    }
  }

  test("an authentication step that ignores cancellation cannot outlive the deadline", async () => {
    const exits: number[] = [];
    const result = await captured(() =>
      runCustomRun(timedRun, false, {
        authenticate: () => new Promise(() => {}),
        forceExit: (code) => exits.push(code),
        cleanupGraceMs: 50,
      }),
    );
    expect(result.elapsedMs).toBeLessThan(2000);
    expect(result.exitCode).toBe(124);
    expect(result.stdout).toHaveLength(1);
    expect(JSON.parse(result.stdout[0]!)).toMatchObject({
      outcome: "timeout",
      error: { code: "TIMEOUT" },
    });
    expect(exits).toEqual([124]);
  });

  test("slow setup is stopped through Safehouse disposal and its output never reaches stdout", async () => {
    const exits: number[] = [];
    let disposals = 0;
    let disposed!: () => void;
    const disposal = new Promise<void>((done) => {
      disposed = done;
    });
    const session = {
      disabled: false,
      dispose: () => {
        disposals += 1;
        disposed();
      },
    } as unknown as AxonSafehouseSession;
    let stdoutDuringCleanup: unknown;
    const result = await captured(() =>
      runCustomRun(timedRun, false, {
        authenticate: async () => "verified",
        withSafehouse: async (context, operation) => {
          try {
            await operation({ ...context, axonSafehouse: session });
          } finally {
            session.dispose();
          }
        },
        prepareWorker: async () => {
          process.stdout.write("added 120 packages in 3s\n");
          await disposal;
          stdoutDuringCleanup = process.stdout.write;
          throw new Error("Axon Safehouse session was closed");
        },
        runWorker: async () => {
          throw new Error("The worker must not start after the deadline.");
        },
        forceExit: (code) => exits.push(code),
        cleanupGraceMs: 1000,
      }),
    );
    expect(result.exitCode).toBe(124);
    expect(result.stdout).toHaveLength(1);
    expect(JSON.parse(result.stdout[0]!)).toMatchObject({ outcome: "timeout" });
    expect(result.stderr.join("")).toContain("added 120 packages");
    expect(disposals).toBeGreaterThanOrEqual(1);
    expect(stdoutDuringCleanup).not.toBe(result.capture);
    expect(exits).toEqual([]);
  });

  test("once the worker starts, it owns the remaining deadline", async () => {
    const result = await captured(() =>
      runCustomRun(timedRun, false, {
        authenticate: async () => "verified",
        withSafehouse: async (context, operation) =>
          operation({
            ...context,
            axonSafehouse: { disabled: false, dispose() {} } as unknown as AxonSafehouseSession,
          }),
        prepareWorker: async () => ({ specification: {} as LaunchSpec, dispose() {} }),
        runWorker: async (_specification, request, options) => {
          await Bun.sleep(250);
          options.write?.(
            `${JSON.stringify({ type: "result", targetType: request.targetType, name: request.name, outcome: "completed" })}\n`,
          );
        },
      }),
    );
    expect(result.exitCode).not.toBe(124);
    expect(result.stdout.map((line) => JSON.parse(line).outcome)).toEqual(["completed"]);
  });
});
