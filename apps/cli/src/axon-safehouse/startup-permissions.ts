import { LauncherError } from "../launcher/errors.ts";
import { LAUNCHER_EXIT_STATUS } from "../launcher/exit-status.ts";
import { formatHomePath } from "../sessions/display.ts";

export class AxonSafehouseProtectedPathPermissionError extends LauncherError {
  constructor(path: string, cause: Error) {
    const display = JSON.stringify(formatHomePath(path).replace(/[\p{Cc}\p{Cf}]/gu, "?"));
    super(
      `Axon Safehouse could not inspect ${display} to keep it protected`,
      LAUNCHER_EXIT_STATUS.profileFailure,
      {
        cause,
        remediation:
          "Restore metadata access for the Axon launcher in the host OS or enclosing sandbox, then retry. This path stays protected from agents. If access cannot change for this process, quit and relaunch Axon.",
      },
    );
  }
}

/** Retry sandbox preparation only, never a child process or a tool that already ran. */
export async function prepareSafehouseWithPermissionRetry<Result>(
  prepare: () => Promise<Result>,
  confirmRetry?: (error: AxonSafehouseProtectedPathPermissionError) => Promise<boolean>,
): Promise<Result> {
  try {
    return await prepare();
  } catch (error) {
    if (!(error instanceof AxonSafehouseProtectedPathPermissionError) || !confirmRetry) throw error;
    if (!(await confirmRetry(error))) throw error;
  }
  return prepare();
}
