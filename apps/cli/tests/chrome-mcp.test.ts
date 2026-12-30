import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createConfigLoader,
  withBrowserArguments,
} from "../src/harnesses/pi/resources/extensions/chrome-mcp.ts";

type Entry = Parameters<typeof withBrowserArguments>[0];
const names = ["AXON_MCP_BROWSER_SANDBOX", "PI_CODING_AGENT_DIR"] as const;
const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
const macOnly = test.skipIf(process.platform !== "darwin");
const CHROME_ARGUMENTS = [
  "--isolated",
  "--headless",
  "--chrome-arg=--no-sandbox",
  "--chrome-arg=--use-mock-keychain",
];
let root: string;

beforeEach(async () => {
  for (const name of names) delete process.env[name];
  root = await realpath(await mkdtemp(join(tmpdir(), "axon-chrome-mcp-")));
});
afterEach(async () => {
  for (const name of names) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  await rm(root, { recursive: true, force: true });
});

function entry(config: Record<string, unknown>): Entry {
  return { name: "server", source: "user", scope: "global", config } as unknown as Entry;
}

function args(config: Record<string, unknown>): readonly string[] | undefined {
  const adjusted = withBrowserArguments(entry(config)).config;
  return "args" in adjusted ? adjusted.args : undefined;
}

test.each([
  { command: "npx", args: ["aws-mcp"], env: { AWS_PROFILE: "dev" } },
  { command: "npx", args: ["playwright-report"] },
  { command: "npx", args: ["@playwright/mcp", "--no-sandbox"] },
  { command: "npx", args: ["@playwright/mcp", "--sandbox"] },
  { command: "npx", args: ["@playwright/mcp", "--browser", "firefox"] },
  { command: "npx", args: ["@playwright/mcp", "--browser=webkit"] },
  { command: "npx", args: ["@playwright/mcp", "--cdp-endpoint", "http://127.0.0.1:9222"] },
  { command: "npx", args: ["@playwright/mcp", "--extension"] },
  { command: "npx", args: ["@playwright/mcp"], env: { PLAYWRIGHT_MCP_BROWSER: "firefox" } },
  { command: "npx", args: ["@playwright/mcp"], env: { PLAYWRIGHT_MCP_SANDBOX: "true" } },
  { command: "npx", args: ["@playwright/mcp"], env: { AXON_MCP_BROWSER_SANDBOX: "strict" } },
  { url: "https://example.com/chrome-devtools-mcp" },
  { command: "npx", args: ["chrome-devtools-mcp", "--browserUrl=http://127.0.0.1:9222"] },
  { command: "npx", args: ["chrome-devtools-mcp"], env: { AXON_MCP_BROWSER_SANDBOX: "strict" } },
  { command: "npx", args: ["chrome-devtools-mcp"], env: { AXON_MCP_BROWSER_SANDBOX: "$MODE" } },
])("leaves %j unchanged", (config) => {
  const configured = entry(config);
  expect(withBrowserArguments(configured)).toBe(configured);
});

macOnly.each([
  ["chrome-devtools-mcp"],
  ["chrome-devtools-mcp@latest"],
  ["/opt/chrome-devtools-mcp.js"],
])("adds Chrome arguments to %s", (server) => {
  const config = { command: "npx", args: ["-y", server], env: { A: "b" } };
  expect(withBrowserArguments(entry(config)).config).toEqual({
    ...config,
    args: ["-y", server, ...CHROME_ARGUMENTS],
  } as Entry["config"]);
});

macOnly.each([
  [{ command: "npx", args: ["-y", "@playwright/mcp@latest"] }],
  [{ command: "node", args: ["/opt/node_modules/@playwright/mcp/cli.js", "--browser", "msedge"] }],
  [{ command: "/opt/bin/playwright-mcp", args: ["--headless", "--isolated"] }],
])("only disables Chromium's sandbox for Playwright %j", (config) => {
  expect(args(config)).toEqual([...config.args, "--no-sandbox"]);
});

macOnly("keeps explicit profile, window and Chrome choices without duplicates", () => {
  const configured = [
    "chrome-devtools-mcp",
    "--user-data-dir=/tmp/profile",
    "--no-headless",
    "--chromeArg=--no-sandbox",
  ];
  expect(args({ command: "npx", args: configured })).toEqual([
    ...configured,
    "--chrome-arg=--use-mock-keychain",
  ]);
});

macOnly("adjusts trusted global and project servers in memory only", async () => {
  // Also guards the unexported loader this extension takes from the pinned Pi package.
  const agent = join(root, "agent");
  const project = join(root, "project");
  await mkdir(agent);
  await mkdir(join(project, ".pi"), { recursive: true });
  const chrome = { command: "npx", args: ["chrome-devtools-mcp"] };
  const global = JSON.stringify({ mcpServers: { chrome, other: { command: "other" } } });
  await Bun.write(join(agent, "mcp.json"), global);
  await Bun.write(
    join(project, ".pi", "mcp.json"),
    JSON.stringify({ mcpServers: { local: chrome, off: { ...chrome, enabled: false } } }),
  );
  process.env["PI_CODING_AGENT_DIR"] = agent;
  const notices: string[] = [];
  const load = await createConfigLoader();
  const loadFor = (trusted: boolean) =>
    load({
      cwd: project,
      hasUI: true,
      isProjectTrusted: () => trusted,
      ui: { notify: (message: string) => notices.push(message) },
    } as unknown as Parameters<typeof load>[0]);

  expect(loadFor(false).servers.map(({ name }) => name)).toEqual(["chrome", "other"]);
  notices.length = 0;
  const { servers, errors } = loadFor(true);
  expect(errors).toEqual([]);
  expect(
    Object.fromEntries(
      servers.map(({ name, config }) => [name, "args" in config ? config.args : undefined]),
    ),
  ).toEqual({
    chrome: ["chrome-devtools-mcp", ...CHROME_ARGUMENTS],
    other: undefined,
    local: ["chrome-devtools-mcp", ...CHROME_ARGUMENTS],
    off: ["chrome-devtools-mcp", ...CHROME_ARGUMENTS],
  });
  // A disabled server never starts Chrome, so it needs no notice.
  expect(notices).toHaveLength(2);
  expect(await Bun.file(join(agent, "mcp.json")).text()).toBe(global);
});
