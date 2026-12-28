import { constants, rmSync } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";

import { privateDirectory } from "../sessions/files.ts";
import { canonicalPath, isWithin } from "./filesystem.ts";

const MAX_CONFIGURATION_BYTES = 64 * 1024;
const MAX_ACCOUNTS = 64;
const KEYCHAIN_TIMEOUT_MS = 3_000;
const BRIDGE_TIMEOUT_MS = 10_000;
const accountSchema = z.looseObject({ oauth_token: z.string().optional() });
const hostSchema = z.looseObject({
  user: z.string().max(256).optional(),
  oauth_token: z.string().optional(),
  users: z.record(z.string().max(256), accountSchema.nullable()).optional(),
});
const hostsSchema = z.record(
  z
    .string()
    .min(1)
    .max(253)
    .regex(/^[a-zA-Z0-9.-]+(?::[0-9]+)?$/),
  hostSchema,
);

interface GitHubBridgeRequest {
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly deniedPaths: readonly string[];
  // The built-in Keychain denial stays intact; explicit user/backend denials also stop bridging.
  readonly explicitDeniedPaths: readonly string[];
}

export interface GitHubCredentialBridge {
  readonly directory: string;
  prepare(request: GitHubBridgeRequest): Promise<NodeJS.ProcessEnv>;
  clear(): void;
}

type ReadGitHubCredential = (
  hostname: string,
  account: string,
  signal: AbortSignal,
) => Promise<string | undefined>;

/** Match go-keyring's macOS encoding without accepting control characters as a token. */
function decodeCredential(value: string): string | undefined {
  let token = value.trim();
  if (token.startsWith("go-keyring-base64:")) {
    const encoded = token.slice("go-keyring-base64:".length);
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))
      return undefined;
    token = Buffer.from(encoded, "base64").toString("utf8");
  } else if (token.startsWith("go-keyring-encoded:")) {
    const encoded = token.slice("go-keyring-encoded:".length);
    if (!/^(?:[a-fA-F0-9]{2})+$/.test(encoded)) return undefined;
    token = Buffer.from(encoded, "hex").toString("utf8");
  }
  return token.length <= 16 * 1024 && /^[\x21-\x7e]+$/.test(token) ? token : undefined;
}

async function readGitHubCredential(
  home: string,
  hostname: string,
  account: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  // Only Apple's fixed, SIP-protected executable runs in the parent. Never invoke a
  // PATH-selected gh, shell, credential command, or an agent-supplied service name.
  const child = Bun.spawn(
    ["/usr/bin/security", "find-generic-password", "-s", `gh:${hostname}`, "-a", account, "-w"],
    {
      cwd: "/",
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: KEYCHAIN_TIMEOUT_MS,
      killSignal: "SIGKILL",
      signal,
    },
  );
  const [credential, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  return exitCode === 0 ? decodeCredential(credential) : undefined;
}

function overlaps(path: string, deniedPaths: readonly string[]): boolean {
  return deniedPaths.some((denied) => isWithin(denied, path) || isWithin(path, denied));
}

async function readConfiguration(
  path: string,
  deniedPaths: readonly string[],
): Promise<string | undefined> {
  const canonical = await canonicalPath(path);
  if (overlaps(path, deniedPaths) || overlaps(canonical, deniedPaths))
    throw new Error("GitHub configuration is denied");
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_CONFIGURATION_BYTES)
      throw new Error("Invalid GitHub configuration");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Snapshot gh's own configuration and only its saved GitHub credentials. gh reads
 * host/account-scoped oauth_token fields normally, so Enterprise hosts and account
 * switching need no global GH_TOKEN override. Originals and the Keychain are never
 * modified; the private snapshot is removed with the Safehouse invocation.
 */
export function createGitHubCredentialBridge(
  runDirectory: string,
  home: string,
  readCredential: ReadGitHubCredential = (hostname, account, signal) =>
    readGitHubCredential(home, hostname, account, signal),
): GitHubCredentialBridge {
  const directory = join(runDirectory, "github");
  const snapshots = new Map<string, Promise<NodeJS.ProcessEnv>>();
  let generation = new AbortController();

  const prepare = async (
    request: GitHubBridgeRequest,
    signal: AbortSignal,
  ): Promise<NodeJS.ProcessEnv> => {
    const { environment, cwd } = request;
    const [deniedPaths, explicitDeniedPaths, storageDirectory, sourceDirectory] = await Promise.all(
      [
        Promise.all(request.deniedPaths.map((path) => canonicalPath(path))),
        Promise.all(request.explicitDeniedPaths.map((path) => canonicalPath(path))),
        canonicalPath(directory),
        canonicalPath(
          resolve(
            cwd,
            environment["GH_CONFIG_DIR"] ||
              join(environment["XDG_CONFIG_HOME"] || join(home, ".config"), "gh"),
          ),
        ),
      ],
    );
    const keychain = await canonicalPath(join(home, "Library", "Keychains"));
    if (
      overlaps(keychain, explicitDeniedPaths) ||
      overlaps(storageDirectory, deniedPaths) ||
      overlaps(sourceDirectory, deniedPaths)
    )
      return {};
    const hostsText = await readConfiguration(join(sourceDirectory, "hosts.yml"), deniedPaths);
    if (!hostsText) return {};
    const hosts = hostsSchema.parse(Bun.YAML.parse(hostsText));
    const settings = await readConfiguration(join(sourceDirectory, "config.yml"), deniedPaths);
    const accounts = Object.values(hosts).reduce(
      (count, host) => count + Object.keys(host.users ?? {}).length + 1,
      0,
    );
    if (accounts > MAX_ACCOUNTS) throw new Error("Too many GitHub accounts");
    let bridged = false;
    for (const [hostname, host] of Object.entries(hosts)) {
      signal.throwIfAborted();
      // Explicit tokens keep gh's normal precedence; don't read those hosts' Keychain entries.
      const publicHost = hostname === "github.com" || hostname.endsWith(".ghe.com");
      if (
        publicHost
          ? environment["GH_TOKEN"] || environment["GITHUB_TOKEN"]
          : environment["GH_ENTERPRISE_TOKEN"] || environment["GITHUB_ENTERPRISE_TOKEN"]
      )
        continue;
      const users = host.users ?? {};
      const usernames = new Set([...Object.keys(users), ...(host.user ? [host.user] : [])]);
      for (const username of usernames) {
        const account = users[username] ?? {};
        if (account.oauth_token) continue;
        const token = await readCredential(hostname, username, signal);
        signal.throwIfAborted();
        if (!token) continue;
        users[username] = { ...account, oauth_token: token };
        bridged = true;
      }
      if (Object.keys(users).length) host.users = users;
      if (!host.oauth_token) {
        // gh keeps a legacy active slot under an empty account as well as named accounts.
        const token =
          (host.user ? users[host.user]?.oauth_token : undefined) ??
          (await readCredential(hostname, "", signal));
        signal.throwIfAborted();
        if (token) {
          host.oauth_token = token;
          bridged = true;
        }
      }
    }
    if (!bridged) return {};
    signal.throwIfAborted();
    await privateDirectory(directory);
    const snapshot = await mkdtemp(join(directory, "config-"));
    try {
      signal.throwIfAborted();
      // JSON is valid YAML. Exclusive private files avoid symlink overwrites and
      // keep credentials out of argv, environment previews, logs and source config.
      await writeFile(join(snapshot, "hosts.yml"), `${JSON.stringify(hosts)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
      if (settings !== undefined)
        await writeFile(join(snapshot, "config.yml"), settings, { mode: 0o600, flag: "wx" });
      signal.throwIfAborted();
      return { GH_CONFIG_DIR: snapshot };
    } catch {
      await rm(snapshot, { recursive: true, force: true });
      throw new Error("GitHub credential snapshot could not be prepared");
    }
  };

  return {
    directory,
    prepare(request) {
      const key = JSON.stringify([
        request.cwd,
        request.environment["GH_CONFIG_DIR"],
        request.environment["XDG_CONFIG_HOME"],
        // Cache presence, never credential values. Explicit tokens are not copied into snapshots.
        Boolean(request.environment["GH_TOKEN"] || request.environment["GITHUB_TOKEN"]),
        Boolean(
          request.environment["GH_ENTERPRISE_TOKEN"] ||
            request.environment["GITHUB_ENTERPRISE_TOKEN"],
        ),
        request.deniedPaths,
        request.explicitDeniedPaths,
      ]);
      let pending = snapshots.get(key);
      if (!pending) {
        const currentGeneration = generation.signal;
        const signal = AbortSignal.any([currentGeneration, AbortSignal.timeout(BRIDGE_TIMEOUT_MS)]);
        pending = prepare(request, signal).catch(() => {
          // Do not include parser errors, paths, stdout or tokens in diagnostics.
          if (!currentGeneration.aborted)
            console.error(
              "axon: GitHub credential bridge unavailable; check gh auth status in your normal terminal, then restart Axon.",
            );
          return {};
        });
        snapshots.set(key, pending);
      }
      return pending;
    },
    clear() {
      generation.abort();
      generation = new AbortController();
      snapshots.clear();
      // Remove the owned root, not individual paths beneath a possibly replaced symlink.
      // Existing workers are stopped before permission revocations reach this cleanup.
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
