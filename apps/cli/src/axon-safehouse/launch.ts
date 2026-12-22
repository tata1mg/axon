import { X509Certificate } from "node:crypto";
import { rmSync } from "node:fs";
// writeFile stays: sandbox profiles and CA bundles need exclusive create ("wx") and mode 0o400.
import { lstat, mkdtemp, realpath, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse } from "node:path";
import { rootCertificates } from "node:tls";

import { readCertificates } from "../launcher/certificates.ts";
import type { LaunchSpec } from "../launcher/contracts.ts";
import type { AxonPaths } from "../product/paths.ts";
import { privateDirectory } from "../sessions/files.ts";
import { CHROMIUM_RUNTIME_RULES } from "./chromium.ts";
import { axonSafehouseEnvironment, createAxonSafehouseHelperEnvironment } from "./environment.ts";
import {
  canonicalPath,
  type FilesystemPreferences,
  filesystemControlDirectories,
  GIT_USER_PATHS,
  isBlockedProjectDirectory,
  isWithin,
  MCP_USER_PATHS,
  PI_STATE_FILES,
  projectPathAccess,
  protectedFilesystemPaths,
  readFilesystemPreferences,
  validateFilesystemPreferences,
  validateFilesystemProject,
} from "./filesystem.ts";
import { createGitHubCredentialBridge, type GitHubCredentialBridge } from "./github.ts";
import { type NetworkProxy, startNetworkProxy } from "./package-proxy.ts";
import { type AxonSafehouseAuthorization, axonSafehouseFailure } from "./policy.ts";
import { restrictFilesystemGrants, restrictSafehouseBaseline } from "./profile.ts";
import { ensureSafehouseRuntime, generateSafehousePolicy } from "./runtime.ts";
import { recordSafehouseEvent } from "./telemetry.ts";

const SYSTEM_READ_PATHS = [
  "/usr",
  "/bin",
  "/sbin",
  "/opt",
  "/System/Library",
  "/System/Volumes/Preboot",
  "/System/Cryptexes",
  "/Library/Apple",
  "/Library/Frameworks",
  "/Library/Developer",
  "/Library/Fonts",
  "/nix/store",
  "/private/var/db/timezone",
  "/private/var/db/dyld",
  "/private/var/select",
  "/private/etc/ssl",
  "/private/etc/ssh",
  "/private/etc/hosts",
  "/private/etc/resolv.conf",
  "/private/etc/services",
  "/private/etc/protocols",
  "/private/etc/localtime",
  "/private/etc/shells",
  "/dev",
];
const SYSTEM_WRITE_PATHS = ["/tmp", "/var"];
const USER_WRITE_PATHS = [".agents", ".claude", ".local/bin", ".paseo"];
const DEVICE_WRITE_PATHS = [
  "/dev/fd",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/null",
  "/dev/tty",
  "/dev/ptmx",
];

function quoted(value: string): string {
  // SBPL string literals share JSON's quote/backslash escaping for valid paths.
  return JSON.stringify(value);
}

function pathRule(operation: string, path: string): string {
  return `(${operation} (subpath ${quoted(path)}))`;
}

function ancestorRules(
  path: string,
  operation: "file-read-metadata" | "file-read*" = "file-read-metadata",
): string[] {
  const rules: string[] = [];
  let ancestor = dirname(path);
  while (true) {
    rules.push(`(allow ${operation} (literal ${quoted(ancestor)}))`);
    const parent = dirname(ancestor);
    if (parent === ancestor) return rules;
    ancestor = parent;
  }
}

/** Canonical backend grants; the backend validates too, but never trust a grant of "/" or home. */
async function policyGrantPaths(entries: readonly string[], home: string): Promise<string[]> {
  const grants = await Promise.all(entries.map((entry) => canonicalPath(entry)));
  if (grants.some((path) => path === parse(path).root || isWithin(path, home)))
    throw axonSafehouseFailure("Backend policy grants the filesystem root or home directory");
  return [...new Set(grants)];
}

async function readGrant(path: string): Promise<string[]> {
  const canonical = await canonicalPath(path);
  return [...ancestorRules(canonical), pathRule("allow file-read*", canonical)];
}

async function gitMetadata(project: string): Promise<string[]> {
  const marker = join(project, ".git");
  try {
    const info = await stat(marker);
    if (info.isDirectory()) return [await realpath(marker)];
    if (!info.isFile() || info.size > 8192)
      throw axonSafehouseFailure("Invalid Git worktree metadata");
    const match = /^gitdir: (.+)\s*$/.exec(await Bun.file(marker).text());
    if (!match?.[1]) throw axonSafehouseFailure("Invalid Git worktree metadata");
    const directory = await canonicalPath(match[1].trim(), project);
    const commonFile = join(directory, "commondir");
    const commonInfo = await lstat(commonFile).catch((error: unknown) => {
      // Submodules have a gitdir, but unlike linked worktrees need no commondir.
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!commonInfo) return [directory];
    if (!commonInfo.isFile() || commonInfo.isSymbolicLink() || commonInfo.size > 8192) {
      throw axonSafehouseFailure("Invalid shared Git metadata");
    }
    const common = await canonicalPath((await Bun.file(commonFile).text()).trim(), directory);
    return [directory, common];
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

export interface AxonSafehouseResources {
  readonly baseline: string;
  readonly runDirectory: string;
  /** Launcher-owned compiled profiles, outside the agent-writable Axon home. */
  readonly profileDirectory: string;
  readonly temporary: string;
  readonly networkProxies: Map<string, Promise<NetworkProxy>>;
  readonly certificateEnvironment: NodeJS.ProcessEnv;
  readonly github?: GitHubCredentialBridge;
  dispose(): void;
}

export interface AxonSafehouseLaunchSpec extends LaunchSpec {
  /** Reapply the same sandbox filtering to each command's current environment. */
  createEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
}

interface AxonSafehouseLaunchOptions {
  readonly purpose?: "session" | "probe" | "provision" | "administration" | "operation";
  readonly project?: string;
  readonly writePaths?: readonly string[];
  readonly runtimeReadPaths?: readonly string[];
  readonly catalogOnly?: boolean;
  readonly resources?: AxonSafehouseResources;
}

// Every CA variable a sandboxed client may read. Git ignores the OpenSSL/curl
// variables and honours only GIT_SSL_CAINFO (which also overrides http.sslCAInfo),
// so without it a user's ~/.gitconfig CA path outside the sandbox breaks git clones.
const SANDBOX_CA_VARIABLES = [
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "GIT_SSL_CAINFO",
] as const;

/**
 * Copy the configured company CAs into the sandbox and point every client at the copy.
 * Public roots are included because several of these variables replace, rather than
 * extend, the client's default trust store.
 */
export async function createSandboxCertificateEnvironment(
  environment: NodeJS.ProcessEnv,
  temporary: string,
): Promise<NodeJS.ProcessEnv> {
  const configuredCertificates = environment["NODE_EXTRA_CA_CERTS"];
  if (!configuredCertificates) return {};
  const certificates = await readCertificates(configuredCertificates);
  const publicRoots = rootCertificates.map((cert) => new X509Certificate(cert).toString().trim());
  const certificatePath = join(temporary, "ca-certificates.pem");
  const pem = `${[...new Set([...publicRoots, ...certificates])].join("\n")}\n`;
  await writeFile(certificatePath, pem, { mode: 0o400, flag: "wx" });
  return Object.fromEntries(SANDBOX_CA_VARIABLES.map((name) => [name, certificatePath]));
}

/** Verify/download once and share the immutable baseline across an Axon invocation. */
export async function createAxonSafehouseResources(
  paths: AxonPaths,
  environment: NodeJS.ProcessEnv,
): Promise<AxonSafehouseResources> {
  const runtime = await ensureSafehouseRuntime(paths);
  const runs = join(paths.home, "axon-safehouse", "runs");
  await privateDirectory(runs);
  const runDirectory = await mkdtemp(join(runs, "session-"));
  const profileDirectory = join(
    filesystemControlDirectories(paths).profiles,
    basename(runDirectory),
  );
  const networkProxies = new Map<string, Promise<NetworkProxy>>();
  const github = createGitHubCredentialBridge(runDirectory, await canonicalPath(homedir()));
  try {
    const temporary = join(runDirectory, "tmp");
    await privateDirectory(temporary);
    await privateDirectory(profileDirectory);
    const baseline = restrictSafehouseBaseline(
      await generateSafehousePolicy(runtime, await canonicalPath(homedir()), runDirectory),
    );
    const certificateEnvironment = await createSandboxCertificateEnvironment(
      environment,
      temporary,
    );
    let disposed = false;
    return {
      baseline,
      runDirectory,
      profileDirectory,
      temporary,
      networkProxies,
      certificateEnvironment,
      github,
      dispose() {
        if (disposed) return;
        disposed = true;
        github.clear();
        for (const pending of networkProxies.values())
          void pending.then(
            (proxy) => proxy.dispose(),
            () => {},
          );
        networkProxies.clear();
        rmSync(runDirectory, { force: true, recursive: true });
        rmSync(profileDirectory, { force: true, recursive: true });
      },
    };
  } catch (error) {
    github.clear();
    rmSync(runDirectory, { force: true, recursive: true });
    rmSync(profileDirectory, { force: true, recursive: true });
    throw error;
  }
}

/** Safehouse supplies runtime/process rules; Axon replaces its permissive file/network defaults. */
export async function createAxonSafehouseLaunchSpec(
  specification: LaunchSpec,
  paths: AxonPaths,
  authorization: AxonSafehouseAuthorization,
  options: AxonSafehouseLaunchOptions = {},
): Promise<AxonSafehouseLaunchSpec> {
  const { policy } = authorization;
  const purpose = options.purpose ?? "session";
  // Brokered agent tools (read/write/edit/grep/find/ls and shell commands). They keep full
  // access inside the project; everything outside it needs a saved rule or an approval.
  const agentOperation = purpose === "operation";
  const catalogOnly = options.catalogOnly === true && purpose === "session";
  const catalogDirectory = catalogOnly ? options.resources?.temporary : undefined;
  if (catalogOnly && !catalogDirectory)
    throw axonSafehouseFailure("RPC catalog requires Axon Safehouse");
  // Global package and MCP commands need no project. Run them from home or another
  // non-project directory in a private empty directory, without granting the home tree.
  const globalAdministration =
    (purpose === "administration" ||
      (purpose === "session" && specification.arguments[0] === "mcp")) &&
    (await isBlockedProjectDirectory(paths, options.project ?? specification.cwd));
  const isolatedDirectory =
    catalogDirectory ?? (globalAdministration ? options.resources?.temporary : undefined);
  if (globalAdministration && !isolatedDirectory)
    throw axonSafehouseFailure("Global administration requires Axon Safehouse resources");
  const projectAccess =
    !catalogOnly &&
    !globalAdministration &&
    (purpose === "operation" || purpose === "administration" || purpose === "session");
  const provisioning = purpose === "provision" || purpose === "administration";
  const project = isolatedDirectory
    ? await canonicalPath(isolatedDirectory)
    : purpose === "session" || purpose === "operation" || purpose === "administration"
      ? await validateFilesystemProject(paths, options.project ?? specification.cwd)
      : await canonicalPath(specification.cwd);
  // Pi keys project-local .pi and its session directory by the launch directory,
  // which may be a subdirectory of the granted Git checkout.
  const launchDirectory = isolatedDirectory
    ? project
    : await canonicalPath(options.project ?? specification.cwd);
  const home = await canonicalPath(homedir());
  // Provisioning never inherits user project grants or grants access to project contents.
  const preferences: FilesystemPreferences = projectAccess
    ? await validateFilesystemPreferences(
        paths,
        project,
        await readFilesystemPreferences(paths, project),
        policy,
      )
    : {
        schemaVersion: 1,
        projectMode: "read-only",
        readPaths: [],
        writePaths: [],
        deletePaths: [],
        denyPaths: [],
        blockedHosts: [],
      };
  // Network preferences apply to every purpose, independently of project filesystem grants.
  const { blockedHosts } = await readFilesystemPreferences(
    paths,
    options.project ?? specification.cwd,
  );
  if (
    (!policy.allowAdditionalReadPaths && preferences.readPaths.length > 0) ||
    (!policy.allowAdditionalWritePaths &&
      (preferences.writePaths.length > 0 || preferences.deletePaths.length > 0))
  ) {
    throw axonSafehouseFailure("Backend policy does not permit your additional filesystem grants");
  }
  const relayOrigin = specification.environment["PI_AXON_AUTH_RELAY_URL"];
  if (purpose === "session" && !relayOrigin)
    throw axonSafehouseFailure("The parent-owned Axon relay is required");
  const relay = purpose === "session" && relayOrigin ? new URL(relayOrigin) : undefined;
  if (
    relay &&
    (relay.protocol !== "http:" ||
      relay.hostname !== "127.0.0.1" ||
      !/^\d+$/.test(relay.port) ||
      relay.origin !== relayOrigin)
  ) {
    throw axonSafehouseFailure("Invalid parent-owned relay address");
  }
  const requestedWritePaths = await Promise.all(
    (options.writePaths ?? []).map((path) => canonicalPath(path)),
  );
  // Without a project there is no local .pi to provision; keep only the managed targets.
  const blockedLocalRoot = globalAdministration
    ? await canonicalPath(join(specification.cwd, ".pi"))
    : undefined;
  const writePaths = requestedWritePaths.filter(
    (path) => !blockedLocalRoot || !isWithin(blockedLocalRoot, path),
  );
  const axonHome = await canonicalPath(paths.home);
  const piRoot = await canonicalPath(paths.pi);
  const runtimeRoot = await canonicalPath(paths.piRuntime);
  const provisionTargets = new Set([
    // Pi's fd downloader shares helpers across projects within the release channel.
    await canonicalPath(join(dirname(paths.piRuntime), "pi", "bin")),
    join(piRoot, "npm"),
    join(piRoot, "git"),
    join(piRoot, "settings.json"),
    join(piRoot, "settings.json.lock"),
  ]);
  if (purpose === "administration" && !globalAdministration) {
    for (const entry of ["npm", "git", "settings.json", "settings.json.lock"])
      provisionTargets.add(await canonicalPath(join(launchDirectory, ".pi", entry)));
  }
  for (const path of writePaths) {
    if (
      !provisioning ||
      (!provisionTargets.has(path) &&
        !(dirname(path) === runtimeRoot && /^\.staging-[a-zA-Z0-9-]+$/.test(basename(path))))
    ) {
      throw axonSafehouseFailure("Invalid Axon provisioning write target");
    }
    for (const protectedPath of policy.protectedPaths) {
      const protectedTarget = await canonicalPath(
        protectedPath.startsWith("~/") ? join(home, protectedPath.slice(2)) : protectedPath,
      );
      if (isWithin(protectedTarget, path) || isWithin(path, protectedTarget))
        throw axonSafehouseFailure("Backend policy protects an Axon provisioning target");
    }
  }
  const protectedPaths = await protectedFilesystemPaths(paths, policy);
  const stateFiles = await Promise.all(
    PI_STATE_FILES.map((filename) => canonicalPath(join(piRoot, filename))),
  );
  if (
    purpose === "session" &&
    stateFiles.some((path) => protectedPaths.some((protectedPath) => isWithin(protectedPath, path)))
  )
    throw axonSafehouseFailure(
      "Backend policy blocks essential Pi state; ask your administrator to allow Pi auth, settings, trust and model state",
    );
  const resources =
    options.resources ?? (await createAxonSafehouseResources(paths, specification.environment));
  const { baseline, runDirectory, temporary } = resources;
  try {
    let proxy: NetworkProxy | undefined;
    if (blockedHosts.length > 0) {
      const key = JSON.stringify(blockedHosts);
      let pending = resources.networkProxies.get(key);
      if (!pending) {
        pending = startNetworkProxy(blockedHosts).catch((error: unknown) => {
          if (resources.networkProxies.get(key) === pending) resources.networkProxies.delete(key);
          throw error;
        });
        resources.networkProxies.set(key, pending);
      }
      proxy = await pending;
    }
    const github = resources.github ?? createGitHubCredentialBridge(runDirectory, home);
    const githubAccess = !catalogOnly && (purpose === "session" || purpose === "operation");
    const githubEnvironment = githubAccess
      ? await github.prepare({
          environment: specification.environment,
          cwd: specification.cwd,
          deniedPaths: [...protectedPaths, ...preferences.denyPaths],
          explicitDeniedPaths: await Promise.all(
            [...policy.protectedPaths, ...preferences.denyPaths].map((path) => canonicalPath(path)),
          ),
        })
      : {};
    const rules = [
      ";; Axon security boundary: replace all Safehouse filesystem/network grants.",
      '(deny file-read* file-write* (subpath "/"))',
      // Default access: Pi itself, startup, setup and helpers can read, write and delete the
      // whole filesystem, inside and outside the project. Only the user's own restrictions
      // (blocked paths, read-only project paths, a read-only project), backend-protected
      // paths and Axon's permission store are carved out of this and every grant below.
      // Agent tools get no default outside the project: each outside path needs a saved
      // rule or an in-chat approval, which is then saved for the project.
      ...(agentOperation ? [] : ['(allow file-read* file-write* (subpath "/"))']),
      // dyld and system symlink resolution need directory-root reads, not just stat().
      // /tmp is a symlink too: resolving it is not access to the shared temporary directory.
      '(allow file-read* (literal "/") (literal "/etc") (literal "/var") (literal "/tmp"))',
      // No network policy gates: TCP/UDP, listeners and Unix sockets are available
      // in sessions, workers, probes and package setup alike.
      "(allow network*)",
      "(allow system-socket)",
      // Apple ships ps/top as setuid binaries, which Seatbelt cannot execute while
      // inheriting a sandbox. Only these SIP-protected diagnostics may run outside
      // it (with normal host argv/environment visibility); never shells or sudo.
      '(allow process-exec (literal "/bin/ps") (literal "/usr/bin/top") (with no-sandbox))',
      // Process lookup (for example pgrep) needs sysmond and host PID metadata.
      // As with ps, this exposes argv/environment, not just process names. Keep
      // upstream restrictions on host signals and debugger task ports intact.
      '(allow mach-lookup (global-name "com.apple.sysmond"))',
      "(allow process-info-pidinfo)",
      "(deny lsopen)",
    ];
    if (!catalogOnly && (purpose === "session" || purpose === "operation")) {
      // MCP servers start after this policy is compiled; their Chrome descendants
      // need these bounded IPC/GPU capabilities, never an unsandboxed exec grant.
      // Filesystem restrictions, protected paths and denied Launch Services stay intact.
      rules.push(...CHROMIUM_RUNTIME_RULES);
    }
    if (purpose === "session" && !catalogOnly) {
      // Safehouse's clipboard integration is opt-in. Give Pi's UI native copy/paste
      // access without granting the clipboard to brokered shell tools or installers.
      rules.push(
        '(allow mach-lookup (global-name "com.apple.pasteboard.1") (global-name "com.apple.lsd.mapdb") (global-name "com.apple.lsd.modifydb"))',
      );
    }
    if (!catalogOnly && purpose !== "probe") {
      for (const entry of GIT_USER_PATHS) {
        const path = await canonicalPath(join(home, entry));
        rules.push(...ancestorRules(path), pathRule("allow file-read* file-write*", path));
      }
      const agent = specification.environment["SSH_AUTH_SOCK"];
      if (agent && isAbsolute(agent)) {
        const socket = join(await canonicalPath(dirname(agent)), basename(agent));
        rules.push(
          ...ancestorRules(socket),
          `(allow file-read-metadata (literal ${quoted(socket)}))`,
        );
      }
    }
    // Pi's own MCP state. Agent tools that edit it outside the project are reviewed.
    if (!catalogOnly && purpose === "session") {
      for (const entry of MCP_USER_PATHS) {
        const path = await canonicalPath(join(home, entry));
        rules.push(...ancestorRules(path), pathRule("allow file-read* file-write*", path));
      }
    }
    for (const path of SYSTEM_READ_PATHS) rules.push(...(await readGrant(path)));
    for (const path of options.runtimeReadPaths ?? []) {
      const file = await canonicalPath(path, specification.cwd);
      // Extension directories keep their existing project grants; never grant an
      // arbitrary external directory merely because it appeared in the launch args.
      if (!(await lstat(file)).isFile()) continue;
      rules.push(...ancestorRules(file), `(allow file-read* (literal ${quoted(file)}))`);
    }
    for (const path of DEVICE_WRITE_PATHS) rules.push(pathRule("allow file-write*", path));
    rules.push('(allow file-write* (regex #"^/dev/(ttys|pty)[^/]*$"))');
    // Managed Axon storage is writable below; external runtime locations need reads too.
    for (const path of [paths.piRuntime, paths.runtime, paths.pi])
      rules.push(...(await readGrant(path)));
    // Git can resolve to a user-installed shim (for example ~/.git-ai/bin/git).
    // Grant the executable and its symlink, never its whole PATH directory.
    for (const binary of [
      "node",
      "bun",
      "python3",
      "uv",
      "uvx",
      "git",
      "gh",
      "fd",
      "fdfind",
      "rg",
    ]) {
      const executable = Bun.which(binary, {
        PATH: specification.environment["PATH"] ?? "/usr/bin:/bin",
      });
      if (executable) {
        const actual = await canonicalPath(executable);
        if (executable !== actual) {
          // Seatbelt checks the symlink before resolving its already-granted target.
          rules.push(
            ...ancestorRules(executable),
            `(allow file-read* (literal ${quoted(executable)}))`,
          );
        }
        // Version-managed runtimes need their adjacent libraries as well as bin/.
        const root = binary === "node" || binary === "python3" ? dirname(dirname(actual)) : actual;
        if (!isWithin(root, home) && root !== parse(root).root && !isWithin(project, root)) {
          rules.push(...(await readGrant(root)));
        }
      }
    }
    // Resolve macOS's /tmp and /var aliases to their canonical /private/... paths,
    // and include the user's configured temporary directory as well.
    // Every launch purpose can read/write the entire managed home, including
    // shared helpers, project Pi state, atomic-write siblings and runtime packages.
    // Agent tools use their private TMPDIR silently; shared /tmp and /var are reviewed.
    const writableDirectories = agentOperation
      ? [axonHome, temporary]
      : [axonHome, temporary, ...SYSTEM_WRITE_PATHS, tmpdir()];
    // pi-extensible-workflows keeps run journals and session leases in ~/.pi/workflows
    // and offers no override, so sessions get exactly that directory, not the rest of ~/.pi.
    const workflowStore =
      purpose === "session" && !catalogOnly
        ? await canonicalPath(join(home, ".pi", "workflows"))
        : undefined;
    if (workflowStore) {
      await privateDirectory(paths.piSessions);
      await privateDirectory(workflowStore);
      writableDirectories.push(workflowStore);
    }
    for (const path of new Set(
      await Promise.all(writableDirectories.map((path) => canonicalPath(path))),
    )) {
      rules.push(...ancestorRules(path), pathRule("allow file-read* file-write*", path));
    }
    // getcwd needs parent-directory entries, but never recursive access to their contents.
    rules.push(
      ...ancestorRules(project, "file-read*"),
      projectAccess
        ? pathRule(
            preferences.projectMode === "read-write"
              ? "allow file-read* file-write*"
              : "allow file-read*",
            project,
          )
        : `(allow file-read-metadata (literal ${quoted(project)}))`,
    );
    // Shared agent configuration and user tools stay writable for Pi even below a user's
    // read-only scope (see requiredWritePaths). Explicit denials still win. Agent tools
    // writing there are outside the project, so they are reviewed like any other path.
    const userWritePaths =
      projectAccess && !agentOperation ? USER_WRITE_PATHS.map((path) => join(home, path)) : [];
    // Backend grants add to the default; they never revoke other access.
    const policyReadPaths = projectAccess ? await policyGrantPaths(policy.readPaths, home) : [];
    const policyWritePaths = projectAccess ? await policyGrantPaths(policy.writePaths, home) : [];
    for (const [entries, operation] of [
      [[...policyReadPaths, ...preferences.readPaths], "allow file-read*"],
      [
        [
          ...userWritePaths,
          ...policyWritePaths,
          ...preferences.writePaths,
          ...preferences.deletePaths,
        ],
        "allow file-read* file-write*",
      ],
    ] as const) {
      for (const entry of entries) {
        const path = await canonicalPath(entry);
        rules.push(...ancestorRules(path), pathRule(operation, path));
      }
    }
    const repositories = projectAccess
      ? [
          ...new Set([
            project,
            ...policyReadPaths,
            ...policyWritePaths,
            ...preferences.readPaths,
            ...preferences.writePaths,
            ...preferences.deletePaths,
          ]),
        ]
      : [];
    const accessScope = agentOperation ? "agent" : "session";
    // A writable repository's Git metadata is part of it, even in an external linked-worktree
    // directory, unless that directory is blocked or explicitly read-only.
    const metadataWritable = (metadataPath: string): boolean => {
      if (!projectPathAccess(project, preferences, metadataPath, "session").write) return false;
      if (!agentOperation) return true;
      const access = projectPathAccess(project, preferences, metadataPath, "agent");
      return access.write || !access.read;
    };
    const metadataEntries = (
      await Promise.all(
        repositories.map(async (path) => {
          try {
            // Git follows the repository's effective access under the user's restrictions.
            // Backend write grants are repositories too, even without a user rule.
            const writable =
              projectPathAccess(project, preferences, path, accessScope).write ||
              (policyWritePaths.includes(path) &&
                !preferences.denyPaths.some((denied) => isWithin(denied, path)));
            return (await stat(path)).isDirectory()
              ? (await gitMetadata(path)).map((metadataPath) => ({
                  path: metadataPath,
                  writable: writable && metadataWritable(metadataPath),
                }))
              : [];
          } catch (error) {
            // A granted path removed since approval has no metadata to expose.
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
            throw error;
          }
        }),
      )
    ).flat();
    const metadata = [...new Set(metadataEntries.map((entry) => entry.path))];
    // Linked worktrees need their external metadata too. Git follows ordinary
    // filesystem access; a read-only repository must not gain metadata writes.
    const readOnlyMetadata = metadataEntries
      .filter((entry) => !entry.writable)
      .map((entry) => entry.path);
    for (const path of metadata) {
      rules.push(
        ...ancestorRules(path),
        pathRule(
          readOnlyMetadata.includes(path) ? "allow file-read*" : "allow file-read* file-write*",
          path,
        ),
      );
    }
    for (const path of protectedPaths) {
      rules.push(pathRule("deny file-read* file-write*", await canonicalPath(path)));
    }
    // Installed packages, project dependencies and Axon's runtimes are not write-protected:
    // the default grant covers them like any other path, subject to the user's restrictions.
    const provisioningRules = writePaths.flatMap((path) => [
      ...ancestorRules(path),
      pathRule("allow file-read* file-write*", path),
    ]);
    if (purpose === "administration" && !globalAdministration) {
      // Local installs may create .pi itself, not arbitrary siblings or project files.
      const localRoot = await canonicalPath(join(launchDirectory, ".pi"));
      provisioningRules.push(
        `(allow file-read-metadata file-write-create (literal ${quoted(localRoot)}))`,
      );
    }
    for (const path of preferences.denyPaths)
      rules.push(pathRule("deny file-read* file-write*", await canonicalPath(path)));
    // Installers, probes and catalog-only sessions never receive bridged GitHub credentials,
    // even though other Axon-managed storage is normally readable by every purpose.
    const deniedReadPaths = [
      ...protectedPaths,
      ...preferences.denyPaths,
      ...(!githubAccess ? [await canonicalPath(github.directory)] : []),
    ];
    // A user's read-only scope (even / or home) must not take writes away from Axon's
    // own state and scratch, the whitelisted user paths above, or devices. An explicit
    // rule on exactly one of those paths is still the user's choice and applies.
    const requiredWritePaths = [
      ...new Set(
        await Promise.all(
          [
            ...writableDirectories,
            ...(!catalogOnly && purpose !== "probe"
              ? GIT_USER_PATHS.map((path) => join(home, path))
              : []),
            ...(!catalogOnly && purpose === "session"
              ? MCP_USER_PATHS.map((path) => join(home, path))
              : []),
            ...userWritePaths,
            "/dev",
          ].map((path) => canonicalPath(path)),
        ),
      ),
    ];
    const writeScopeFilter = (path: string, narrower: readonly string[] = []): string => {
      const filter = `(subpath ${quoted(path)})`;
      const exceptions = [...requiredWritePaths, ...narrower].filter(
        (root) => root !== path && isWithin(path, root),
      );
      return exceptions.length
        ? `(require-all ${filter} ${exceptions.map((root) => `(require-not (subpath ${quoted(root)}))`).join(" ")})`
        : filter;
    };
    // A read-only project cannot be overridden by a narrower grant (switch the project
    // to read/write instead); required Axon paths below it stay writable.
    const readOnlyProjectFilters =
      projectAccess && preferences.projectMode === "read-only" ? [writeScopeFilter(project)] : [];
    // A read-only path never takes writes away from a narrower approved write scope or
    // the read/write project inside it. A more specific read-only path still wins.
    const explicitWriteRoots = [
      ...preferences.writePaths,
      ...preferences.deletePaths,
      ...(projectAccess && preferences.projectMode === "read-write" ? [project] : []),
    ];
    // Pi keeps full access outside the project, so only read-only paths inside the project
    // narrow it. Agent tools need every read-only path, to stay read-only inside a broader
    // approved read/write or read/write/delete path.
    const readOnlyGrantFilters = projectAccess
      ? preferences.readPaths
          .filter((path) => agentOperation || isWithin(project, path))
          .map((path) =>
            writeScopeFilter(
              path,
              explicitWriteRoots.filter((root) => root !== path),
            ),
          )
      : [];
    // Even with full filesystem access, the agent cannot move or replace the ancestors of
    // the launcher-owned permission store or profile directory. Children stay writable.
    const controlAncestors = new Set<string>();
    for (const control of Object.values(filesystemControlDirectories(paths))) {
      let path = await canonicalPath(control);
      while (dirname(path) !== path) {
        path = dirname(path);
        controlAncestors.add(`(literal ${quoted(path)})`);
      }
    }
    const deniedWritePaths = [...deniedReadPaths, ...readOnlyMetadata];
    const restrictedRules = restrictFilesystemGrants(
      [...new Set(rules)],
      deniedReadPaths,
      deniedWritePaths,
      [],
      [...readOnlyProjectFilters, ...readOnlyGrantFilters, ...controlAncestors],
    );
    // Explicit provisioning targets must not inherit the user's read-only exclusions.
    // Backend/user denies, the permission store and read-only Git metadata still win.
    restrictedRules.push(
      ...restrictFilesystemGrants(
        provisioningRules,
        deniedReadPaths,
        deniedWritePaths,
        [],
        [...controlAncestors],
      ),
    );
    if (agentOperation) {
      // Deleting outside the project always needs a read/write/delete rule or an approval,
      // even where reading and writing are already allowed. Seatbelt reports unlink, rmdir
      // and the source of a rename as file-write-unlink. Axon's own storage and scratch,
      // Git configuration, devices, a read/write project and writable Git metadata are
      // exempt. A more specific read/write path inside a deletable path stays undeletable.
      const deletable = [
        ...requiredWritePaths.map((path) => `(subpath ${quoted(path)})`),
        ...(projectAccess && preferences.projectMode === "read-write"
          ? [`(subpath ${quoted(project)})`]
          : []),
        ...metadataEntries
          .filter((entry) => entry.writable)
          .map((entry) => `(subpath ${quoted(entry.path)})`),
        ...preferences.deletePaths.map((path) => {
          const narrower = [...preferences.writePaths, ...preferences.readPaths].filter(
            (root) => root !== path && isWithin(path, root),
          );
          return narrower.length
            ? `(require-all (subpath ${quoted(path)}) ${narrower.map((root) => `(require-not (subpath ${quoted(root)}))`).join(" ")})`
            : `(subpath ${quoted(path)})`;
        }),
      ];
      restrictedRules.push(
        `(deny file-write-unlink (require-not (require-any ${[...new Set(deletable)].join(" ")})))`,
      );
    }
    const profile = join(resources.profileDirectory, `profile-${crypto.randomUUID()}.sb`);
    await writeFile(profile, `${baseline}\n${restrictedRules.join("\n")}\n`, {
      mode: 0o400,
      flag: "wx",
    });
    // Compile the policy and exercise getcwd before Pi starts; never execute outside Axon Safehouse.
    const probe = Bun.spawn(["/usr/bin/sandbox-exec", "-f", profile, "/bin/pwd"], {
      cwd: project,
      env: { PATH: "/usr/bin:/bin" },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      timeout: 5_000,
    });
    const [probeDiagnostics, probeExit] = await Promise.all([
      new Response(probe.stderr).text(),
      probe.exited,
    ]);
    if (probeExit !== 0) {
      // Diagnostics stay in the error; telemetry gets only the fixed reason.
      recordSafehouseEvent("prepare", "failed", { reason: "probe_failed" });
      throw axonSafehouseFailure(
        "Generated Safehouse policy failed its working-directory startup check",
        new Error(
          `exit=${probeExit}; signal=${probe.signalCode ?? "none"}; ${probeDiagnostics.slice(0, 8192)}`,
        ),
      );
    }
    const createEnvironment = (source: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
      const environment = {
        ...axonSafehouseEnvironment(
          purpose === "session" ? source : createAxonSafehouseHelperEnvironment(source),
          home,
          temporary,
          proxy?.authenticatedUrl,
          purpose === "session" || purpose === "operation",
        ),
        ...resources.certificateEnvironment,
        ...githubEnvironment,
      };
      if (purpose === "session") {
        // Native MCP administration shares definitions, credentials, and refresh locks.
        // Other invocations retain channel-specific settings and packages.
        environment["PI_CODING_AGENT_DIR"] =
          specification.arguments[0] === "mcp" ? paths.piMcpDirectory : paths.pi;
      }
      if (purpose !== "session") {
        // Setup cannot inherit ambient provider credentials or the main session's relay capability.
        for (const name of Object.keys(environment)) {
          if (
            name.startsWith("LITELLM_") ||
            name.startsWith("OTEL_") ||
            (name.startsWith("PI_") &&
              name !== "PI_CODING_AGENT_DIR" &&
              name !== "PI_AXON_SAFEHOUSE")
          )
            delete environment[name];
        }
        environment["PI_SKIP_VERSION_CHECK"] = "1";
      }
      return environment;
    };
    let disposed = false;
    return Object.freeze({
      ...specification,
      cwd: catalogOnly || globalAdministration ? project : specification.cwd,
      executable: "/usr/bin/sandbox-exec",
      arguments: ["-f", profile, specification.executable, ...specification.arguments],
      environment: createEnvironment(specification.environment),
      createEnvironment,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        specification.dispose?.();
        if (!options.resources) resources.dispose();
      },
    });
  } catch (error) {
    if (!options.resources) resources.dispose();
    throw error;
  }
}
