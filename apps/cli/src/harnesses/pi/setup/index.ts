import type { HarnessLaunchContext } from "../../../launcher/contracts.ts";
import { isTrue } from "../../../launcher/debug-preview.ts";
import { LauncherError } from "../../../launcher/errors.ts";
import { LAUNCHER_EXIT_STATUS } from "../../../launcher/exit-status.ts";
import { PRODUCT_IDENTITY } from "../../../product/identity.ts";
import { AXON_MANIFEST, EMBEDDED_PI_RESOURCES } from "../../../product/manifest.ts";
import { prepareSharedMcp } from "../shared-mcp.ts";
import {
  classifyPiInvocation,
  currentPiInvocationEnvironment,
  isPiOffline,
  isPiRpcMode,
  type PiInvocationKind,
} from "./packages/invocation.ts";
import { synchronizePiPackages } from "./packages/sync.ts";
import { materializePiResources, type PiResourceMaterializationResult } from "./resources.ts";
import { preparePiTools } from "./tools.ts";

const DEBUG_ENVIRONMENT_VARIABLE = "AXON_DEBUG";

export interface PiSetupResult {
  readonly invocationKind: PiInvocationKind;
  readonly offline: boolean;
  /** A local client drives Pi over RPC and can show the Hub, like the TUI. */
  readonly rpc: boolean;
  /** Present for every non-administrative launch. */
  readonly materialization?: PiResourceMaterializationResult;
}

async function prepareRequiredResources(
  context: HarnessLaunchContext,
  allowInstall: boolean,
  debug: boolean,
): Promise<PiResourceMaterializationResult> {
  try {
    const resources = await materializePiResources(context.paths, EMBEDDED_PI_RESOURCES);
    const packages = await synchronizePiPackages({
      allowInstall,
      context,
      manifest: AXON_MANIFEST,
    });
    for (const warning of packages.warnings) {
      console.error(`${PRODUCT_IDENTITY.command}: pi package warning: ${warning}`);
    }
    if (debug) {
      console.error(
        `${PRODUCT_IDENTITY.command}: pi resources: ${resources.runtimeDirectory}; packages: ${packages.manifestHash}`,
      );
    }
    return resources;
  } catch (error) {
    if (error instanceof LauncherError) {
      throw error;
    }
    throw new LauncherError(
      "failed to prepare required Pi resources",
      LAUNCHER_EXIT_STATUS.materializationFailure,
      {
        cause: error,
        remediation: `Run ${PRODUCT_IDENTITY.command} setup pi --sync-packages.`,
      },
    );
  }
}

export async function preparePiSetup(
  context: HarnessLaunchContext,
  userArguments: readonly string[],
): Promise<PiSetupResult> {
  const debug = isTrue(context.environment[DEBUG_ENVIRONMENT_VARIABLE]);
  const invocationKind = classifyPiInvocation(
    userArguments,
    currentPiInvocationEnvironment(context.environment),
  );
  const offline = isPiOffline(context.environment, userArguments);
  const rpc = isPiRpcMode(userArguments);

  // Include `axon pi mcp ...`: every reader and writer must use the same MCP files.
  await prepareSharedMcp(context.paths);

  if (invocationKind === "administrative") {
    return { invocationKind, offline, rpc };
  }

  // Every online session needs the required packages, including RPC, print and CI.
  // Installer output is captured and progress goes to stderr, keeping stdout clean.
  const materialization = await prepareRequiredResources(context, !offline, debug);

  if (!offline) {
    try {
      const tools = await preparePiTools(context);
      if (debug) console.error(`${PRODUCT_IDENTITY.command}: pi tools: ${tools.summary}`);
      if (tools.warning)
        console.error(`${PRODUCT_IDENTITY.command}: pi tools warning: ${tools.warning}`);
    } catch (error) {
      // Downloads are best effort; do not turn a network outage into a launch failure.
      const message = error instanceof Error ? error.message : String(error);
      console.error(`${PRODUCT_IDENTITY.command}: pi tools preparation failed: ${message}`);
    }
  }

  return { invocationKind, offline, rpc, materialization };
}
