import { rename, rm, stat, writeFile } from "node:fs/promises";

import type { AxonPaths } from "../product/paths.ts";

/**
 * What the updater last learned, for running Pi sessions to compare with their own version.
 * Read by resources/extensions/axon-update-notice.ts; keep the shape in sync.
 *
 * `binary` identifies the managed file that `installedVersion` describes. A binary replaced
 * any other way (install script, manual copy, rollback) no longer matches, so a session never
 * labels it with a version it does not have.
 */
export interface UpdateStatus {
  readonly schemaVersion: 1;
  /** Version of the managed binary identified by `binary`. */
  readonly installedVersion: string;
  /** Newest release the last check found; at least `installedVersion` unless an install failed. */
  readonly latestVersion: string;
  readonly binary: string;
}

/** Device and inode: an atomic rename gives an updated binary a new identity. */
export async function binaryIdentity(path: string): Promise<string> {
  const status = await stat(path);
  return `${status.dev}:${status.ino}`;
}

/**
 * Best effort: a status that cannot be written only hides the in-session notice, so it must
 * never fail the update that produced it. Called under the update lock.
 */
export async function recordUpdateStatus(
  paths: AxonPaths,
  installedVersion: string,
  latestVersion: string,
): Promise<void> {
  const temporary = `${paths.updateStatus}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    const status: UpdateStatus = {
      schemaVersion: 1,
      installedVersion,
      latestVersion,
      binary: await binaryIdentity(paths.managedBinary),
    };
    await writeFile(temporary, `${JSON.stringify(status)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, paths.updateStatus);
  } catch {
    /* The notice is optional. */
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}
