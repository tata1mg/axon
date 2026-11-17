import { dirname, join } from "node:path";

import { runAxonSafehouseCommand } from "../../../axon-safehouse/session.ts";
import type { HarnessLaunchContext } from "../../../launcher/contracts.ts";
import { resolveCommandOnPath } from "../../../launcher/executable.ts";
import { withFileLock } from "../../../launcher/file-lock.ts";
import { PRODUCT_IDENTITY } from "../../../product/identity.ts";
import { createPiEnvironment } from "../environment.ts";
import { isManagedPiExecutable, PI_PACKAGE_NAME } from "../installation.ts";

const FD_SETUP_TIMEOUT_MS = 150_000;

// Run the downloader shipped with the pinned Pi runtime, not a second implementation
// in Axon or the unsandboxed launcher. Pi will find the result before mounting its UI.
const PREPARE_FD_SCRIPT = `
import { pathToFileURL } from "node:url";

const { ensureTool } = await import(pathToFileURL(process.argv[1]).href);
const executable = await ensureTool("fd", (status) => {
  if (status.type === "warning") console.error(status.message);
});
if (!executable) process.exitCode = 1;
`;

export async function preparePiFd(
  context: HarnessLaunchContext,
): Promise<{ readonly summary: string; readonly warning?: string }> {
  // Alternate/fake executables do not own the pinned runtime's internal modules.
  if (!isManagedPiExecutable(context.paths, context.executable)) {
    return { summary: "skipped for an unmanaged Pi executable" };
  }
  const sharedAgentDirectory = join(dirname(context.paths.piRuntime), "pi");
  const binDirectory = join(sharedAgentDirectory, "bin");
  const environment = createPiEnvironment(context.environment, context.paths, {
    // Helpers are shared across projects, but remain isolated by release channel.
    PI_CODING_AGENT_DIR: sharedAgentDirectory,
  });
  const findFd = async (): Promise<string | undefined> =>
    (await resolveCommandOnPath("fd", environment, context.cwd)) ??
    (await resolveCommandOnPath("fdfind", environment, context.cwd));
  if (await findFd()) return { summary: "fd already available" };

  const node = await resolveCommandOnPath("node", environment, context.cwd);
  const toolsManager = join(
    dirname(dirname(context.executable)),
    PI_PACKAGE_NAME,
    "dist",
    "utils",
    "tools-manager.js",
  );
  if (!node || !(await Bun.file(toolsManager).exists())) {
    return { summary: "fd setup deferred to Pi" };
  }

  return withFileLock(join(context.paths.locks, "pi-tools.lock"), async () => {
    // Another Axon launch may have completed the shared download while we waited.
    if (await findFd()) return { summary: "fd already available" };
    console.error(`${PRODUCT_IDENTITY.command}: preparing fd for file search...`);
    const result = await runAxonSafehouseCommand(
      context,
      {
        executable: node,
        arguments: ["--input-type=module", "--eval", PREPARE_FD_SCRIPT, toolsManager],
        cwd: context.cwd,
        environment,
      },
      {
        purpose: "provision",
        writePaths: [binDirectory],
        timeoutMs: FD_SETUP_TIMEOUT_MS,
      },
    );
    if (result.exitCode !== 0 || result.signalCode !== null) {
      return {
        summary: "fd setup deferred to Pi",
        warning: result.stderr.trim() || "fd preparation failed; Pi will retry at startup",
      };
    }
    return { summary: "fd ready" };
  });
}
