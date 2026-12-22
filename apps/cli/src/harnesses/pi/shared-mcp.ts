import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readlink,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { withFileLock } from "../../launcher/file-lock.ts";
import type { AxonPaths } from "../../product/paths.ts";

type JsonObject = Record<string, unknown>;
const MAX_BYTES = 1024 * 1024;

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function directory(path: string, create: boolean): Promise<boolean> {
  if (create) await mkdir(path, { mode: 0o700 });
  const status = await lstat(path).catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (!status) return false;
  if (
    !status.isDirectory() ||
    status.isSymbolicLink() ||
    (process.getuid !== undefined && status.uid !== process.getuid())
  )
    throw new Error(`Unsafe shared MCP directory: ${path}`);
  return true;
}

async function ensureDirectory(path: string): Promise<void> {
  if (await directory(path, false)) return;
  try {
    await directory(path, true);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    await directory(path, false);
  }
}

/** Bounded, no-follow reads: never import secrets from an unrelated symlink or special file. */
async function readObject(path: string): Promise<JsonObject | undefined> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw new Error(`Cannot safely read MCP state: ${path}`);
  });
  if (!file) return undefined;
  try {
    const status = await file.stat();
    if (
      !status.isFile() ||
      status.size > MAX_BYTES ||
      (process.getuid !== undefined && status.uid !== process.getuid())
    )
      throw new Error(`Invalid MCP state file: ${path}`);
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const result = await file.read(buffer, bytes, buffer.length - bytes, bytes);
      if (result.bytesRead === 0) break;
      bytes += result.bytesRead;
    }
    if (bytes > MAX_BYTES) throw new Error(`MCP state exceeds 1 MiB: ${path}`);
    let value: unknown;
    try {
      value = JSON.parse(buffer.subarray(0, bytes).toString("utf8"));
    } catch {
      throw new Error(`Invalid MCP JSON; repair this file before retrying: ${path}`);
    }
    if (!object(value)) throw new Error(`MCP state must contain an object: ${path}`);
    return value;
  } finally {
    await file.close();
  }
}

function section(config: JsonObject, key: string): JsonObject {
  const value = config[key];
  if (value === undefined) return {};
  if (!object(value)) throw new Error(`MCP state must contain a ${key} object`);
  return value;
}

async function writeObject(path: string, value: JsonObject): Promise<void> {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(text) > MAX_BYTES)
    throw new Error(`Merged MCP state exceeds 1 MiB: ${path}`);
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(text, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Keep the stable MCP paths canonical so switching back to an older stable build still works.
 * Pi edits mcp.json/auth in place and resolves auth-file locks through symlinks. Hub writes the
 * canonical file directly, so its atomic renames cannot break the beta aliases.
 */
export async function prepareSharedMcp(
  paths: AxonPaths,
  options: { readonly createBetaAliases?: boolean } = {},
): Promise<void> {
  const channels = join(paths.home, "channels");
  const beta = join(channels, "beta");
  // A stable install without beta state needs no migration, links, or extra files on reads.
  if (paths.pi === paths.piMcpDirectory && !options.createBetaAliases) {
    for (const path of [paths.home, channels, beta]) {
      if (!(await directory(path, false))) return;
    }
  } else {
    await mkdir(paths.home, { recursive: true, mode: 0o700 });
    await directory(paths.home, false);
    await ensureDirectory(channels);
    await ensureDirectory(beta);
  }
  await ensureDirectory(paths.piMcpDirectory);
  await ensureDirectory(paths.locks);
  await withFileLock(join(paths.locks, "hub-mcp.lock"), async () => {
    const betaPi = join(beta, "pi");
    await ensureDirectory(betaPi);
    const entries = [
      {
        source: join(betaPi, "mcp.json"),
        target: join(paths.piMcpDirectory, "mcp.json"),
        key: "mcpServers",
      },
      {
        source: join(betaPi, "mcp-auth.json"),
        target: join(paths.piMcpDirectory, "mcp-auth.json"),
      },
      {
        source: join(beta, "hub-catalog-installs.json"),
        target: paths.hubCatalogInstalls,
        key: "mcp",
      },
    ];
    const plans: { source: string; target: string; value?: JsonObject; backup: boolean }[] = [];
    let betaServers: JsonObject = {};
    let sharedServers: JsonObject = {};
    // Validate everything before changing anything. Completed aliases are also the migration
    // marker: deleting a server later must never import it again from a stale beta backup.
    for (const entry of entries) {
      const status = await lstat(entry.source).catch((error: unknown) => {
        if (missing(error)) return undefined;
        throw error;
      });
      if (status?.isSymbolicLink()) {
        const target = resolve(dirname(entry.source), await readlink(entry.source));
        if (target !== entry.target) throw new Error(`Unexpected MCP state link: ${entry.source}`);
        if (entry.key === "mcpServers") {
          sharedServers = section((await readObject(entry.target)) ?? {}, "mcpServers");
          betaServers = sharedServers;
        }
        continue;
      }
      const previous = await readObject(entry.source);
      const current = await readObject(entry.target);
      let value: JsonObject | undefined;
      if (entry.key === "mcpServers") {
        betaServers = section(previous ?? {}, "mcpServers");
        sharedServers = section(current ?? {}, "mcpServers");
        const names = new Set(Object.keys(sharedServers).map((name) => name.replaceAll("-", "_")));
        const additions = Object.entries(betaServers).filter(([name]) => {
          const normalized = name.replaceAll("-", "_");
          if (names.has(normalized)) return false;
          names.add(normalized);
          return true;
        });
        sharedServers = { ...Object.fromEntries(additions), ...sharedServers };
        if (previous) value = { ...previous, ...current, mcpServers: sharedServers };
      } else if (entry.key === "mcp") {
        const recorded = section(current ?? {}, "mcp");
        const names = new Set(
          Object.values(recorded).flatMap((record) => (object(record) ? [record["name"]] : [])),
        );
        const additions = Object.entries(section(previous ?? {}, "mcp")).filter(([, record]) => {
          if (!object(record) || typeof record["name"] !== "string" || names.has(record["name"]))
            return false;
          const name = record["name"];
          if (
            !Object.hasOwn(betaServers, name) ||
            !isDeepStrictEqual(betaServers[name], sharedServers[name])
          )
            return false;
          names.add(name);
          return true;
        });
        if (previous)
          value = {
            ...previous,
            ...current,
            mcp: { ...Object.fromEntries(additions), ...recorded },
          };
      } else if (previous) {
        // OAuth states are keyed by server name and URL. Never replace shared credentials.
        value = { ...previous, ...current };
      }
      // Reject oversized merges before backing up or linking any of the files.
      if (value && Buffer.byteLength(`${JSON.stringify(value, null, 2)}\n`) > MAX_BYTES)
        throw new Error(`Merged MCP state exceeds 1 MiB: ${entry.target}`);
      plans.push({
        source: entry.source,
        target: entry.target,
        ...(value ? { value } : {}),
        backup: previous !== undefined,
      });
    }
    for (const plan of plans) {
      if (plan.backup) {
        const backup = `${plan.source}.pre-shared-${crypto.randomUUID()}.bak`;
        await copyFile(plan.source, backup, constants.COPYFILE_EXCL);
        await chmod(backup, 0o600);
      }
    }
    for (const plan of plans) {
      if (plan.value) await writeObject(plan.target, plan.value);
    }
    // Link the config last. An interrupted migration can still use the original beta
    // definitions to distinguish imported servers from conflicting catalog records.
    for (const plan of [...plans].reverse()) {
      const temporary = `${plan.source}.${crypto.randomUUID()}.tmp`;
      try {
        await symlink(plan.target, temporary);
        await rename(temporary, plan.source);
      } finally {
        await rm(temporary, { force: true });
      }
    }
  });
}
