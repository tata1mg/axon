import { BUILD_INFO, type BuildInfo } from "../../build-info.ts";
import type { EnvironmentOverrides } from "../../launcher/environment.ts";
import { isRunningManagedBinary } from "../../launcher/managed-binary.ts";
import type { AxonPaths } from "../../product/paths.ts";
import { binaryIdentity } from "../../updater/status.ts";

/** Read by resources/extensions/axon-update-notice.ts; keep the names in sync. */
export const UPDATE_NOTICE_VARIABLES = Object.freeze({
  status: "PI_AXON_UPDATE_STATUS_FILE",
  binary: "PI_AXON_MANAGED_BINARY",
  binaryId: "PI_AXON_MANAGED_BINARY_ID",
});

/** Never inherited: a nested `axon` launch must describe its own binary or none. */
export const UPDATE_NOTICE_REMOVALS: EnvironmentOverrides = Object.freeze(
  Object.fromEntries(Object.values(UPDATE_NOTICE_VARIABLES).map((name) => [name, undefined])),
);

/**
 * Interactive launches of the managed binary tell Pi which file they started from, so the session
 * can notice when an update replaces it. Source runs and package-manager copies are never
 * replaced by the updater, so they get no notice.
 */
export async function createUpdateNoticeOverrides(
  paths: AxonPaths,
  options: {
    readonly interactive: boolean;
    readonly build?: BuildInfo;
    readonly isManagedBinary?: (paths: AxonPaths) => Promise<boolean>;
  },
): Promise<EnvironmentOverrides> {
  const build = options.build ?? BUILD_INFO;
  if (!options.interactive || build.kind !== "binary") return UPDATE_NOTICE_REMOVALS;
  try {
    if (!(await (options.isManagedBinary ?? isRunningManagedBinary)(paths))) {
      return UPDATE_NOTICE_REMOVALS;
    }
    return {
      [UPDATE_NOTICE_VARIABLES.status]: paths.updateStatus,
      [UPDATE_NOTICE_VARIABLES.binary]: paths.managedBinary,
      [UPDATE_NOTICE_VARIABLES.binaryId]: await binaryIdentity(paths.managedBinary),
    };
  } catch {
    return UPDATE_NOTICE_REMOVALS;
  }
}
