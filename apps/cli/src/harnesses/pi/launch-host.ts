/**
 * The app that started this Axon/Pi process, as a bounded value for telemetry labels and LiteLLM
 * request tags. Only the presence of each host's own variables is checked; their values
 * (including credentials such as T3_MCP_BEARER_TOKEN, GHOSTEX_SESSION_TOKEN and ORCA_BITBUCKET_*)
 * are never read or exported.
 */
export const LAUNCH_HOSTS = [
  "t3code",
  "paseo",
  "orca",
  "herdr",
  "ghostex",
  "rex",
  "direct",
] as const;

export type LaunchHost = (typeof LAUNCH_HOSTS)[number];

/**
 * Checked in order, innermost host first, because hosts nest and every variable is inherited:
 * agent hosts that spawn Axon themselves (T3 Code, Paseo, Orca), then the herdr workspace
 * multiplexer, then the terminals it can run inside (Ghostex, Rex).
 */
const HOST_VARIABLES: ReadonlyArray<readonly [Exclude<LaunchHost, "direct">, readonly string[]]> = [
  ["t3code", ["T3CODE_THREAD_ID", "T3_PI_MCP_EXTENSION_PATH"]],
  ["paseo", ["PASEO_AGENT_ID"]],
  ["orca", ["ORCA_WORKTREE_PATH", "ORCA_ROOT_PATH"]],
  ["herdr", ["HERDR_ENV", "HERDR_PANE_ID"]],
  ["ghostex", ["GHOSTEX_SESSION_ID"]],
  ["rex", ["REX_BLOCK", "REX_SERVER"]],
];

/** `direct` when no known host started the process (a plain terminal, script, or CI). */
export function detectLaunchHost(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): LaunchHost {
  for (const [host, variables] of HOST_VARIABLES) {
    if (variables.some((name) => environment[name]?.trim())) return host;
  }
  return "direct";
}
