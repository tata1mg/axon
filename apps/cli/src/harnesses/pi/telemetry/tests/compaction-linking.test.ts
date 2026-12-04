import { expect, test } from "bun:test";
import { SPAN_COMPACTION, SPAN_INTERACTION } from "../src/attributes.ts";
import { AgentTelemetryTracker } from "../src/tracker.ts";
import { createTestRuntime } from "./helpers.ts";

const PARENT = {
  traceId: "0af7651916cd43dd8448eb211c80319c",
  spanId: "b7ad6b7169203331",
  traceFlags: 1,
  isRemote: true,
};

function session() {
  return {
    sessionId: "session-1",
    project: "project",
    mode: "print",
    reason: "startup",
    ephemeral: false,
    cwd: "/work/project",
  } as const;
}

function compactions(fixture: ReturnType<typeof createTestRuntime>) {
  return fixture.spans().filter((span) => span.name === SPAN_COMPACTION);
}

test("a linked compaction nests under the running prompt and hands out its span", async () => {
  const fixture = createTestRuntime();
  const tracker = new AgentTelemetryTracker(fixture.runtime, Date.now, {
    langfuseLinked: true,
    captureContent: true,
  });
  tracker.startSession(session());
  tracker.startInteraction(4, 0, "keep going");
  expect(tracker.compactionSpan()).toBeUndefined();
  tracker.startCompaction({ reason: "overflow", willRetry: true, tokensBefore: 190_000 });
  const ids = tracker.compactionSpan();
  expect(ids?.traceId).toBe(tracker.currentAgent()?.traceId);
  tracker.endCompaction({ outcome: "ok", summary: "The user is fixing the login flow." });
  expect(tracker.compactionSpan()).toBeUndefined();
  tracker.endInteraction();

  const [compaction] = compactions(fixture);
  const interaction = fixture.spans().find((span) => span.name === SPAN_INTERACTION);
  expect(compaction?.spanContext().spanId).toBe(ids?.spanId);
  expect(compaction?.parentSpanContext?.spanId).toBe(interaction?.spanContext().spanId);
  expect(compaction?.attributes["axon.langfuse.linked"]).toBe(true);
  expect(compaction?.attributes["pi.compaction.tokens_before"]).toBe(190_000);
  expect(JSON.parse(String(compaction?.attributes["gen_ai.output.messages"]))).toEqual([
    {
      role: "assistant",
      parts: [{ type: "text", content: "The user is fixing the login flow." }],
    },
  ]);
  await fixture.runtime.shutdown();
});

test("a compaction between prompts is its own trace; a subagent's stays under its parent tool", async () => {
  const fixture = createTestRuntime();
  const tracker = new AgentTelemetryTracker(fixture.runtime, Date.now, { langfuseLinked: true });
  tracker.startSession(session());
  tracker.startCompaction({ reason: "manual", willRetry: false });
  tracker.endCompaction({ outcome: "ok", summary: "not captured" });
  const [root] = compactions(fixture);
  expect(root?.parentSpanContext).toBeUndefined();
  // Content stays out without the capture policy.
  expect(root?.attributes["gen_ai.output.messages"]).toBeUndefined();

  const subagentFixture = createTestRuntime();
  const subagent = new AgentTelemetryTracker(subagentFixture.runtime, Date.now, {
    parentSpan: PARENT,
  });
  subagent.startSession(session());
  subagent.startCompaction({ reason: "manual", willRetry: false });
  subagent.endCompaction({ outcome: "ok" });
  const [child] = compactions(subagentFixture);
  expect(child?.spanContext().traceId).toBe(PARENT.traceId);
  expect(child?.parentSpanContext?.spanId).toBe(PARENT.spanId);
  expect(child?.attributes["axon.langfuse.linked"]).toBeUndefined();
  await fixture.runtime.shutdown();
  await subagentFixture.runtime.shutdown();
});

test("Axon's compaction hook running before the native hook opens one span the native hook adopts", async () => {
  const fixture = createTestRuntime();
  const tracker = new AgentTelemetryTracker(fixture.runtime);
  tracker.startSession(session());
  tracker.startInteraction(4, 0);
  tracker.productEvent({
    category: "compaction",
    stage: "summarize",
    outcome: "pending",
    trigger: "threshold",
    model: "litellm/summary-model",
  });
  // The summary request is made here, so the span must already exist.
  expect(tracker.compactionSpan()).toBeDefined();
  tracker.productEvent({
    category: "compaction",
    stage: "summarize",
    outcome: "success",
    trigger: "threshold",
    model: "litellm/summary-model",
  });
  tracker.startCompaction({ reason: "threshold", willRetry: false, tokensBefore: 150_000 });
  tracker.endCompaction({ outcome: "ok" });
  tracker.endInteraction();

  const spans = compactions(fixture);
  expect(spans).toHaveLength(1);
  expect(spans[0]?.attributes).toMatchObject({
    "pi.compaction.reason": "threshold",
    "pi.compaction.model": "litellm/summary-model",
    "pi.compaction.custom_summary": true,
    "pi.compaction.will_retry": false,
    "pi.compaction.tokens_before": 150_000,
    "pi.compaction.outcome": "ok",
  });
  expect(fixture.metrics.filter((metric) => metric.name === "pi.compaction.count").length).toBe(1);
  await fixture.runtime.shutdown();
});

test("a skip or failure reported before the native hook keeps its real outcome", async () => {
  const fixture = createTestRuntime();
  const tracker = new AgentTelemetryTracker(fixture.runtime);
  tracker.startSession(session());
  // Below threshold: Axon's hook cancels, so Pi never calls the telemetry hook.
  tracker.productEvent({
    category: "compaction",
    stage: "summarize",
    outcome: "skipped",
    reason: "below_threshold",
    trigger: "threshold",
  });
  // Pi then reports the cancel as an abort, which must not add a second outcome.
  expect(tracker.consumeHandledCompactionOutcome()).toBe(true);

  const spans = compactions(fixture);
  expect(spans).toHaveLength(1);
  expect(spans[0]?.attributes["pi.compaction.outcome"]).toBe("skipped");
  expect(spans[0]?.ended).toBe(true);
  await fixture.runtime.shutdown();
});
