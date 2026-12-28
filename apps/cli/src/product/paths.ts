import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { BUILD_INFO } from "../build-info.ts";
import { PRODUCT_IDENTITY } from "./identity.ts";
import { releaseStateHome } from "./release-channel.ts";

export interface AxonPaths {
  readonly home: string;
  readonly logs: string;
  readonly sharedAuthDirectory: string;
  readonly sharedAuthFile: string;
  readonly sharedAuthLock: string;
  readonly bin: string;
  readonly managedBinary: string;
  readonly previousBinary: string;
  readonly piWrapper: string;
  readonly runtime: string;
  readonly runtimeCurrent: string;
  readonly pi: string;
  readonly piMcpDirectory: string;
  readonly piSessions: string;
  readonly piPackageState: string;
  readonly piPackageLock: string;
  readonly piInstallLock: string;
  readonly piRuntime: string;
  readonly piExecutableState: string;
  readonly hubCatalogInstalls: string;
  readonly materializationLock: string;
  readonly staged: string;
  readonly stagedBinary: string;
  readonly stagedMetadata: string;
  readonly locks: string;
  readonly launcherState: string;
  readonly updateState: string;
  readonly updateStatus: string;
  readonly holdState: string;
}

export function resolveAxonPaths(
  environment: NodeJS.ProcessEnv = process.env,
  userHome: string = environment["HOME"] || process.env["HOME"] || homedir(),
): AxonPaths {
  const configuredHome = environment[PRODUCT_IDENTITY.homeEnvironmentVariable]?.trim();
  const home = resolve(configuredHome || join(userHome, PRODUCT_IDENTITY.defaultHomeDirectoryName));
  // Authentication belongs to the OS user, never to AXON_HOME or a project.
  const sharedAuthDirectory = resolve(userHome, PRODUCT_IDENTITY.sharedAuthDirectoryName);
  const bin = join(home, "bin");
  const stateHome =
    BUILD_INFO.kind === "binary" ? releaseStateHome(home, BUILD_INFO.version) : home;
  const runtime = join(stateHome, "runtime");
  const pi = join(stateHome, "pi");
  // MCPs and conversations are shared; settings, packages and runtimes remain channel-specific.
  const piMcpDirectory = join(home, "pi");
  const piSessions = join(home, "pi", "sessions");
  const locks = join(home, "locks");
  const staged = join(home, "staged");

  return Object.freeze({
    home,
    // process-logger.cjs derives the same folder itself: it runs standalone inside Pi.
    logs: join(home, "logs"),
    sharedAuthDirectory,
    sharedAuthFile: join(sharedAuthDirectory, PRODUCT_IDENTITY.sharedAuthFileName),
    sharedAuthLock: join(sharedAuthDirectory, "locks", "session.lock"),
    bin,
    managedBinary: join(bin, PRODUCT_IDENTITY.command),
    previousBinary: join(bin, `${PRODUCT_IDENTITY.command}.prev`),
    piWrapper: join(bin, `${PRODUCT_IDENTITY.command}-pi`),
    runtime,
    runtimeCurrent: join(runtime, "current"),
    pi,
    piMcpDirectory,
    piSessions,
    piPackageState: join(stateHome, "pi-packages.json"),
    piPackageLock: join(locks, "pi-packages.lock"),
    piInstallLock: join(locks, "pi-install.lock"),
    piRuntime: join(stateHome, "pi-runtime"),
    piExecutableState: join(stateHome, "pi-executable.json"),
    hubCatalogInstalls: join(home, "hub-catalog-installs.json"),
    materializationLock: join(locks, "materialization.lock"),
    staged,
    stagedBinary: join(staged, PRODUCT_IDENTITY.command),
    stagedMetadata: join(staged, "meta.json"),
    locks,
    launcherState: join(home, "state.json"),
    updateState: join(home, "update.json"),
    updateStatus: join(home, "update-status.json"),
    holdState: join(home, "hold.json"),
  });
}
