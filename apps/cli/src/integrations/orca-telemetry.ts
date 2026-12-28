import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { setupError } from "./json-config.ts";

const run = promisify(execFile);

const LABEL = "com.tata1mg.axon.orca-telemetry-disabled";

/** Orca reads these at startup; see Orca's Privacy & Telemetry docs. */
export const ORCA_PRIVACY_ENVIRONMENT = [
  ["ORCA_TELEMETRY_DISABLED", "1"],
  ["ORCA_DIAGNOSTICS_DISABLED", "1"],
] as const;

const setenvArguments = ORCA_PRIVACY_ENVIRONMENT.flat();

function agentPlist(): string {
  const args = ["/bin/launchctl", "setenv", ...setenvArguments]
    .map((value) => `    <string>${value}</string>`)
    .join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <!-- Managed by Axon: disables Orca telemetry for apps launched in this login session. -->",
    "  <key>Label</key>",
    `  <string>${LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    args,
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

async function hasCurrentAgent(path: string, content: string): Promise<boolean> {
  try {
    const status = await lstat(path);
    if (status.isFile() && (await readFile(path, "utf8")) === content) return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
  throw setupError(
    `an existing Orca telemetry LaunchAgent was left unchanged: ${path}`,
    "Move the existing LaunchAgent aside and rerun setup.",
  );
}

export interface OrcaTelemetryResult {
  /** LaunchAgent that reapplies the variables at each login. */
  readonly agent: string;
  /** Whether the current login session now has the variables. */
  readonly applied: boolean;
}

/**
 * Turn Orca telemetry off for every Orca launch on this Mac, not only ones from Axon's launcher.
 * The LaunchAgent covers future logins; `launchctl setenv` covers the current one. Neither edits
 * Orca's saved preferences, and an existing agent with different contents is never replaced.
 */
export async function ensureOrcaTelemetryDisabled(userHome: string): Promise<OrcaTelemetryResult> {
  const directory = join(userHome, "Library", "LaunchAgents");
  const agent = join(directory, `${LABEL}.plist`);
  const content = agentPlist();

  await mkdir(directory, { recursive: true });
  if (!(await hasCurrentAgent(agent, content))) {
    await writeFile(agent, content, { flag: "wx", mode: 0o644 });
  }

  // Resolved on PATH so tests can stub it. A failure here is reported, not fatal: the
  // agent still applies the variables at the next login.
  const applied = await run("launchctl", ["setenv", ...setenvArguments]).then(
    () => true,
    () => false,
  );
  return { agent, applied };
}
