import { constants } from "node:fs";
import { lstat, mkdir, open, rename } from "node:fs/promises";
import { dirname } from "node:path";

import { withFileLock } from "../../launcher/file-lock.ts";

export interface BoundedLogOptions {
  /** Rotate to `<log>.1` (replacing it) once the log would exceed this size. */
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
  readonly retryDelayMs?: number;
}

/**
 * Append one line to an owner-only, size-bounded log shared by concurrent Axon/Pi processes.
 * Best effort: a busy or unwritable log never throws, delays callers past the lock timeout, or
 * prints anything over a terminal another process may own. Node-compatible: Pi bundles use it.
 * Resolves to whether the line was written, for callers that can retry later.
 */
export async function appendBoundedLog(
  lockFile: string,
  logFile: string,
  line: string,
  options: BoundedLogOptions = {},
): Promise<boolean> {
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  try {
    return await withFileLock(
      lockFile,
      async () => {
        const directory = dirname(logFile);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const directoryStatus = await lstat(directory);
        if (
          !directoryStatus.isDirectory() ||
          (process.getuid !== undefined && directoryStatus.uid !== process.getuid())
        ) {
          return false;
        }
        const openLog = () =>
          open(
            logFile,
            constants.O_WRONLY |
              constants.O_APPEND |
              constants.O_CREAT |
              constants.O_NOFOLLOW |
              constants.O_NONBLOCK,
            0o600,
          );
        let file = await openLog();
        try {
          const status = await file.stat();
          if (
            !status.isFile() ||
            status.nlink !== 1 ||
            (process.getuid !== undefined && status.uid !== process.getuid())
          ) {
            return false;
          }
          await file.chmod(0o600);
          if (status.size + Buffer.byteLength(line) > maxBytes) {
            await file.close();
            await rename(logFile, `${logFile}.1`);
            file = await openLog();
          }
          await file.chmod(0o600);
          await file.writeFile(line, "utf8");
          return true;
        } finally {
          await file.close();
        }
      },
      { timeoutMs: options.timeoutMs ?? 250, retryDelayMs: options.retryDelayMs ?? 25 },
    );
  } catch {
    // Best effort only; never log the logging failure or its potentially private path.
    return false;
  }
}
