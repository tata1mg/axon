import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SPAN_INTERACTION, SPAN_TOOL } from "../src/attributes.ts";
import type { OrgTelemetryConfig } from "../src/config.ts";
import {
  boundedContent,
  MAX_CONTENT_CHARACTERS,
  redactContent,
  textMessages,
} from "../src/content.ts";
import { createPiOrgTelemetry } from "../src/index.ts";
import {
  formatTraceparent,
  parseTraceparent,
  TRACE_CONTEXT_CHANNEL,
  TRACEPARENT_ENV,
  type TraceContextAccessor,
} from "../src/trace-context.ts";
import { createTestRuntime } from "./helpers.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

const PARENT_TRACE = "0af7651916cd43dd8448eb211c80319c";
const PARENT_TOOL = "b7ad6b7169203331";

const config: OrgTelemetryConfig = {
  protocol: "http/protobuf",
  serviceName: "pi-coding-agent",
  resourceAttributes: {},
  sampleRatio: 1,
  metricExportIntervalMs: 10_000,
  diagnostics: false,
  maxQueueSize: 2_048,
  maxExportBatchSize: 256,
  scheduledDelayMs: 1_000,
  exportTimeoutMs: 3_000,
  shutdownTimeoutMs: 2_000,
  captureContent: true,
};

let savedTraceparent: string | undefined;
let savedLink: string | undefined;
let savedAgentNames: [string | undefined, string | undefined];
beforeEach(() => {
  savedTraceparent = process.env[TRACEPARENT_ENV];
  savedLink = process.env["PI_AXON_LANGFUSE_LINK"];
  delete process.env["PI_AXON_LANGFUSE_LINK"];
  savedAgentNames = [process.env["PI_AXON_AGENT_NAME"], process.env["PI_AXON_SUBAGENT_NAME"]];
  delete process.env[TRACEPARENT_ENV];
  delete process.env["PI_AXON_AGENT_NAME"];
  delete process.env["PI_AXON_SUBAGENT_NAME"];
});
afterEach(() => {
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  restore(TRACEPARENT_ENV, savedTraceparent);
  restore("PI_AXON_LANGFUSE_LINK", savedLink);
  restore("PI_AXON_AGENT_NAME", savedAgentNames[0]);
  restore("PI_AXON_SUBAGENT_NAME", savedAgentNames[1]);
});

function context(): ExtensionContext {
  return {
    cwd: "/work/project",
    mode: "print",
    hasUI: false,
    sessionManager: {
      getSessionId: () => "session-1",
      getSessionFile: () => "/work/.pi/sessions/session-1.jsonl",
    },
    model: { id: "gpt-5", provider: "openai", contextWindow: 200_000 },
    getContextUsage: () => undefined,
  } as unknown as ExtensionContext;
}

function harness(overrides: Partial<OrgTelemetryConfig> = {}) {
  const fixture = createTestRuntime({ reservable: true });
  const handlers = new Map<string, Handler>();
  let accessor: TraceContextAccessor | undefined;
  createPiOrgTelemetry({
    resolveConfig: () => ({ ...config, ...overrides }),
    resolveIdentity: async () => ({ userId: "dev@example.com", source: "git_email" }),
    resolveRepoSlug: async () => undefined,
    readPiVersion: async () => undefined,
    createRuntime: () => ({ ...fixture.runtime, async shutdown() {} }),
  })({
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
    getAllTools: () => [],
    events: {
      on: () => () => {},
      emit(channel: string, data: unknown) {
        if (channel === TRACE_CONTEXT_CHANNEL) accessor = data as TraceContextAccessor;
      },
    },
  } as unknown as ExtensionAPI);
  const emit = async (event: string, payload: Record<string, unknown> = {}) =>
    handlers.get(event)?.({ type: event, ...payload }, context());
  return { fixture, emit, accessor: () => accessor };
}

test("content capture puts the prompt, answer, and tool arguments and results on their spans", async () => {
  process.env["PI_AXON_LANGFUSE_LINK"] = "true";
  const { fixture, emit, accessor } = harness();
  await emit("session_start", { reason: "startup" });
  await emit("before_agent_start", { messageType: "user", prompt: "find the docs" });
  await emit("agent_start");
  await emit("tool_execution_start", {
    toolCallId: "call-1",
    toolName: "web_search",
    args: { query: "pi docs", token: "sk-abcdefghijklmnopqrstuv" },
  });
  await emit("tool_execution_end", {
    toolCallId: "call-1",
    toolName: "web_search",
    result: { content: [{ type: "text", text: "3 results" }] },
    isError: false,
  });
  await emit("message_end", {
    message: {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Here are the docs" }],
    },
  });
  const agent = accessor()?.agent();
  await emit("agent_end", { messages: [] });
  await emit("agent_settled");

  const interaction = fixture.spans().find((span) => span.name === SPAN_INTERACTION);
  const tool = fixture.spans().find((span) => span.name === `${SPAN_TOOL} web_search`);
  expect(JSON.parse(String(interaction?.attributes["gen_ai.input.messages"]))).toEqual([
    { role: "user", parts: [{ type: "text", content: "find the docs" }] },
  ]);
  expect(JSON.parse(String(interaction?.attributes["gen_ai.output.messages"]))).toEqual([
    {
      role: "assistant",
      parts: [{ type: "text", content: "Here are the docs" }],
      finish_reason: "stop",
    },
  ]);
  expect(tool?.attributes["gen_ai.tool.call.arguments"]).toBe(
    '{"query":"pi docs","token":"<redacted>"}',
  );
  expect(tool?.attributes["gen_ai.tool.call.result"]).toBe("3 results");
  // Linked: the backend forwards exactly these spans to Langfuse.
  expect(interaction?.attributes["axon.langfuse.linked"]).toBe(true);
  expect(tool?.attributes["axon.langfuse.linked"]).toBe(true);
  // Langfuse never receives the turn spans, so a top-level tool names its agent.
  expect(tool?.attributes["axon.observation.parent_id"]).toBe(interaction?.spanContext().spanId);
  if (!interaction) throw new Error("no interaction span");
  expect(agent).toEqual({
    traceId: interaction.spanContext().traceId,
    spanId: interaction.spanContext().spanId,
    subagent: false,
  });
});

test("without the policy, spans carry no content", async () => {
  const { fixture, emit } = harness({ captureContent: false });
  await emit("session_start", { reason: "startup" });
  await emit("before_agent_start", { messageType: "user", prompt: "private prompt" });
  await emit("tool_execution_start", { toolCallId: "c", toolName: "read", args: { path: "x" } });
  await emit("tool_execution_end", {
    toolCallId: "c",
    toolName: "read",
    result: { content: [{ type: "text", text: "private file" }] },
    isError: false,
  });
  await emit("agent_settled");
  const exported = JSON.stringify(fixture.spans().map((span) => span.attributes));
  expect(exported).not.toContain("private");
  // Not linked (the backend does not forward to Langfuse): nothing is marked for it.
  expect(exported).not.toContain("axon.langfuse.linked");
  expect(exported).not.toContain("gen_ai.input.messages");
});

test("ids reserved before a prompt starts are the ids its interaction span gets", async () => {
  const { fixture, emit, accessor } = harness();
  await emit("session_start", { reason: "startup" });
  // Session naming's request runs on `input`, before the interaction exists.
  expect(accessor()?.agent()).toBeUndefined();
  const reserved = accessor()?.agent({ reserve: true });
  expect(reserved?.traceId).toMatch(/^[0-9a-f]{32}$/);
  expect(reserved?.spanId).toMatch(/^[0-9a-f]{16}$/);
  expect(accessor()?.agent({ reserve: true })).toEqual(reserved);

  await emit("before_agent_start", { messageType: "user", prompt: "name me" });
  expect(accessor()?.agent()).toEqual(reserved);
  await emit("agent_settled");
  await emit("before_agent_start", { messageType: "user", prompt: "again" });
  // A reservation is used once.
  expect(accessor()?.agent()?.spanId).not.toBe(reserved?.spanId);
  await emit("agent_settled");

  const interactions = fixture.spans().filter((span) => span.name === SPAN_INTERACTION);
  expect(interactions[0]?.spanContext()).toMatchObject({
    traceId: reserved?.traceId,
    spanId: reserved?.spanId,
  });
  expect(interactions[1]?.spanContext().traceId).not.toBe(reserved?.traceId);
});

test("a running tool hands its span to child processes, and a subagent continues that trace", async () => {
  const parent = harness();
  await parent.emit("session_start", { reason: "startup" });
  await parent.emit("before_agent_start", { messageType: "user", prompt: "delegate" });
  const agent = parent.accessor()?.agent();
  await parent.emit("tool_execution_start", { toolCallId: "a", toolName: "subagent", args: {} });
  const toolSpan = parent.accessor()?.toolSpanId("a");
  expect(process.env[TRACEPARENT_ENV]).toBe(`00-${agent?.traceId}-${toolSpan}-01`);
  // A nested call under the running tool is the innermost owner of new processes.
  await parent.emit("tool_execution_start", {
    toolCallId: "a.1",
    toolName: "bash",
    args: {},
    parentToolCallId: "a",
  });
  expect(process.env[TRACEPARENT_ENV]).toContain(parent.accessor()?.toolSpanId("a.1") ?? "none");
  // Independent tools in parallel: nobody owns new processes but the agent.
  await parent.emit("tool_execution_start", { toolCallId: "b", toolName: "read", args: {} });
  expect(process.env[TRACEPARENT_ENV]).toBe(`00-${agent?.traceId}-${agent?.spanId}-01`);
  for (const id of ["a.1", "b"]) {
    await parent.emit("tool_execution_end", { toolCallId: id, toolName: "x", isError: false });
  }
  expect(process.env[TRACEPARENT_ENV]).toBe(`00-${agent?.traceId}-${toolSpan}-01`);
  const handedDown = process.env[TRACEPARENT_ENV];

  process.env["PI_AXON_SUBAGENT_NAME"] = "docs-researcher";
  const child = harness();
  await child.emit("session_start", { reason: "startup" });
  await child.emit("before_agent_start", { messageType: "user", prompt: "research" });
  const childAgent = child.accessor()?.agent();
  expect(childAgent).toMatchObject({ traceId: agent?.traceId, subagent: true });
  await child.emit("agent_settled");
  await child.emit("session_shutdown", { reason: "quit" });
  // The child restores what it inherited for anything it starts afterwards.
  expect(process.env[TRACEPARENT_ENV]).toBe(handedDown);
  const childInteraction = child.fixture.spans().find((span) => span.name === SPAN_INTERACTION);
  expect(childInteraction?.parentSpanContext?.spanId).toBe(toolSpan);
  expect(childInteraction?.attributes["axon.agent.name"]).toBe("docs-researcher");

  await parent.emit("tool_execution_end", {
    toolCallId: "a",
    toolName: "subagent",
    isError: false,
  });
  await parent.emit("agent_settled");
  expect(process.env[TRACEPARENT_ENV]).toBeUndefined();
});

test("an unsampled parent trace hands out no ids, so nothing links to spans never exported", async () => {
  process.env[TRACEPARENT_ENV] = `00-${PARENT_TRACE}-${PARENT_TOOL}-00`;
  const child = harness();
  await child.emit("session_start", { reason: "startup" });
  expect(child.accessor()?.agent({ reserve: true })).toBeUndefined();
  await child.emit("before_agent_start", { messageType: "user", prompt: "x" });
  expect(child.accessor()?.agent()).toBeUndefined();
});

test("traceparent parsing rejects malformed and all-zero ids", () => {
  const parsed = parseTraceparent(`00-${PARENT_TRACE}-${PARENT_TOOL}-01`);
  expect(parsed).toEqual({
    traceId: PARENT_TRACE,
    spanId: PARENT_TOOL,
    traceFlags: 1,
    isRemote: true,
  });
  expect(parsed && formatTraceparent(parsed)).toBe(`00-${PARENT_TRACE}-${PARENT_TOOL}-01`);
  for (const value of [
    undefined,
    "",
    `01-${PARENT_TRACE}-${PARENT_TOOL}-01`,
    `00-${"0".repeat(32)}-${PARENT_TOOL}-01`,
    `00-${PARENT_TRACE}-${"0".repeat(16)}-01`,
    `00-${PARENT_TRACE.toUpperCase()}-${PARENT_TOOL}-01`,
  ]) {
    expect(parseTraceparent(value)).toBeUndefined();
  }
});

test("content is bounded and credentials are redacted, including one cut at the limit", () => {
  expect(redactContent("Authorization: Bearer abcdefghijklmnop")).toBe(
    "Authorization: Bearer <redacted>",
  );
  expect(redactContent('{"password": "hunter2", "user": "me"}')).toBe(
    '{"password": <redacted>, "user": "me"}',
  );
  expect(redactContent("https://user:pass@example.test/x")).toBe(
    "https://<credentials>@example.test/x",
  );
  expect(redactContent("key sk-lf-0123456789abcdef0123 and AKIAABCDEFGHIJKLMNOP")).toBe(
    "key <redacted> and <redacted>",
  );
  const secret = "sk-abcdefghijklmnopqrstuvwxyz";
  const long = `${"x".repeat(MAX_CONTENT_CHARACTERS - 5)}${secret}${"y".repeat(100)}`;
  const bounded = boundedContent(long);
  expect(bounded).not.toContain("sk-abc");
  expect(bounded).toEndWith(`[truncated ${long.length - MAX_CONTENT_CHARACTERS} characters]`);
});

test("message JSON stays parseable within the attribute limit for escape-heavy text", () => {
  // Two in three characters escape to six: unfiltered, the bounded text would exceed the limit.
  const nasty = `${"\u0001\u001ba".repeat(15_000)}\ud800 done`;
  const json = textMessages("assistant", nasty);
  // The span attribute limit under content capture; a longer value would be cut mid-JSON.
  expect(json.length).toBeLessThan(131_072);
  const [message] = JSON.parse(json) as [{ parts: [{ content: string }] }];
  expect(message.parts[0].content).not.toContain("\u001b");
  expect(message.parts[0].content).toContain("[truncated");
});
