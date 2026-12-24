import { lstat, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { sha256 } from "../hash.ts";

/** Safehouse permission scope: nested repositories and worktrees stay separate within a checkout. */
export async function resolveProjectDirectory(cwd: string): Promise<string> {
  const directory = await realpath(cwd);
  let candidate = directory;
  while (true) {
    try {
      const marker = await lstat(join(candidate, ".git"));
      if (marker.isDirectory() || marker.isFile()) return candidate;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const parent = dirname(candidate);
    if (parent === candidate) return directory;
    candidate = parent;
  }
}

export function projectConfigurationKey(project: string): string {
  return sha256(project);
}
