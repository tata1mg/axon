import { detectLaunchHost, type LaunchHost } from "../../launch-host.ts";
import { normalizeWorkflowName, WORKFLOW_ENV } from "../../workflow.ts";
import { detectTerminalType, type TerminalType } from "./terminal.ts";

export { normalizeWorkflowName, WORKFLOW_ENV } from "../../workflow.ts";

export interface ResourceEnvironment {
  readonly extensionVersion: string;
  readonly piVersion?: string;
  readonly cliVersion?: string;
  readonly workflowName?: string;
  /** Whether this Axon process runs inside Axon Safehouse; absent outside Axon. */
  readonly safehouse?: "enabled" | "disabled";
  readonly osType: string;
  readonly hostArch: string;
  readonly runtimeName: string;
  readonly runtimeVersion: string;
  readonly terminalType: TerminalType;
  readonly launchHost: LaunchHost;
}

export type PiModuleImporter = () => Promise<{ VERSION?: unknown }>;

export const PI_ORG_TELEMETRY_VERSION = "0.6.0-axon.1";

const OS_TYPES: Readonly<Record<string, string>> = {
  win32: "windows",
  sunos: "solaris",
};

const HOST_ARCHS: Readonly<Record<string, string>> = {
  x64: "amd64",
  ia32: "x86",
  arm: "arm32",
};

/**
 * The extension is bundled into the Axon executable and materialized as a
 * standalone ESM asset, so no adjacent package.json exists at runtime.
 */
export function readExtensionVersion(): string {
  return PI_ORG_TELEMETRY_VERSION;
}

/**
 * Read pi's version through a lazy dynamic import so the extension never statically evaluates
 * pi's module graph. Returns undefined when pi cannot be imported.
 */
export async function readPiVersion(
  importer: PiModuleImporter = () => import("@earendil-works/pi-coding-agent"),
): Promise<string | undefined> {
  try {
    const module = await importer();
    return typeof module.VERSION === "string" && module.VERSION ? module.VERSION : undefined;
  } catch {
    return undefined;
  }
}

export function describeEnvironment(
  piVersion?: string,
  extensionVersion: string = readExtensionVersion(),
  platform: string = process.platform,
  arch: string = process.arch,
  versions: NodeJS.ProcessVersions = process.versions,
  terminalType: TerminalType = detectTerminalType(),
  launchHost: LaunchHost = detectLaunchHost(),
): ResourceEnvironment {
  const bun = Reflect.get(versions, "bun") as string | undefined;
  const workflowName = normalizeWorkflowName(process.env[WORKFLOW_ENV]);
  const cliVersion =
    process.env["PI_AXON_CLI_VERSION"] &&
    /^[a-zA-Z0-9._+-]{1,80}$/.test(process.env["PI_AXON_CLI_VERSION"])
      ? process.env["PI_AXON_CLI_VERSION"]
      : undefined;
  // The launcher sets this marker only for sandboxed Pi processes and clears it otherwise.
  const safehouse =
    process.env["PI_AXON_SAFEHOUSE"] === "safehouse"
      ? "enabled"
      : cliVersion
        ? "disabled"
        : undefined;
  return {
    extensionVersion,
    ...(piVersion ? { piVersion } : {}),
    ...(cliVersion ? { cliVersion } : {}),
    ...(workflowName ? { workflowName } : {}),
    ...(safehouse ? { safehouse } : {}),
    osType: OS_TYPES[platform] ?? platform,
    hostArch: HOST_ARCHS[arch] ?? arch,
    runtimeName: bun ? "bun" : "node",
    runtimeVersion: bun ?? versions.node,
    terminalType,
    launchHost,
  };
}
