import { homedir } from "node:os";
import { join } from "node:path";

import { type IntegrationSetupOptions, isAppInstalled } from "../../integrations/json-config.ts";
import { ensureOrcaLauncher } from "../../integrations/orca-launcher.ts";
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
  if (process.platform === "darwin") {
    try {
      launcher = await ensureOrcaLauncher(userHome, paths.piSessions);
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

  console.log("In Orca, open Settings → Agents → Pi and set Command to:");
  console.log(`  ${shellQuote(paths.piWrapper)}`);
  console.log("Select Chat for a native tab or CLI for a terminal, then launch Pi.");
  console.log("The entry stays named Pi, but new Pi launches on this host will run Axon.");
  console.log("To undo, restore the previous Command or reset it to Orca's default.");

  if (launcher !== undefined) {
    console.log("For Axon History, quit Orca (Cmd+Q) and reopen with this launcher:");
    console.log(`  ${launcher}`);
    console.log("Open it from Finder or drag it to the Dock for future launches.");
    console.log(`The launcher sets PI_CODING_AGENT_DIR=${paths.piSessions} for Orca.`);
  } else {
    console.log("For Axon History, set PI_CODING_AGENT_DIR before starting the Orca host:");
    console.log(`  ${paths.piSessions}`);
    console.log("For the same Orca privacy settings, start the host with these variables too:");
    console.log("  ORCA_TELEMETRY_DISABLED=1 ORCA_DIAGNOSTICS_DISABLED=1");
  }
  console.log("In Orca, open Agent Session History → All, then refresh.");
  console.log("This integration is in beta. Workspace and Project views may omit Axon sessions.");
  console.log("For a session that appears in History, use Resume in New Chat where available.");

  if (telemetry !== undefined) {
    console.log("Orca telemetry and diagnostics are turned off for every Orca launch on this Mac.");
    console.log("Setup set ORCA_TELEMETRY_DISABLED=1 and ORCA_DIAGNOSTICS_DISABLED=1, and keeps");
    console.log(`them after you log in again with this LaunchAgent: ${telemetry.agent}`);
    if (!telemetry.applied) {
      console.log("They could not be set for this login session; log out and back in to apply.");
    }
    console.log("To confirm, quit Orca (Cmd+Q), reopen it, and open Settings → Privacy:");
    console.log("  Below Share anonymous usage data: Telemetry is disabled by the");
    console.log("  ORCA_TELEMETRY_DISABLED environment variable. The switch is greyed out and");
    console.log("  may still show your saved choice.");
    console.log("  Above Send app diagnostics to support: ORCA_DIAGNOSTICS_DISABLED=1 is set —");
    console.log("  app diagnostics are off.");
  }
  console.log("No Orca settings were changed by setup.");
}
