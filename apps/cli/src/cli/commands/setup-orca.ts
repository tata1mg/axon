import { homedir } from "node:os";
import { join } from "node:path";

import { type IntegrationSetupOptions, isAppInstalled } from "../../integrations/json-config.ts";
import { ensureOrcaLauncher, findOrcaApp } from "../../integrations/orca-launcher.ts";
import {
  ensureOrcaTelemetryDisabled,
  type OrcaTelemetryResult,
} from "../../integrations/orca-telemetry.ts";
import { LauncherError } from "../../launcher/errors.ts";
import { isExecutableFile } from "../../launcher/executable.ts";
import { LAUNCHER_EXIT_STATUS } from "../../launcher/exit-status.ts";
import { ensurePiWrapper, shellQuote } from "../../launcher/pi-wrapper.ts";
import { resolveAxonPaths } from "../../product/paths.ts";

/** Prepare the Axon wrapper and macOS launcher without changing Orca settings. */
export async function runOrcaSetup(
  options: IntegrationSetupOptions,
  environment: NodeJS.ProcessEnv,
  cwd: string,
): Promise<void> {
  if (options.config !== undefined || options.yes === true) {
    throw new LauncherError(
      "--config and --yes apply only to Paseo and T3 Code setup; Orca setup does not edit settings",
      LAUNCHER_EXIT_STATUS.usage,
    );
  }

  const userHome = environment["HOME"] || homedir();
  const orcaInstalled = await isAppInstalled({
    command: "orca",
    appExecutables: [join("Orca.app", "Contents", "Resources", "bin", "orca")],
    environment,
    cwd,
    userHome,
  });
  if (!orcaInstalled) {
    throw new LauncherError("Orca was not found", LAUNCHER_EXIT_STATUS.executableUnavailable, {
      remediation: "Install Orca in Applications or make its CLI available on PATH, then retry.",
    });
  }

  const paths = resolveAxonPaths(environment, userHome);
  if (!(await isExecutableFile(paths.managedBinary))) {
    throw new LauncherError(
      `the managed Axon binary is not executable: ${paths.managedBinary}`,
      LAUNCHER_EXIT_STATUS.executableUnavailable,
      {
        remediation:
          "Install Axon or set AXON_HOME to your existing Axon installation, then retry.",
      },
    );
  }
  try {
    await ensurePiWrapper(paths);
  } catch (error) {
    throw new LauncherError(
      `could not prepare the Axon Pi wrapper: ${paths.piWrapper}`,
      LAUNCHER_EXIT_STATUS.profileFailure,
      { cause: error, remediation: "Check the permissions of the Axon bin directory, then retry." },
    );
  }

  let launcher: string | undefined;
  let telemetry: OrcaTelemetryResult | undefined;
  // Only the app can show History, so a CLI-only install gets no launcher.
  const orcaApp = process.platform === "darwin" ? await findOrcaApp(userHome) : undefined;
  if (process.platform === "darwin") {
    try {
      if (orcaApp !== undefined)
        launcher = await ensureOrcaLauncher(userHome, paths.piMcpDirectory, orcaApp);
    } catch (error) {
      if (error instanceof LauncherError) throw error;
      throw new LauncherError(
        "could not create the Orca (Axon) launcher",
        LAUNCHER_EXIT_STATUS.profileFailure,
        { cause: error, remediation: "Check permissions for ~/Applications, then rerun setup." },
      );
    }
    try {
      telemetry = await ensureOrcaTelemetryDisabled(userHome);
    } catch (error) {
      if (error instanceof LauncherError) throw error;
      throw new LauncherError(
        "could not turn off Orca telemetry",
        LAUNCHER_EXIT_STATUS.profileFailure,
        {
          cause: error,
          remediation: "Check permissions for ~/Library/LaunchAgents, then rerun setup.",
        },
      );
    }
  }

  // Keep this short: details live in the README. Paths under HOME are shown with ~.
  const tilde = (path: string) =>
    path.startsWith(`${userHome}/`) ? `~${path.slice(userHome.length)}` : path;

  console.log("In Orca, set Settings → Agents → Pi → Command to:");
  console.log(`  ${shellQuote(paths.piWrapper)}`);
  console.log("Then launch Pi as Chat or CLI. To undo, reset that Command.");
  console.log("");
  if (launcher !== undefined) {
    console.log(`MCP & History: quit Orca (Cmd+Q), then open ${tilde(launcher)}.`);
  } else {
    const where = process.platform === "darwin" ? "Orca.app not found; " : "";
    const env = shellQuote(`PI_CODING_AGENT_DIR=${paths.piMcpDirectory}`);
    console.log(`MCP & History: ${where}start Orca with ${env}.`);
  }
  console.log("In Orca, check /mcp and History → All.");
  if (telemetry === undefined) {
    console.log(
      "Telemetry: start Orca with ORCA_TELEMETRY_DISABLED=1 ORCA_DIAGNOSTICS_DISABLED=1.",
    );
  } else if (telemetry.applied) {
    console.log("Telemetry: off for every Orca launch on this Mac. Check Settings → Privacy.");
  } else {
    console.log("Telemetry: off from your next login on this Mac. Check Settings → Privacy.");
  }
  console.log("Orca setup is in beta; Workspace and Project history may miss Axon sessions.");
}
