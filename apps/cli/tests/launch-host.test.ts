import { expect, test } from "bun:test";

import { detectLaunchHost, LAUNCH_HOSTS } from "../src/harnesses/pi/launch-host.ts";

test.each([
  [{}, "direct"],
  [{ PASEO_AGENT_ID: "6f1c", PASEO_WORKSPACE_ID: "wks_1" }, "paseo"],
  [{ T3CODE_THREAD_ID: "thread-1" }, "t3code"],
  [{ T3_PI_MCP_EXTENSION_PATH: "/Users/me/.t3/caches/pi-t3-mcp-extension.ts" }, "t3code"],
  [{ GHOSTEX_SESSION_ID: "S0a-P89jj-G1l4c" }, "ghostex"],
  // Agent hosts started from inside a Ghostex session still report themselves.
  [{ GHOSTEX_SESSION_ID: "S0a", PASEO_AGENT_ID: "6f1c" }, "paseo"],
  [{ GHOSTEX_SESSION_ID: "S0a", T3CODE_THREAD_ID: "thread-1" }, "t3code"],
  [{ ORCA_WORKTREE_PATH: "/w/feature" }, "orca"],
  [{ ORCA_ROOT_PATH: "/w" }, "orca"],
  [{ HERDR_ENV: "1", HERDR_PANE_ID: "wA:p1" }, "herdr"],
  [{ REX_BLOCK: "block:01a2", REX_SERVER: "unix:///rex.sock" }, "rex"],
  [{ REX_SERVER: "unix:///rex.sock" }, "rex"],
  // Innermost host wins: an agent inside herdr inside Rex is the agent's launch.
  [{ REX_BLOCK: "block:01a2", HERDR_ENV: "1" }, "herdr"],
  [{ REX_BLOCK: "block:01a2", HERDR_ENV: "1", PASEO_AGENT_ID: "6f1c" }, "paseo"],
  [{ GHOSTEX_SESSION_ID: "S0a", HERDR_PANE_ID: "wA:p1", ORCA_WORKTREE_PATH: "/w" }, "orca"],
  [{ PASEO_AGENT_ID: "", GHOSTEX_SESSION_ID: " " }, "direct"],
  [{ ORCA_BITBUCKET_TOKEN: "secret" }, "direct"],
  // Token variables alone never identify a host and are never read.
  [{ T3_MCP_BEARER_TOKEN: "secret", GHOSTEX_SESSION_TOKEN: "secret" }, "direct"],
] as const)("%j launches from %s", (environment, host) => {
  expect(detectLaunchHost(environment)).toBe(host);
  expect(LAUNCH_HOSTS).toContain(host);
});
