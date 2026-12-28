import { dirname, join } from "node:path";

import { runAxonSafehouseCommand } from "../../../axon-safehouse/session.ts";
import type { HarnessLaunchContext } from "../../../launcher/contracts.ts";
import { resolveCommandOnPath } from "../../../launcher/executable.ts";
import { withFileLock } from "../../../launcher/file-lock.ts";
import { PRODUCT_IDENTITY } from "../../../product/identity.ts";
import { createPiEnvironment } from "../environment.ts";
import { isManagedPiExecutable, PI_PACKAGE_NAME } from "../installation.ts";

const TOOL_SETUP_TIMEOUT_MS = 150_000;

// Reuse the pinned runtime's downloader outside the session sandbox. Prepare both
// helpers before Pi or a brokered worker can trigger a runtime download/extraction.
const PREPARE_TOOLS_SCRIPT = `
import { pathToFileURL } from "node:url";

const { ensureTool } = await import(pathToFileURL(process.argv[1]).href);
const executables = await Promise.all(["fd", "rg"].map((tool) =>
  ensureTool(tool, (status) => {
    if (status.type === "warning") console.error(status.message);
  }),
));
if (executables.some((executable) => !executable)) process.exitCode = 1;
`;

export async function preparePiTools(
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
  const toolsAvailable = async (): Promise<boolean> => {
    const [fd, ripgrep] = await Promise.all([
      resolveCommandOnPath("fd", environment, context.cwd).then(
        async (executable) =>
          executable ?? (await resolveCommandOnPath("fdfind", environment, context.cwd)),
      ),
      resolveCommandOnPath("rg", environment, context.cwd),
    ]);
    return fd !== undefined && ripgrep !== undefined;
  };
  if (await toolsAvailable()) return { summary: "fd and rg already available" };

  const node = await resolveCommandOnPath("node", environment, context.cwd);
  const toolsManager = join(
    dirname(dirname(context.executable)),
    PI_PACKAGE_NAME,
    "dist",
    "utils",
    "tools-manager.js",
  );
  if (!node || !(await Bun.file(toolsManager).exists())) {
    return { summary: "fd/rg setup deferred to Pi" };
  }

  return withFileLock(join(context.paths.locks, "pi-tools.lock"), async () => {
    // Another Axon launch may have completed the shared download while we waited.
    if (await toolsAvailable()) return { summary: "fd and rg already available" };
    console.error(`${PRODUCT_IDENTITY.command}: preparing fd and rg for file search...`);
    const result = await runAxonSafehouseCommand(
      context,
      {
        executable: node,
        arguments: ["--input-type=module", "--eval", PREPARE_TOOLS_SCRIPT, toolsManager],
        cwd: context.cwd,
        environment,
      },
      {
        purpose: "provision",
        writePaths: [binDirectory],
        timeoutMs: TOOL_SETUP_TIMEOUT_MS,
      },
    );
    if (result.exitCode !== 0 || result.signalCode !== null) {
      return {
        summary: "fd/rg setup deferred to Pi",
        warning: result.stderr.trim() || "fd/rg preparation failed; Pi will retry when needed",
      };
    }
    return { summary: "fd and rg ready" };
  });
}
