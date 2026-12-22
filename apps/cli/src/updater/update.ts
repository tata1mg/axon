import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";

import { BUILD_INFO, type BuildInfo } from "../build-info.ts";
import { isCiEnvironment } from "../harnesses/pi/setup/packages/invocation.ts";
import { prepareSharedMcp } from "../harnesses/pi/shared-mcp.ts";
import { LauncherError } from "../launcher/errors.ts";
import { LAUNCHER_EXIT_STATUS } from "../launcher/exit-status.ts";
import { FileLockTimeoutError, withFileLock } from "../launcher/file-lock.ts";
import { sameFile } from "../launcher/managed-binary.ts";
import { resolveServiceUrl, SERVICE_ENDPOINTS } from "../product/endpoints.ts";
import { type AxonPaths, resolveAxonPaths } from "../product/paths.ts";
import {
  describeReleaseChannel,
  type ReleaseChannel,
  readReleaseChannel,
  releaseChannelForVersion,
  saveReleaseChannel,
} from "../product/release-channel.ts";
import {
  hostReleaseTarget,
  isReleaseTarget,
  type ReleaseTarget,
} from "../product/release-targets.ts";
import { emitProductEvent, productFailureReason } from "../telemetry/product-events.ts";
import {
  assertReleaseVersion,
  downloadVerifiedRelease,
  latestReleaseVersion,
  ReleaseAccessError,
  type ReleaseClient,
} from "./release.ts";
import { recordUpdateStatus } from "./status.ts";

const BACKGROUND_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const FAILED_CHECK_INTERVAL_MS = 60 * 60 * 1000;
/** Retry delay after losing the lock to another updater; long enough to cover a download. */
const BUSY_CHECK_INTERVAL_MS = 10 * 60 * 1000;
const NO_UPDATE_ENV = "AXON_NO_UPDATE";

/**
 * The one gate shared by the foreground startup check, the background scheduler, and the
 * background worker, so their opt-outs cannot drift apart.
 */
export function automaticUpdatesAllowed(build: BuildInfo, environment: NodeJS.ProcessEnv): boolean {
  return (
    build.kind === "binary" &&
    isReleaseTarget(build.target) &&
    environment[NO_UPDATE_ENV] !== "1" &&
    !isCiEnvironment(environment)
  );
}

export interface UpdateProgress {
  readonly stage: "check" | "download" | "verify";
  readonly version?: string;
}

export interface UpdateContext {
  readonly build: BuildInfo;
  readonly paths: AxonPaths;
  readonly executable: string;
  readonly client: ReleaseClient;
  readonly verifySignature?: (path: string) => Promise<void>;
  readonly onProgress?: ((progress: UpdateProgress) => void) | undefined;
  /** Set only by `axon update --channel`; the only way to move to an older release. */
  readonly channel?: ReleaseChannel;
  /** How long to wait for another updater; the file-lock default when unset. */
  readonly lockTimeoutMs?: number;
}

export function updateContext(): UpdateContext {
  return {
    build: BUILD_INFO,
    paths: resolveAxonPaths(),
    executable: process.execPath,
    client: {
      baseUrl: resolveServiceUrl(BUILD_INFO.serviceOrigin, SERVICE_ENDPOINTS.release.base),
    },
  };
}

/** Returns the release target to update to: always the one this binary was built for. */
function supportedTarget(context: UpdateContext): ReleaseTarget {
  const { kind, target, version } = context.build;
  if (kind !== "binary" || !isReleaseTarget(target) || target !== hostReleaseTarget()) {
    throw new Error("updates require a managed macOS release binary built for this host");
  }
  assertReleaseVersion(version);
  return target;
}

async function assertManagedInstallation(context: UpdateContext): Promise<void> {
  const { paths, executable } = context;
  const [home, bin, managed, running] = await Promise.all([
    lstat(paths.home),
    lstat(paths.bin),
    lstat(paths.managedBinary),
    stat(executable),
  ]);
  if (
    !home.isDirectory() ||
    home.isSymbolicLink() ||
    !bin.isDirectory() ||
    bin.isSymbolicLink() ||
    !managed.isFile() ||
    managed.isSymbolicLink() ||
    (process.getuid !== undefined &&
      (home.uid !== process.getuid() ||
        bin.uid !== process.getuid() ||
        managed.uid !== process.getuid())) ||
    (home.mode & 0o077) !== 0 ||
    (bin.mode & 0o077) !== 0 ||
    managed.dev !== running.dev ||
    managed.ino !== running.ino ||
    resolve(paths.managedBinary) === "/"
  ) {
    throw new Error("refusing to update an unsafe or unmanaged installation");
  }
}

async function verifyStagedBinary(
  context: UpdateContext,
  binary: string,
  version: string,
): Promise<void> {
  await chmod(binary, 0o755);
  if (context.verifySignature) {
    await context.verifySignature(binary);
  } else {
    const signature = Bun.spawn(["codesign", "--verify", "--verbose=2", binary], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: 10_000,
    });
    if ((await signature.exited) !== 0)
      throw new Error("downloaded binary has an invalid code signature");
  }
  if ((await probeVersion(binary)) !== version) {
    throw new Error("downloaded binary reports the wrong version");
  }
}

async function probeVersion(binary: string): Promise<string | undefined> {
  try {
    const probe = Bun.spawn([binary, "--version"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 10_000,
    });
    const output = await new Response(probe.stdout).text();
    // Beta builds append the update channel to --version; stable builds must print the bare
    // version, which every released stable updater compares exactly.
    const reported = output.trim().replace(/ \(channel: (?:stable|beta|unknown)\)$/, "");
    return (await probe.exited) === 0 ? reported : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Another Axon process (usually the detached background worker) may already have installed
 * `version` since this launcher started. The executable path then resolves to the new file, so
 * only the managed binary's own version can tell. Avoids downloading the same release twice,
 * and never replaces a binary newer than `version`, except when the user explicitly switches
 * channels (beta to stable may move backwards). An unknown version is a failure, not "older":
 * guessing would let a stale launcher overwrite whatever another process installed.
 */
async function alreadyInstalled(context: UpdateContext, version: string): Promise<boolean> {
  const installed = await probeVersion(context.paths.managedBinary);
  if (installed === undefined) throw new Error("could not determine the installed axon version");
  assertReleaseVersion(installed);
  const switchingChannel =
    context.channel !== undefined && context.channel !== releaseChannelForVersion(installed);
  const order = Bun.semver.order(installed, version);
  return switchingChannel ? order === 0 : order >= 0;
}

/** Automatic and plain `axon update` runs follow the saved channel; stable when none is saved. */
function selectedClient(context: UpdateContext): ReleaseClient {
  return { ...context.client, channel: context.channel ?? readReleaseChannel(context.paths.home) };
}

async function latest(context: UpdateContext): Promise<string> {
  supportedTarget(context);
  return latestReleaseVersion(selectedClient(context));
}

export async function checkForUpdate(
  context: UpdateContext = updateContext(),
): Promise<string | undefined> {
  const startedAt = Date.now();
  context.onProgress?.({ stage: "check" });
  try {
    const version = await latest(context);
    const order = Bun.semver.order(version, context.build.version);
    // Switching channels may install an older release, never the same one again.
    const switching =
      context.channel !== undefined &&
      (context.channel !== describeReleaseChannel(context.paths.home) ||
        context.channel !== releaseChannelForVersion(context.build.version));
    const available = order > 0 || (switching && order !== 0);
    emitProductEvent({
      category: "update",
      stage: "check",
      outcome: "success",
      reason: available ? undefined : "up_to_date",
      version: context.build.version,
      durationMs: Date.now() - startedAt,
    });
    return available ? version : undefined;
  } catch (error) {
    emitProductEvent({
      category: "update",
      stage: "check",
      outcome: "failed",
      reason: productFailureReason(error),
      version: context.build.version,
      durationMs: Date.now() - startedAt,
    });
    throw error;
  }
}

interface UpdateOutcome {
  /** Newest installed version, or undefined when this build is already current. */
  readonly version: string | undefined;
  /** False when another process installed `version` first. */
  readonly installedHere: boolean;
}

async function performUpdate(context: UpdateContext): Promise<UpdateOutcome> {
  const target = supportedTarget(context);
  await assertManagedInstallation(context);
  const version = await checkForUpdate(context);
  // Prepare aliases before switching binaries, including switches to older releases that
  // do not know about shared MCP state yet. Never leave beta-only installs behind.
  if (context.channel !== undefined)
    await prepareSharedMcp(context.paths, { createBetaAliases: context.channel === "beta" });
  if (!version) {
    if (context.channel !== undefined)
      await saveReleaseChannel(context.paths.home, context.channel);
    // Clears an older "available" status once this build has caught up.
    await recordUpdateStatus(context.paths, context.build.version, context.build.version);
    return { version: undefined, installedHere: false };
  }
  // The process that installed it recorded the status.
  if (await alreadyInstalled(context, version)) {
    if (context.channel !== undefined)
      await saveReleaseChannel(context.paths.home, context.channel);
    return { version, installedHere: false };
  }
  context.onProgress?.({ stage: "download", version });
  try {
    await activateRelease(context, target, version);
  } catch (error) {
    // Sessions can still offer the release, for `axon update` to retry. Label the managed
    // binary with this build's version only while it is still this build.
    if (await sameFile(context.executable, context.paths.managedBinary)) {
      await recordUpdateStatus(context.paths, context.build.version, version);
    }
    throw error;
  }
  await recordUpdateStatus(context.paths, version, version);
  return { version, installedHere: true };
}

async function activateRelease(
  context: UpdateContext,
  target: ReleaseTarget,
  version: string,
): Promise<void> {
  // The staging directory lives on the same filesystem as the installed binary.
  const staging = await mkdtemp(join(context.paths.bin, ".axon-update-"));
  try {
    const binary = await downloadVerifiedRelease(selectedClient(context), version, staging, target);
    context.onProgress?.({ stage: "verify", version });
    await verifyStagedBinary(context, binary, version);
    // Recheck the inode immediately before activation: a different updater or user may
    // have replaced the executable while we were downloading.
    await assertManagedInstallation(context);
    const backup = join(staging, "axon.prev");
    await copyFile(context.paths.managedBinary, backup);
    // Activate with one atomic rename; only then replace the previous backup.
    // If the backup cannot be installed, restore the original before reporting failure.
    await rename(binary, context.paths.managedBinary);
    try {
      await rename(backup, context.paths.previousBinary);
    } catch (error) {
      await rename(backup, context.paths.managedBinary);
      throw error;
    }
    if (context.channel !== undefined) {
      try {
        // Commit the selection only after verification and activation. If it cannot be saved,
        // restore the previous executable: never leave a beta binary on the stable channel.
        await saveReleaseChannel(context.paths.home, context.channel);
      } catch (error) {
        await copyFile(context.paths.previousBinary, backup);
        await rename(backup, context.paths.managedBinary);
        throw error;
      }
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function installUpdate(
  context: UpdateContext = updateContext(),
): Promise<string | undefined> {
  const startedAt = Date.now();
  try {
    supportedTarget(context);
    await assertManagedInstallation(context);
    const result = await withFileLock(
      join(context.paths.locks, "update.lock"),
      () => performUpdate(context),
      context.lockTimeoutMs === undefined ? {} : { timeoutMs: context.lockTimeoutMs },
    );
    emitProductEvent({
      category: "update",
      stage: "install",
      outcome: result.installedHere ? "success" : "skipped",
      reason: result.installedHere ? undefined : "up_to_date",
      version: result.version ?? context.build.version,
      durationMs: Date.now() - startedAt,
    });
    return result.version;
  } catch (error) {
    const busy = error instanceof FileLockTimeoutError;
    emitProductEvent({
      category: "update",
      stage: "install",
      outcome: busy ? "skipped" : "failed",
      reason: busy ? "busy" : productFailureReason(error),
      version: context.build.version,
      durationMs: Date.now() - startedAt,
    });
    let message = "could not update axon";
    if (error instanceof ReleaseAccessError) message = error.message;
    else if (busy) message = "another axon update is already in progress";
    throw new LauncherError(message, LAUNCHER_EXIT_STATUS.updateFailure, {
      cause: error,
      remediation: busy
        ? "Retry axon update after the other update finishes."
        : "Keep using the current installation and retry axon update. Beta may be unavailable or paused; to leave beta, run axon update --channel stable.",
    });
  }
}

/** Cheap pre-spawn throttle; the worker rechecks under the update lock. */
export async function backgroundCheckDue(paths: AxonPaths): Promise<boolean> {
  return Date.now() >= (await nextCheckAt(paths.updateState));
}

async function nextCheckAt(path: string): Promise<number> {
  try {
    const state: unknown = JSON.parse(await readFile(path, "utf8"));
    if (
      typeof state === "object" &&
      state !== null &&
      "nextCheckAt" in state &&
      typeof state.nextCheckAt === "number" &&
      Number.isFinite(state.nextCheckAt)
    ) {
      return state.nextCheckAt;
    }
  } catch {
    /* Missing/corrupt state means retry. */
  }
  return 0;
}

async function recordNextCheck(path: string, milliseconds: number): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ nextCheckAt: Date.now() + milliseconds }), {
      mode: 0o600,
    });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function runBackgroundUpdate(context: UpdateContext = updateContext()): Promise<void> {
  if (!automaticUpdatesAllowed(context.build, process.env)) return;
  try {
    await assertManagedInstallation(context);
    await mkdir(context.paths.locks, { recursive: true, mode: 0o700 });
    await withFileLock(
      join(context.paths.locks, "update.lock"),
      async () => {
        if (Date.now() < (await nextCheckAt(context.paths.updateState))) return;
        await recordNextCheck(context.paths.updateState, FAILED_CHECK_INTERVAL_MS);
        const startedAt = Date.now();
        try {
          const result = await performUpdate(context);
          emitProductEvent({
            category: "update",
            stage: "install",
            outcome: result.installedHere ? "success" : "skipped",
            reason: result.installedHere ? undefined : "up_to_date",
            version: result.version ?? context.build.version,
            durationMs: Date.now() - startedAt,
          });
        } catch (error) {
          emitProductEvent({
            category: "update",
            stage: "install",
            outcome: "failed",
            reason: productFailureReason(error),
            version: context.build.version,
            durationMs: Date.now() - startedAt,
          });
          throw error;
        }
        await recordNextCheck(context.paths.updateState, BACKGROUND_CHECK_INTERVAL_MS);
      },
      { timeoutMs: 100 },
    );
  } catch (error) {
    /* Best-effort worker never affects the user's completed command. */
    if (error instanceof FileLockTimeoutError) await deferBusyCheck(context.paths.updateState);
  }
}

/**
 * A foreground updater holding the lock does not write update.json, so without this every
 * scripted launch during its download would spawn another worker that also times out.
 * Leaves a later deadline alone; racing the holder's own write only schedules an earlier recheck.
 */
async function deferBusyCheck(path: string): Promise<void> {
  try {
    if (Date.now() >= (await nextCheckAt(path)))
      await recordNextCheck(path, BUSY_CHECK_INTERVAL_MS);
  } catch {
    /* Without state the next launch simply retries. */
  }
}
