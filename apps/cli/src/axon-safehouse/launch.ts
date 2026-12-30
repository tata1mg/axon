import { rmSync } from "node:fs";
// writeFile stays: sandbox profiles need exclusive create ("wx") and mode 0o400.
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { readCertificates, writeCombinedCertificates } from "../launcher/certificates.ts";
import type { LaunchSpec } from "../launcher/contracts.ts";
import { isProcessAlive } from "../logging/retention.ts";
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
  readFilesystemPreferences,
  validateFilesystemProject,
} from "./filesystem.ts";
import { createGitHubCredentialBridge, type GitHubCredentialBridge } from "./github.ts";
import { type NetworkProxy, startNetworkProxy } from "./package-proxy.ts";
import { type AxonSafehouseAuthorization, axonSafehouseFailure } from "./policy.ts";
import { createSafehouseBaseline } from "./runtime.ts";
import { recordSafehouseEvent } from "./telemetry.ts";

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
 * Point every client at Axon's shared public roots + company CA bundle. Public roots are
 * included because several of these variables replace, rather than extend, the client's
 * default trust store.
 */
export async function createSandboxCertificateEnvironment(
  environment: NodeJS.ProcessEnv,
  home: string,
): Promise<NodeJS.ProcessEnv> {
  const configuredCertificates = environment["NODE_EXTRA_CA_CERTS"];
  if (!configuredCertificates) return {};
  const path = await writeCombinedCertificates(
    home,
    await readCertificates(configuredCertificates),
  );
  return Object.fromEntries(SANDBOX_CA_VARIABLES.map((name) => [name, path]));
}

/**
 * Crashed or killed launchers cannot dispose their run directory, which may hold a GitHub
 * token snapshot. Directory names carry the launcher's PID, so remove those of dead ones.
 */
export async function removeAbandonedRuns(directories: readonly string[]): Promise<void> {
  for (const directory of directories) {
    for (const name of await readdir(directory).catch(() => [])) {
      const pid = /^session-(\d+)-/.exec(name)?.[1];
      if (pid === undefined || isProcessAlive(Number(pid))) continue;
      // Best effort: a leftover directory must never prevent a launch.
      await rm(join(directory, name), { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** Share one immutable baseline and private run directory across an Axon invocation. */
export async function createAxonSafehouseResources(
  paths: AxonPaths,
  environment: NodeJS.ProcessEnv,
): Promise<AxonSafehouseResources> {
  const runs = join(paths.home, "axon-safehouse", "runs");
  await privateDirectory(runs);
  await removeAbandonedRuns([runs, filesystemControlDirectories(paths).profiles]);
  const runDirectory = await mkdtemp(join(runs, `session-${process.pid}-`));
  const profileDirectory = join(
    filesystemControlDirectories(paths).profiles,
    basename(runDirectory),
  );
  const networkProxies = new Map<string, Promise<NetworkProxy>>();
  const home = await canonicalPath(homedir());
  const github = createGitHubCredentialBridge(runDirectory, home);
  try {
    const temporary = join(runDirectory, "tmp");
    await privateDirectory(temporary);
    await privateDirectory(profileDirectory);
    const baseline = createSafehouseBaseline(home);
    const certificateEnvironment = await createSandboxCertificateEnvironment(
      environment,
      paths.home,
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

const FULL_ACCESS_RULE = '(allow file-read* file-write* (subpath "/"))';

function subpath(path: string): string {
  return `(subpath ${JSON.stringify(path)})`;
}

/**
 * Full read/write/delete access everywhere, narrowed only by the user's saved rules:
 * blocked paths lose all access, read-only paths (and a read-only project) lose writes.
 * Read/write and read/write/delete paths keep the default, so a narrower one stays
 * writable inside a broader read-only path. Mirrors projectPathAccess.
 */
async function filesystemRules(
  project: string,
  preferences: FilesystemPreferences | undefined,
  requiredWritePaths: readonly string[],
): Promise<string[]> {
  if (!preferences) return [FULL_ACCESS_RULE];
  const canonical = async (entries: readonly string[]) => [
    ...new Set(await Promise.all(entries.map((entry) => canonicalPath(entry)))),
  ];
  const blocked = await canonical(preferences.denyPaths);
  const readOnly = await canonical(preferences.readPaths);
  const writable = await canonical([...preferences.writePaths, ...preferences.deletePaths]);
  // Axon's own state, scratch, Git/MCP config and devices stay writable below read-only scopes.
  const required = await canonical(requiredWritePaths);
  const readOnlyScope = (root: string, exceptions: readonly string[]): string => {
    const narrower = [...new Set(exceptions)].filter(
      (path) => path !== root && isWithin(root, path),
    );
    return narrower.length
      ? `(require-all ${subpath(root)} ${narrower.map((path) => `(require-not ${subpath(path)})`).join(" ")})`
      : subpath(root);
  };
  const readOnlyScopes = [
    // A read-only project cannot be overridden by a narrower rule.
    ...(preferences.projectMode === "read-only" ? [readOnlyScope(project, required)] : []),
    ...readOnly.map((root) =>
      readOnlyScope(root, [
        ...required,
        ...writable,
        ...(preferences.projectMode === "read-write" ? [project] : []),
      ]),
    ),
  ];
  const blockedScopes = blocked.map(subpath);
  if (!blockedScopes.length && !readOnlyScopes.length) return [FULL_ACCESS_RULE];
  const allow = (operation: string, exclusions: readonly string[]): string =>
    exclusions.length
      ? `(allow ${operation} (require-all (subpath "/") ${exclusions.map((filter) => `(require-not ${filter})`).join(" ")}))`
      : `(allow ${operation} (subpath "/"))`;
  return [
    allow("file-read*", blockedScopes),
    allow("file-write*", [...blockedScopes, ...readOnlyScopes]),
    ...blockedScopes.map((scope) => `(deny file-read* file-write* ${scope})`),
  ];
}

/**
 * Safehouse supplies runtime/process rules; Axon replaces its file/network defaults.
 * Every launch purpose, including brokered agent tools, may read, write and delete the
 * whole filesystem, except where the user's saved rules block a path or make it read-only.
 * macOS itself (the sealed system volume, file ownership and privacy permissions) still
 * limits access.
 */
export async function createAxonSafehouseLaunchSpec(
  specification: LaunchSpec,
  paths: AxonPaths,
  // Proof that the backend approved this Safehouse launch; it no longer narrows file access.
  _authorization: AxonSafehouseAuthorization,
  options: AxonSafehouseLaunchOptions = {},
): Promise<AxonSafehouseLaunchSpec> {
  const purpose = options.purpose ?? "session";
  const catalogOnly = options.catalogOnly === true && purpose === "session";
  const catalogDirectory = catalogOnly ? options.resources?.temporary : undefined;
  if (catalogOnly && !catalogDirectory)
    throw axonSafehouseFailure("RPC catalog requires Axon Safehouse");
  // Global package and MCP commands need no project. Run them from home or another
  // non-project directory in a private empty directory.
  const globalAdministration =
    (purpose === "administration" ||
      (purpose === "session" && specification.arguments[0] === "mcp")) &&
    (await isBlockedProjectDirectory(paths, options.project ?? specification.cwd));
  const isolatedDirectory =
    catalogDirectory ?? (globalAdministration ? options.resources?.temporary : undefined);
  if (globalAdministration && !isolatedDirectory)
    throw axonSafehouseFailure("Global administration requires Axon Safehouse resources");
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
  // Saved filesystem rules narrow Pi and its agent tools; installers, probes, catalog-only
  // sessions and global administration ignore them.
  const userRules =
    !catalogOnly &&
    !globalAdministration &&
    (purpose === "session" || purpose === "operation" || purpose === "administration");
  const preferences = userRules ? await readFilesystemPreferences(paths, project) : undefined;
  // Network preferences apply to every purpose.
  const { blockedHosts } = await readFilesystemPreferences(
    paths,
    options.project ?? specification.cwd,
  );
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
  // Provisioning targets need no grant any more, but still catch callers that request
  // writes outside Axon's managed provisioning locations.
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
  }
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
          deniedPaths: [],
          explicitDeniedPaths: [],
        })
      : {};
    const workflowStore =
      purpose === "session" && !catalogOnly ? join(home, ".pi", "workflows") : undefined;
    const rules = [
      ";; Axon filesystem boundary: replace Safehouse's file grants with full access everywhere,",
      ";; narrowed only by the user's blocked and read-only rules.",
      '(deny file-read* file-write* (subpath "/"))',
      ...(await filesystemRules(project, preferences, [
        paths.home,
        temporary,
        "/dev",
        ...GIT_USER_PATHS.map((entry) => join(home, entry)),
        ...MCP_USER_PATHS.map((entry) => join(home, entry)),
        ...(workflowStore ? [workflowStore] : []),
      ])),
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
      rules.push(...CHROMIUM_RUNTIME_RULES);
    }
    if (purpose === "session" && !catalogOnly) {
      // Safehouse's clipboard integration is opt-in. Give Pi's UI native copy/paste
      // access without granting the clipboard to brokered shell tools or installers.
      rules.push(
        '(allow mach-lookup (global-name "com.apple.pasteboard.1") (global-name "com.apple.lsd.mapdb") (global-name "com.apple.lsd.modifydb"))',
      );
    }
    if (workflowStore) {
      // pi-extensible-workflows keeps run journals and session leases in ~/.pi/workflows.
      await privateDirectory(paths.piSessions);
      await privateDirectory(workflowStore);
    }
    const profile = join(resources.profileDirectory, `profile-${crypto.randomUUID()}.sb`);
    await writeFile(profile, `${baseline}\n${rules.join("\n")}\n`, {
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
