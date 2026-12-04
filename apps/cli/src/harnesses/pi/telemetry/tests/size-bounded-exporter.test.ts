import { expect, test } from "bun:test";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
import {
  estimatedSpanBytes,
  MAX_TRACE_REQUEST_BYTES,
  SizeBoundedSpanExporter,
} from "../src/otel/runtime.ts";
import { createTestRuntime } from "./helpers.ts";

function spans(sizes: readonly number[]): ReadableSpan[] {
  const fixture = createTestRuntime();
  for (const [index, size] of sizes.entries()) {
    const attributes = { "gen_ai.tool.call.result": "x".repeat(size) };
    fixture.runtime.tracer.startSpan(`execute_tool ${index}`, { attributes }).end();
  }
  return fixture.spans();
}

function recorder(fail: (batch: number) => boolean = () => false) {
  const batches: ReadableSpan[][] = [];
  const delegate: SpanExporter = {
    export(items, callback) {
      batches.push(items);
      queueMicrotask(() =>
        callback(
          fail(batches.length - 1)
            ? { code: ExportResultCode.FAILED, error: new Error("HTTP 413") }
            : { code: ExportResultCode.SUCCESS },
        ),
      );
    },
    shutdown: async () => {},
  };
  return { delegate, batches };
}

function exportAll(exporter: SpanExporter, items: ReadableSpan[]): Promise<ExportResult> {
  return new Promise((resolve) => exporter.export(items, resolve));
}

test("a batch of small spans is one request, unchanged", async () => {
  const { delegate, batches } = recorder();
  const items = spans([10, 10, 10]);
  const result = await exportAll(new SizeBoundedSpanExporter(delegate), items);
  expect(result.code).toBe(ExportResultCode.SUCCESS);
  expect(batches).toEqual([items]);
});

test("content-heavy batches are split into requests under the size cap, in order", async () => {
  const { delegate, batches } = recorder();
  // Two of these exceed the cap together; the small span rides along with the last one.
  const items = spans([600_000, 600_000, 600_000, 20]);
  const result = await exportAll(new SizeBoundedSpanExporter(delegate), items);
  expect(result.code).toBe(ExportResultCode.SUCCESS);
  expect(batches.length).toBe(3);
  expect(batches.flat()).toEqual(items);
  for (const batch of batches) {
    const bytes = batch.reduce((total, span) => total + estimatedSpanBytes(span), 0);
    expect(bytes).toBeLessThanOrEqual(MAX_TRACE_REQUEST_BYTES);
  }
});

test("a failed chunk is reported but the remaining chunks are still sent", async () => {
  const { delegate, batches } = recorder((batch) => batch === 0);
  const items = spans([700_000, 700_000, 700_000]);
  const result = await exportAll(new SizeBoundedSpanExporter(delegate), items);
  expect(batches.length).toBe(3);
  expect(result.code).toBe(ExportResultCode.FAILED);
  expect(result.error?.message).toBe("HTTP 413");
});

test("the size estimate counts multi-byte text by its encoded length", () => {
  const fixture = createTestRuntime();
  for (const text of ["x".repeat(3_000), "文".repeat(3_000)]) {
    fixture.runtime.tracer.startSpan("execute_tool", { attributes: { result: text } }).end();
  }
  const [ascii, wide] = fixture.spans();
  if (!ascii || !wide) throw new Error("spans missing");
  expect(estimatedSpanBytes(wide) - estimatedSpanBytes(ascii)).toBe(6_000);
});
