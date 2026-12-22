import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import * as prompts from "@clack/prompts";

import type { AxonPaths } from "../product/paths.ts";
import {
  canonicalPath,
  isBlockedProjectDirectory,
  isWithin,
  withApprovedFilesystemProject,
} from "./filesystem.ts";

type StartupDirectoryUI = Pick<typeof prompts, "select" | "text" | "note" | "outro">;
type DirectoryAction = "continue" | "change" | "exit";

/** Only interactive launches call this; automation must never infer approval of a broad root. */
export async function withSafehouseStartupDirectory<Result>(
  paths: AxonPaths,
  cwd: string,
  launch: (directory: string) => Promise<Result>,
  ui: StartupDirectoryUI = prompts,
): Promise<Result | undefined> {
  let directory = await canonicalPath(cwd);
  const output = process.stderr;
  while (await isBlockedProjectDirectory(paths, directory)) {
    const runtimeDirectory = isWithin(await canonicalPath(paths.home), directory);
    ui.note(
      runtimeDirectory
        ? `Current directory: ${directory}\nAxon runtime directories cannot be used as a project. Choose a different directory.`
        : [
            `Current directory: ${directory}`,
            "This is a home or filesystem root, not a project directory.",
            "Continuing gives the agent broad access under this directory, subject to Safehouse rules and OS permissions.",
            "Protected paths, read-only rules and administrator restrictions still apply. This approval is for this launch only.",
          ].join("\n"),
      "Axon Safehouse · launch directory",
      { output },
    );
    const action = await ui.select<DirectoryAction>({
      message: "Run Axon in this directory?",
      initialValue: "change",
      options: [
        {
          value: "continue",
          label: "Yes, continue in the current directory",
          hint: runtimeDirectory ? "not allowed in Axon runtime directories" : "this launch only",
        },
        { value: "change", label: "Enter a different path and run Axon there" },
        { value: "exit", label: "No, close Axon" },
      ],
      output,
    });
    if (prompts.isCancel(action) || action === "exit") {
      ui.outro("Axon closed. No session started.", { output });
      return;
    }
    if (action === "continue") {
      if (runtimeDirectory) continue;
      // The approval is exact-path and follows session restarts and brokered operations,
      // but disappears when this invocation ends. It does not disable Safehouse.
      return withApprovedFilesystemProject(paths, directory, () => launch(directory));
    }
    while (true) {
      const enteredPath = await ui.text({
        message: "Enter an existing directory (absolute, relative, or ~/path)",
        validate: (value) => (value?.trim() ? undefined : "Enter a directory path"),
        output,
      });
      if (prompts.isCancel(enteredPath)) {
        ui.outro("Axon closed. No session started.", { output });
        return;
      }
      try {
        const selected = await canonicalPath(enteredPath.trim(), cwd);
        if (!(await lstat(selected)).isDirectory()) {
          ui.note("That path is not a directory. Enter a different path.", "Invalid path", {
            output,
          });
          continue;
        }
        await access(selected, constants.R_OK | constants.X_OK);
        directory = selected;
        break;
      } catch {
        ui.note(
          "That directory does not exist or cannot be accessed. Enter a different path.",
          "Invalid path",
          { output },
        );
      }
    }
    // Selecting another broad root returns to the same explicit three-way choice.
  }
  return launch(directory);
}
