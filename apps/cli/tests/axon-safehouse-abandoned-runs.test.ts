import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeAbandonedRuns } from "../src/axon-safehouse/launch.ts";

test("removes only run directories whose launcher is gone", async () => {
  const root = await mkdtemp(join(tmpdir(), "axon-abandoned-runs-"));
  try {
    const exited = Bun.spawn(["/usr/bin/true"]);
    await exited.exited;
    const live = `session-${process.pid}-aaaaaa`;
    await mkdir(join(root, `session-${exited.pid}-bbbbbb`, "github"), { recursive: true });
    await mkdir(join(root, live));
    await mkdir(join(root, "unrelated"));
    await removeAbandonedRuns([root, join(root, "missing")]);
    expect((await readdir(root)).sort()).toEqual([live, "unrelated"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
