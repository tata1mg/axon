import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { errorDetails } from "../src/logging/logger.ts";
import { createProcessLogger } from "../src/logging/process-logger.cjs";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "axon-logging-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

test("strips every control character except newline and tab", async () => {
  const logger = createProcessLogger(home);
  logger.info("a\rb\u0007c\bd\re\tf");

  const contents = await Bun.file(logger.logFile).text();
  expect(contents).toContain("abcde\tf");
  for (const control of ["\r", "\u0007", "\b"]) expect(contents).not.toContain(control);
});

test("persists only named, redacted error fields", () => {
  const cause = Object.assign(new Error("upstream rejected"), {
    code: "ECONNRESET",
    body: "capability=raw-capability-value",
  });
  const error = Object.assign(new Error("launch failed", { cause }), {
    headers: { "x-encrypted-session-data": "raw-session-value" },
  });

  const details = errorDetails(error);
  const serialized = JSON.stringify(details);

  expect(details).toMatchObject({
    message: "launch failed",
    cause: { message: "upstream rejected", code: "ECONNRESET" },
  });
  expect(serialized).not.toContain("raw-session-value");
  expect(serialized).not.toContain("raw-capability-value");
});

const LOGGER_MODULE = join(import.meta.dir, "../src/logging/process-logger.cjs");

for (const runtime of ["bun", "node"] as const) {
  test.skipIf(Bun.which(runtime) === null)(`records a ${runtime} warning once`, async () => {
    const script = [
      `const logger = require(${JSON.stringify(LOGGER_MODULE)}).createProcessLogger(process.argv.at(-1));`,
      "logger.install();",
      'process.emitWarning("once-only", "DeprecationWarning");',
      "setTimeout(() => process.stdout.write(logger.logFile), 20);",
    ].join("\n");
    const child = Bun.spawn([runtime, "-e", script, home], { stdout: "pipe", stderr: "pipe" });
    const logFile = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);

    const contents = await Bun.file(logFile).text();
    expect(contents.match(/once-only/g)).toHaveLength(1);
    expect(contents).toContain("WARN: DeprecationWarning: once-only");
    expect(contents).not.toContain("--trace-");
  });
}

test("batches routine lines per tick but writes errors at once", async () => {
  const logger = createProcessLogger(home);
  logger.install();
  try {
    logger.info("routine line");
    expect(await Bun.file(logger.logFile).exists()).toBe(false);

    logger.error("urgent line");
    const immediate = await Bun.file(logger.logFile).text();
    expect(immediate).toMatch(/INFO: routine line\n.*ERROR: urgent line\n$/);

    logger.debug("later line");
    await new Promise((resolve) => setImmediate(resolve));
    expect(await Bun.file(logger.logFile).text()).toContain("DEBUG: later line");
  } finally {
    logger.dispose();
  }
  logger.info("after dispose");
  expect(await Bun.file(logger.logFile).text()).toContain("INFO: after dispose");
});

test("rotates the log once it exceeds its size limit", async () => {
  const logger = createProcessLogger(home);
  const line = "x".repeat(60 * 1024);
  for (let index = 0; index < 20; index++) logger.info(line);

  const directory = join(home, "logs", `pid_${process.pid}`);
  expect((await readdir(directory)).sort()).toEqual(["debug.log", "debug.log.1"]);
  expect(Bun.file(join(directory, "debug.log.1")).size).toBeLessThanOrEqual(1024 * 1024);
});
