import { test } from "bun:test";
import assert from "node:assert/strict";
import { SpanStatusCode } from "@opentelemetry/api";
import { SPAN_AGENT_RUN, SPAN_COMPACTION, SPAN_INTERACTION, SPAN_TURN } from "../src/attributes.ts";
import {
  classifyLlmError,
  classifyToolError,
  errorSnippet,
  mcpServerName,
  ToolExecutionError,
  toolResultText,
} from "../src/errors.ts";
import { AgentTelemetryTracker } from "../src/tracker.ts";
import { createTestRuntime } from "./helpers.ts";

const cwd = "/work/project";

function session() {
  return {
    sessionId: "session-1",
    project: "project",
    mode: "tui",
    reason: "startup",
    ephemeral: false,
    cwd,
  } as const;
}

test("error snippets are bounded, redacted, and keep the shell status tail", () => {
  const output = `${"line of build output\n".repeat(500)}token=hunter2 at /work/project/src/a.ts\nAuthorization: Bearer abc.def.ghi\nkey sk-ABCDEFGHIJKLMNOPQRSTUVWX and ${"Z".repeat(64)}\n\nCommand exited with code 2`;
  const tail = errorSnippet(output, cwd, { fromEnd: true });
  assert.ok(tail);
  assert.ok(tail.length <= 200);
  assert.match(tail, /Command exited with code 2$/);
  assert.match(tail, /^…/);
  assert.match(tail, /<project>\/src\/a\.ts/);
  assert.doesNotMatch(tail, /hunter2|abc\.def\.ghi|sk-ABCDEF|ZZZZZZZZ/);

  const head = errorSnippet("\u001b[31mError:\u001b[0m ENOENT: no such file", cwd);
  assert.equal(head, "Error: ENOENT: no such file");
  assert.equal(errorSnippet("   \n  ", cwd), undefined);
  assert.equal(
    toolResultText({
      content: [
        { type: "text", text: "a" },
        { type: "image", data: "x" },
        { type: "text", text: "b" },
      ],
    }),
    "a\nb",
  );
  assert.equal(toolResultText(undefined), "");
});

test("tool failures map to bounded kinds", () => {
  assert.equal(classifyToolError("bash", "Command exited with code 1", 1), "non_zero_exit");
  assert.equal(
    classifyToolError("bash", "x\n\nCommand timed out after 30 seconds", undefined),
    "timeout",
  );
  assert.equal(
    classifyToolError("bash", "Command is on the terminal block list", undefined),
    "blocked",
  );
  assert.equal(
    classifyToolError(
      "bash",
      "Shell syntax requires explicit review; explicit approval is unavailable in this mode",
      undefined,
    ),
    "blocked",
  );
  assert.equal(classifyToolError("x", "Tool x not found", undefined), "tool_not_found");
  assert.equal(
    classifyToolError(
      "mcp__jira__get_issue",
      "Tool mcp__jira__get_issue is not available as a direct tool call: call it from a codemode script, as `await tools.mcp__jira__get_issue(args)`",
      undefined,
    ),
    "tool_not_found",
  );
  assert.equal(
    classifyToolError(
      "read",
      'Tool call "read" was not executed: the response hit the output token limit',
      undefined,
    ),
    "truncated_call",
  );
  assert.equal(classifyToolError("bash", "Operation aborted", undefined), "cancelled");
  assert.equal(
    classifyToolError("read", 'Validation failed for tool "read": path must be string', undefined),
    "invalid_arguments",
  );
  assert.equal(
    classifyToolError("edit", "Could not find the exact text in src/a.ts", undefined),
    "edit_mismatch",
  );
  assert.equal(
    classifyToolError(
      "mcp__last9__create_dashboard",
      "403: token scope does not allow this operation",
      undefined,
    ),
    "auth_error",
  );
  assert.equal(classifyToolError("web_search", "fetch failed", undefined), "network_error");
  assert.equal(
    classifyToolError("read", "ENOENT: no such file or directory", undefined),
    "not_found",
  );
  assert.equal(
    classifyToolError("write", "EACCES: permission denied", undefined),
    "permission_denied",
  );
  assert.equal(classifyToolError("custom", "something odd", undefined), "other");
  assert.equal(mcpServerName("mcp__mcp_server_v6__atlassian_getJiraIssue"), "mcp_server_v6");
  assert.equal(mcpServerName("bash"), undefined);
});

test("inference failures map to bounded error types", () => {
  assert.equal(classifyLlmError("429 Too Many Requests", undefined), "rate_limit");
  assert.equal(classifyLlmError(undefined, 429), "rate_limit");
  assert.equal(classifyLlmError('{"type":"overloaded_error"}', 200), "overloaded");
  assert.equal(
    classifyLlmError("prompt is too long: 210000 tokens > 200000", 400),
    "context_length_exceeded",
  );
  assert.equal(classifyLlmError("Invalid API key", 401), "auth_error");
  assert.equal(classifyLlmError("Request timed out", undefined), "timeout");
  assert.equal(classifyLlmError("socket hang up", undefined), "network_error");
  assert.equal(classifyLlmError("litellm.InternalServerError: boom", undefined), "server_error");
  assert.equal(classifyLlmError(undefined, 503), "server_error");
  assert.equal(classifyLlmError("bad request", 400), "http_error");
  assert.equal(classifyLlmError("stream ended unexpectedly", 200), "stream_error");
  assert.equal(classifyLlmError("unknown", undefined), "provider_error");
});

test("inference failures carry their reason up to the interaction", async () => {
  const fixture = createTestRuntime();
  const tracker = new AgentTelemetryTracker(fixture.runtime);
  tracker.startSession(session());
  tracker.startInteraction(5, 0);
  tracker.startRun();
  tracker.startTurn(0);
  tracker.startLlm({ provider: "litellm", model: "claude" });
  tracker.noteProviderResponse({ status: 200, requestId: "req-1" });
  const failure = {
    stopReason: "error",
    errorMessage: "overloaded_error: api_key=sk-SECRETSECRETSECRETSECRET retry later",
  } as const;
  tracker.endLlm(failure);
  tracker.endTurn("ok", failure, 0);
  tracker.endRun("error");
  tracker.endInteraction();

  const spans = fixture.spans();
  const llm = spans.find((span) => span.name === "chat claude");
  assert.ok(llm);
  assert.equal(llm.attributes["error.type"], "overloaded");
  assert.equal(llm.status.code, SpanStatusCode.ERROR);
  assert.match(String(llm.status.message), /overloaded_error/);
  assert.doesNotMatch(JSON.stringify(llm.attributes), /SECRETSECRET/);
  const exception = llm.events.find((event) => event.name === "exception");
  assert.equal(exception?.attributes?.["exception.type"], "overloaded");
  assert.match(String(exception?.attributes?.["exception.message"]), /retry later/);

  for (const name of [SPAN_TURN, SPAN_AGENT_RUN, SPAN_INTERACTION]) {
    const span = spans.find((candidate) => candidate.name === name);
    assert.ok(span, name);
    assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.equal(span.attributes["error.type"], "agent_error");
    assert.equal(span.attributes["pi.failure.source"], "llm");
    assert.equal(span.attributes["pi.failure.kind"], "overloaded");
    assert.match(String(span.attributes["error.message"]), /overloaded_error/);
  }
  const interaction = spans.find((span) => span.name === SPAN_INTERACTION);
  assert.equal(interaction?.attributes["pi.interaction.llm_errors"], 1);
  assert.equal(interaction?.attributes["pi.interaction.inference_calls"], 1);
  assert.ok(
    fixture.metrics.some(
      (metric) =>
        metric.name === "pi.llm.errors" && metric.attributes["error.type"] === "overloaded",
    ),
  );
  await fixture.runtime.shutdown();
});

test("tool failures record kind, excerpt, exception event, and interaction counters", async () => {
  const fixture = createTestRuntime();
  const tracker = new AgentTelemetryTracker(fixture.runtime);
  tracker.startSession(session());
  tracker.startInteraction(5, 0);
  tracker.startRun();
  tracker.startTurn(0);
  tracker.startTool("call-1", "mcp__last9__create_dashboard", {});
  tracker.endTool(
    "call-1",
    true,
    new ToolExecutionError("auth_error", "403: token scope does not allow this operation"),
  );
  tracker.startTool("call-2", "read", {});
  tracker.endTool("call-2", true, new Error("plain"));
  tracker.endTurn("ok", { stopReason: "stop" }, 2);
  tracker.endRun("stop");
  tracker.endInteraction();

  const tool = fixture
    .spans()
    .find((span) => span.name === "execute_tool mcp__last9__create_dashboard");
  assert.ok(tool);
  assert.equal(tool.attributes["error.type"], "tool_execution_error");
  assert.equal(tool.attributes["pi.tool.error.kind"], "auth_error");
  assert.equal(tool.attributes["pi.tool.mcp.server"], "last9");
  assert.equal(tool.attributes["error.message"], "403: token scope does not allow this operation");
  assert.equal(tool.status.message, "403: token scope does not allow this operation");
  assert.equal(
    tool.events.find((event) => event.name === "exception")?.attributes?.["exception.type"],
    "auth_error",
  );
  const read = fixture.spans().find((span) => span.name === "execute_tool read");
  assert.equal(read?.attributes["pi.tool.error.kind"], "other");

  const interaction = fixture.spans().find((span) => span.name === SPAN_INTERACTION);
  assert.equal(interaction?.status.code, SpanStatusCode.UNSET);
  assert.equal(interaction?.attributes["pi.interaction.tool_errors"], 2);
  assert.equal(interaction?.attributes["pi.interaction.tool_calls"], 2);
  assert.ok(
    fixture.metrics.some(
      (metric) =>
        metric.name === "pi.tool.errors" &&
        metric.attributes["pi.tool.error.kind"] === "auth_error",
    ),
  );
  assert.equal(
    fixture.logs.find((log) => log.eventName === "gen_ai.execute_tool.exception")?.attributes[
      "pi.tool.error.kind"
    ],
    "auth_error",
  );
  await fixture.runtime.shutdown();
});

test("product operations nest under the active work and failures carry their reason", async () => {
  const fixture = createTestRuntime();
  const tracker = new AgentTelemetryTracker(fixture.runtime);
  tracker.startSession(session());
  tracker.productEvent({ category: "startup", stage: "ready", outcome: "success" });
  tracker.startInteraction(5, 0);
  tracker.startRun();
  tracker.startTurn(0);
  tracker.productEvent({
    category: "backup",
    stage: "capture",
    outcome: "failed",
    reason: "validation",
  });
  tracker.startCompaction({ reason: "threshold", willRetry: false });
  tracker.productEvent({
    category: "compaction",
    stage: "summarize",
    outcome: "failed",
    reason: "timeout",
  });
  tracker.endTurn("ok", { stopReason: "stop" }, 0);
  tracker.endRun("stop");
  tracker.endInteraction();

  const spans = fixture.spans();
  const turn = spans.find((span) => span.name === SPAN_TURN);
  const compaction = spans.find((span) => span.name === SPAN_COMPACTION);
  assert.ok(turn && compaction);
  assert.equal(
    spans.find((span) => span.name === "axon.startup.ready")?.parentSpanContext,
    undefined,
  );
  const backup = spans.find((span) => span.name === "axon.backup.capture");
  assert.equal(backup?.parentSpanContext?.spanId, turn.spanContext().spanId);
  assert.equal(backup?.attributes["error.type"], "validation");
  assert.equal(backup?.status.message, "validation");
  for (const stage of ["request", "summarize", "complete"]) {
    const span = spans.find((candidate) => candidate.name === `axon.compaction.${stage}`);
    assert.equal(span?.parentSpanContext?.spanId, compaction.spanContext().spanId, stage);
  }
  assert.equal(compaction.attributes["pi.compaction.error.kind"], "timeout");
  assert.equal(compaction.status.message, "Configured compaction timed out");
  await fixture.runtime.shutdown();
});

test("tail snippets keep the status line when redaction lengthens the window", () => {
  const output = `${"find: '/p/1': Permission denied\n".repeat(300)}Command exited with code 1`;
  const tail = errorSnippet(output, cwd, { fromEnd: true });
  assert.ok(tail);
  assert.ok(tail.length <= 200);
  assert.match(tail, /Command exited with code 1$/);
});

test("tail text keeps the last part of a long multi-part result", () => {
  const result = {
    content: [
      { type: "text", text: "x".repeat(20_000) },
      { type: "text", text: "Command exited with code 2" },
    ],
  };
  assert.match(toolResultText(result, { fromEnd: true }), /\nCommand exited with code 2$/);
  assert.match(
    errorSnippet(toolResultText(result, { fromEnd: true }), cwd, { fromEnd: true }) ?? "",
    /Command exited with code 2$/,
  );
});

test("numbers that are not HTTP statuses do not decide the error type", () => {
  assert.equal(
    classifyLlmError("400 messages.512.content: text content blocks must be non-empty", 400),
    "http_error",
  );
  assert.equal(classifyLlmError("max_tokens 550 exceeds limit", 400), "http_error");
  assert.equal(classifyLlmError("network policy rejected the request", 400), "http_error");
  assert.equal(classifyLlmError("503 Service Unavailable", undefined), "server_error");
  assert.equal(classifyLlmError("upstream returned status 503", undefined), "server_error");
  assert.equal(classifyLlmError("HTTP 529 from upstream", undefined), "overloaded");
  assert.equal(classifyLlmError("request failed", 408), "timeout");
  assert.equal(classifyToolError("read", "Offset 403 is beyond end of file", undefined), "other");
  assert.equal(
    classifyToolError("web_fetch", "Request failed with status code 403", undefined),
    "auth_error",
  );
  assert.equal(
    classifyToolError("grep", "line 512: unexpected error in pattern", undefined),
    "other",
  );
  assert.equal(
    classifyToolError("web_fetch", "upstream responded with HTTP 502", undefined),
    "server_error",
  );
});

test("a successful retry clears the earlier inference failure", async () => {
  const fixture = createTestRuntime();
  const tracker = new AgentTelemetryTracker(fixture.runtime);
  tracker.startSession(session());
  tracker.startInteraction(5, 0);
  tracker.startRun();
  tracker.startTurn(0);
  tracker.startLlm({ provider: "litellm", model: "claude" });
  tracker.noteProviderResponse({ status: 529 });
  tracker.endLlm({ stopReason: "error", errorMessage: "overloaded_error" });
  // Pi's auto-retry succeeds.
  tracker.startLlm({ provider: "litellm", model: "claude" });
  tracker.endLlm({ stopReason: "toolUse" });
  tracker.endTurn("ok", { stopReason: "toolUse" }, 1);
  // A later turn fails with no inference slot open.
  tracker.startTurn(1);
  const failure = { stopReason: "error", errorMessage: "hook failed" } as const;
  tracker.endTurn("ok", failure, 0);
  tracker.endRun("error");
  tracker.endInteraction();

  for (const name of [SPAN_TURN, SPAN_AGENT_RUN, SPAN_INTERACTION]) {
    const span = fixture
      .spans()
      .filter((candidate) => candidate.name === name)
      .at(-1);
    assert.ok(span, name);
    assert.equal(span.attributes["pi.failure.source"], "agent");
    assert.match(String(span.attributes["error.message"]), /hook failed/);
  }
  await fixture.runtime.shutdown();
});
