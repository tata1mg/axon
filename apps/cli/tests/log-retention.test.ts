import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isProcessAlive, LOG_RETENTION_MS, pruneExpiredLogs } from "../src/logging/retention.ts";

const NOW = Date.parse("2026-11-30T12:00:00Z");
const OLD = new Date(NOW - LOG_RETENTION_MS - 60_000);
const FRESH = new Date(NOW - 60_000);
const PRELOAD = (character: string) => `${character.repeat(64)}.cjs`;

let logs: string;

beforeEach(async () => {
  logs = await mkdtemp(join(tmpdir(), "axon-log-retention-"));
});

afterEach(async () => {
  await rm(logs, { recursive: true, force: true });
});

async function processDirectory(name: string, directoryTime: Date, logTime = directoryTime) {
  const directory = join(logs, name);
  await mkdir(directory);
  await writeFile(join(directory, "debug.log"), "line\n");
  await utimes(join(directory, "debug.log"), logTime, logTime);
  // Set the directory last: creating the log above refreshes its timestamp.
  await utimes(directory, directoryTime, directoryTime);
}

async function preload(name: string, time: Date) {
  await mkdir(join(logs, "runtime"), { recursive: true });
  await writeFile(join(logs, "runtime", name), "// preload\n");
  await utimes(join(logs, "runtime", name), time, time);
}

test("removes expired logs of exited processes and keeps everything else", async () => {
  await processDirectory("pid_101", OLD);
  await processDirectory("pid_102", FRESH);
  await processDirectory("pid_103", OLD); // still running
  await processDirectory(`pid_${process.pid}`, OLD);
  await processDirectory("pid_104", OLD, FRESH); // long session, recently written
  await processDirectory("notes", OLD);
  await preload(PRELOAD("a"), OLD);
  await preload(PRELOAD("b"), FRESH);
  await preload("keep.cjs", OLD);

  const { removed } = await pruneExpiredLogs(logs, {
    now: NOW,
    isProcessAlive: (pid) => pid === 103,
  });

  expect([...removed].sort()).toEqual(
    [join(logs, "pid_101"), join(logs, "runtime", PRELOAD("a"))].sort(),
  );
  expect((await readdir(logs)).sort()).toEqual(
    ["notes", "pid_102", "pid_103", "pid_104", `pid_${process.pid}`, "runtime"].sort(),
  );
  expect((await readdir(join(logs, "runtime"))).sort()).toEqual([PRELOAD("b"), "keep.cjs"].sort());
});

test("does not follow a symlinked process directory", async () => {
  const outside = await mkdtemp(join(tmpdir(), "axon-log-retention-outside-"));
  try {
    await writeFile(join(outside, "precious"), "data");
    await symlink(outside, join(logs, "pid_201"));

    const { removed } = await pruneExpiredLogs(logs, {
      now: NOW + 10 * LOG_RETENTION_MS,
      isProcessAlive: () => false,
    });

    expect(removed).toEqual([]);
    expect(await readdir(outside)).toEqual(["precious"]);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("treats a missing logs directory as empty", async () => {
  expect(await pruneExpiredLogs(join(logs, "missing"))).toEqual({ removed: [] });
});

test("detects live and exited processes", () => {
  expect(isProcessAlive(process.pid)).toBe(true);
  expect(isProcessAlive(2 ** 22 + 12_345)).toBe(false);
});
