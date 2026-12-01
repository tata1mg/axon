import { withAxonSafehouseSession } from "../../axon-safehouse/session.ts";
import { synchronizePiMcpConfig } from "../../harnesses/pi/setup/mcp-config.ts";
import { synchronizePiPackages } from "../../harnesses/pi/setup/packages/sync.ts";
import { materializePiResources } from "../../harnesses/pi/setup/resources.ts";
import { preparePiTools } from "../../harnesses/pi/setup/tools.ts";
import { loadHarnessAdapter, resolveHarnessRegistration } from "../../harnesses/registry.ts";
import type { PaseoSetupOptions } from "../../integrations/paseo.ts";
import type {
  HarnessLaunchContext,
  HarnessRegistration,
  LaunchContext,
} from "../../launcher/contracts.ts";
import type { IntegrationSetupOptions } from "../../integrations/json-config.ts";
import { LauncherError } from "../../launcher/errors.ts";
import { resolveExecutablePath } from "../../launcher/executable.ts";
import { LAUNCHER_EXIT_STATUS } from "../../launcher/exit-status.ts";
import { PRODUCT_IDENTITY } from "../../product/identity.ts";
import { AXON_MANIFEST, EMBEDDED_PI_RESOURCES } from "../../product/manifest.ts";
import { resolveAxonPaths } from "../../product/paths.ts";
import { runPaseoSetup } from "./setup-paseo.ts";
import { runT3CodeSetup } from "./setup-t3code.ts";

export interface SetupOptions extends IntegrationSetupOptions {
  readonly syncPackages?: boolean;
}

/** Local-only setup targets that edit another app's config and need no sign-in. */
const INTEGRATION_SETUPS: Readonly<
  Record<
    string,
    (options: IntegrationSetupOptions, environment: NodeJS.ProcessEnv, cwd: string) => Promise<void>
  >
> = { paseo: runPaseoSetup, t3code: runT3CodeSetup };

export async function runSetup(
  harnessToken: string,
  options: SetupOptions,
  environment: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<void> {
  const integration = Object.hasOwn(INTEGRATION_SETUPS, harnessToken)
    ? INTEGRATION_SETUPS[harnessToken]
    : undefined;
  if (integration !== undefined) {
    if (options.syncPackages === true) {
      throw new LauncherError(
        "--sync-packages applies only to Pi setup",
        LAUNCHER_EXIT_STATUS.usage,
      );
    }
    await integration(options, environment, cwd);
    return;
  }
  if (options.config !== undefined || options.yes === true) {
    throw new LauncherError(
      "--config and --yes apply only to Paseo and T3 Code setup",
      LAUNCHER_EXIT_STATUS.usage,
    );
  }
  if (options.syncPackages !== true) {
    throw new LauncherError("setup requires an explicit operation", LAUNCHER_EXIT_STATUS.usage, {
      remediation: `Run ${PRODUCT_IDENTITY.command} setup pi --sync-packages.`,
    });
  }

  const registration = resolveHarnessRegistration(harnessToken);
  if (registration?.id !== "pi") {
    throw new LauncherError(
      `setup supports pi, paseo, or t3code, received: ${harnessToken}`,
      LAUNCHER_EXIT_STATUS.usage,
      { remediation: `Run ${PRODUCT_IDENTITY.command} setup pi --sync-packages.` },
    );
  }

  return withAxonSafehouseSession(
    { cwd, environment, paths: resolveAxonPaths(environment) },
    (context) => runAxonSafehouseSetup(registration, context),
  );
}

async function runAxonSafehouseSetup(
  registration: HarnessRegistration,
  launchContext: LaunchContext,
): Promise<void> {
  const { cwd, environment } = launchContext;
  const adapter = await loadHarnessAdapter(registration.id);
  // Explicit setup installs the isolated exact-version Pi runtime when absent.
  const executable =
    adapter.resolveExecutable === undefined
      ? (await resolveExecutablePath(registration, environment, cwd)).path
      : await adapter.resolveExecutable(launchContext, registration, {
          userArguments: [],
          allowInstall: true,
        });
  const context: HarnessLaunchContext = Object.freeze({
    ...launchContext,
    executable,
    registration,
  });

  const resources = await materializePiResources(context.paths, EMBEDDED_PI_RESOURCES);
  const packages = await synchronizePiPackages({
    allowInstall: true,
    context,
    manifest: AXON_MANIFEST,
  });
  const tools = await preparePiTools(context);
  const mcp = await synchronizePiMcpConfig({
    environment,
    force: true,
    stampPath: context.paths.piMcpSyncState,
  });

  for (const warning of packages.warnings) {
    console.error(`${PRODUCT_IDENTITY.command}: pi package warning: ${warning}`);
  }
  if (tools.warning !== undefined) {
    console.error(`${PRODUCT_IDENTITY.command}: pi tools warning: ${tools.warning}`);
  }
  if (mcp.warning !== undefined) {
    console.error(`${PRODUCT_IDENTITY.command}: pi mcp warning: ${mcp.warning}`);
  }
  console.log(`Pi executable: ${executable}`);
  console.log(`Pi resources ready: ${resources.runtimeDirectory}`);
  console.log(`Pi search tools: ${tools.summary}`);
  console.log(
    packages.packages.length === 0
      ? "Pi required packages: none configured"
      : `Pi required packages ready: ${packages.packages.length}`,
  );
}
