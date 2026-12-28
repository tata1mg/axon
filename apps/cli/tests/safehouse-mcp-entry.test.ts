import { afterEach, beforeEach, expect, test } from "bun:test";

import { managedMcpEntry } from "../src/harnesses/pi/resources/extensions/safehouse-mcp.ts";

type Entry = Parameters<typeof managedMcpEntry>[0];
const previous = process.env["PI_AXON_SAFEHOUSE"];

beforeEach(() => {
  process.env["PI_AXON_SAFEHOUSE"] = "safehouse";
});
afterEach(() => {
  if (previous === undefined) delete process.env["PI_AXON_SAFEHOUSE"];
  else process.env["PI_AXON_SAFEHOUSE"] = previous;
});

function entry(config: Record<string, unknown>): Entry {
  return { name: "server", source: "user", config } as unknown as Entry;
}

test("stdio servers keep the real home, temp and cache locations", () => {
  const configured = entry({ command: "npx", args: ["aws-mcp"], env: { AWS_PROFILE: "dev" } });
  expect(managedMcpEntry(configured)).toEqual(configured);
});

test.if(process.platform === "darwin")("local Chrome changes only its arguments", () => {
  const configured = entry({ command: "npx", args: ["chrome-devtools-mcp"], env: { A: "b" } });
  const { config } = managedMcpEntry(configured);
  expect(config).toMatchObject({ command: "npx", env: { A: "b" } });
  expect("args" in config && config.args).toContain("--isolated");
});
