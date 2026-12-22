import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type createMcpExtension,
  type ExtensionAPI,
  getAgentDir,
  getPackageDir,
  type McpTransportFactory,
} from "@earendil-works/pi-coding-agent";

type McpEntry = Parameters<McpTransportFactory>[0];
type StdioConfig = Exclude<McpEntry["config"], { url: string }>;
type McpCredentials = NonNullable<
  NonNullable<Parameters<typeof createMcpExtension>[0]>["credentials"]
>;

// Configuration subset of GIT_USER_PATHS and MCP_USER_PATHS in axon-safehouse/filesystem.ts.
// These links preserve existing authentication lookups, not filesystem grants:
// Seatbelt still checks the real target and enforces backend/user denials.
const SHARED_HOME_PATHS = [
  ".ssh",
  ".gitconfig",
  ".git-credentials",
  ".config/git",
  ".config/gh",
  ".netrc",
  ".config/mcp",
];

function isFileError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Walk only launcher-owned components; never follow an MCP-created directory symlink. */
function privateTree(root: string, components: readonly string[]): string {
  let directory = root;
  for (const component of components) {
    directory = join(directory, component);
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if (!isFileError(error, "EEXIST")) throw error;
    }
    const info = lstatSync(directory);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (process.getuid !== undefined && info.uid !== process.getuid())
    ) {
      throw new Error("Unsafe managed MCP directory; refusing to start the server.");
    }
    if ((info.mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
  }
  return directory;
}

function linkSharedConfiguration(home: string, hostHome: string): void {
  for (const entry of SHARED_HOME_PATHS) {
    const destination = join(home, entry);
    const target = join(hostHome, entry);
    try {
      symlinkSync(target, destination);
    } catch (error) {
      if (!isFileError(error, "EEXIST")) throw error;
      // Never replace an MCP's files or accept a link to an unexpected host path.
      if (!lstatSync(destination).isSymbolicLink() || readlinkSync(destination) !== target) {
        throw new Error("Managed MCP configuration link changed; refusing to start the server.");
      }
    }
  }
}

/**
 * Default stdio state to a persistent per-project/per-server home under Axon storage.
 * Changing HOME, rather than opening ~/.cache, also covers tools that ignore XDG variables.
 * This is compatibility isolation, not a separate security boundary between MCP servers.
 */
export function managedMcpEntry(entry: McpEntry, cwd: string, agentDirectory: string): McpEntry {
  if ("url" in entry.config) return entry;
  const identity = createHash("sha256")
    .update(JSON.stringify([cwd, entry.source, entry.name]))
    .digest("hex");
  const root = realpathSync(agentDirectory);
  const server = privateTree(root, ["mcp-runtime", identity]);
  const home = privateTree(server, ["home"]);
  const cache = privateTree(home, [".cache"]);
  const config = privateTree(home, [".config"]);
  const data = privateTree(home, [".local", "share"]);
  const state = privateTree(home, [".local", "state"]);
  const temporary = privateTree(server, ["tmp"]);
  // Native macOS libraries and browser downloaders do not necessarily use XDG either.
  privateTree(home, ["Library", "Caches"]);
  privateTree(home, ["Library", "Application Support"]);
  linkSharedConfiguration(home, homedir());

  const defaults: Record<string, string> = {
    HOME: home,
    // CoreFoundation/Chrome's Crashpad ignores HOME alone on macOS. Without this,
    // a writable MCP profile can still crash while opening the real host Library.
    ...(process.platform === "darwin" ? { CFFIXED_USER_HOME: home } : {}),
    XDG_CACHE_HOME: cache,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: state,
    TMPDIR: temporary,
    TMP: temporary,
    TEMP: temporary,
    npm_config_cache: join(cache, "npm"),
    PIP_CACHE_DIR: join(cache, "pip"),
    BUN_INSTALL_CACHE_DIR: join(cache, "bun"),
    UV_CACHE_DIR: join(cache, "uv"),
    UV_PYTHON_INSTALL_DIR: join(data, "uv", "python"),
  };
  return {
    ...entry,
    config: {
      ...entry.config,
      ...(usesSafehouseChrome(entry.config)
        ? { args: chromeLaunchArguments(entry.config.args ?? []) }
        : {}),
      // Pi still resolves env templates/credential commands against its original
      // environment, expands ~/ argv against the real home, and preserves cwd.
      // Explicit per-server overrides win; they never confer new filesystem access.
      env: {
        // These are literal generated paths, not Pi environment templates.
        ...Object.fromEntries(
          Object.entries(defaults).map(([name, path]) => [name, path.replaceAll("$", () => "$$")]),
        ),
        // Preserve an explicit HOME template without treating it as a literal path.
        ...(process.platform === "darwin" && entry.config.env?.["HOME"] !== undefined
          ? { CFFIXED_USER_HOME: entry.config.env["HOME"] }
          : {}),
        ...entry.config.env,
      },
    },
  };
}

function browserKind(config: StdioConfig): "chrome" | "playwright" | undefined {
  const commands = [config.command, ...(config.args ?? [])];
  if (
    commands.some((argument) =>
      /(?:^|\/)chrome-devtools-mcp(?:@[^/]+)?(?:\.[cm]?js)?$/.test(argument),
    )
  )
    return "chrome";
  if (
    commands.some((argument) =>
      /(?:^|\/)(?:@playwright\/mcp(?:@[^/]+)?(?:\/(?:cli|index)\.[cm]?js)?|playwright-mcp(?:\.[cm]?js)?)$/.test(
        argument,
      ),
    )
  )
    return "playwright";
  return undefined;
}

function hasOption(argumentsList: readonly string[], names: readonly string[]): boolean {
  return argumentsList.some((argument) => {
    if (!argument.startsWith("--")) return false;
    const name = argument.split("=", 1)[0]?.slice(2).replaceAll("-", "").toLowerCase();
    return name !== undefined && names.includes(name);
  });
}

/** Never alter remote connections, non-Chrome servers, or launches outside Safehouse. */
function usesSafehouseChrome(config: StdioConfig): boolean {
  const mode = config.env?.["AXON_MCP_BROWSER_SANDBOX"] ?? process.env["AXON_MCP_BROWSER_SANDBOX"];
  return (
    process.platform === "darwin" &&
    process.env["PI_AXON_SAFEHOUSE"] === "safehouse" &&
    browserKind(config) === "chrome" &&
    // `strict` keeps Chromium's inner sandbox. Unknown/template values are also
    // conservative: never silently turn off a sandbox preference we cannot resolve.
    (mode === undefined || mode === "safehouse") &&
    !hasOption(config.args ?? [], ["browserurl", "wsendpoint", "browserwsendpoint", "autoconnect"])
  );
}

function chromeLaunchArguments(configured: readonly string[]): string[] {
  const argumentsList = [...configured];
  // Fresh profiles avoid stale locks and cross-session contention. Explicit profile,
  // isolation and headless choices remain authoritative, including --no-* choices.
  if (!hasOption(configured, ["isolated", "noisolated", "userdatadir"]))
    argumentsList.push("--isolated");
  if (!hasOption(configured, ["headless", "noheadless"])) argumentsList.push("--headless");
  for (const flag of ["--no-sandbox", "--use-mock-keychain"]) {
    const present = configured.some(
      (argument) =>
        argument === flag ||
        argument === `--chrome-arg=${flag}` ||
        argument === `--chromeArg=${flag}`,
    );
    if (!present) argumentsList.push(`--chrome-arg=${flag}`);
  }
  return argumentsList;
}

const CHROME_COMPATIBILITY_NOTICE =
  "Axon runs local Chrome inside Safehouse with Chromium's inner sandbox disabled because " +
  "macOS rejects nested sandboxes. Safehouse filesystem restrictions remain enforced, but " +
  "browser defense-in-depth is reduced. Set AXON_MCP_BROWSER_SANDBOX=strict in this MCP " +
  "server's env to opt out, or configure a remote/CDP browser to retain Chromium's own sandbox.";

/**
 * Keep Pi's MCP lifecycle, config trust, OAuth, stderr and transport implementations.
 * The launcher disables Pi's built-in explicitly so only this connector registers /mcp.
 */
export default async function safehouseMcp(pi: ExtensionAPI): Promise<void> {
  if (process.env["PI_AXON_SAFEHOUSE"] !== "safehouse") return;
  const selection = process.env["PI_AXON_SAFEHOUSE_MCP"];
  const separator = process.argv.indexOf("--");
  const argumentsList = separator === -1 ? process.argv : process.argv.slice(0, separator);
  // Axon adds --no-mcp to disable only Pi's built-in when selecting this connector.
  // A user-supplied --no-mcp disables both; standalone SDK loads still honor it.
  if (selection === "disabled" || (selection !== "enabled" && argumentsList.includes("--no-mcp")))
    return;

  // Pi exposes the factory publicly but not its default transport. Resolve that
  // implementation from the pinned, managed Pi package, never project node_modules.
  // Use the matching unbundled factory as well so its StdioTransport instanceof
  // checks retain stderr diagnostics and process-tree shutdown behavior.
  const extensionDirectory = join(getPackageDir(), "dist", "extensions", "mcp");
  const [integration, runtime, oauth, storage] = (await Promise.all([
    import(pathToFileURL(join(extensionDirectory, "index.js")).href),
    import(pathToFileURL(join(extensionDirectory, "runtime.js")).href),
    import(pathToFileURL(join(extensionDirectory, "oauth.js")).href),
    import(pathToFileURL(join(getPackageDir(), "dist", "core", "auth-storage.js")).href),
  ])) as [
    { createMcpExtension: typeof createMcpExtension },
    { createDefaultTransport: McpTransportFactory },
    { McpOAuthCredentialStore: new (backend: unknown, lockDir: string) => McpCredentials },
    { FileAuthStorageBackend: new (path: string) => unknown },
  ];
  if (
    typeof integration.createMcpExtension !== "function" ||
    typeof runtime.createDefaultTransport !== "function" ||
    typeof oauth.McpOAuthCredentialStore !== "function" ||
    typeof storage.FileAuthStorageBackend !== "function"
  ) {
    throw new Error("Managed MCP runtime is unavailable. Run axon setup pi, then /reload.");
  }

  const browsers = new Map<string, "chrome" | "playwright">();
  const warned = new Set<string>();
  const compatibilityNotices = new Set<string>();
  let report = (message: string): void => {
    process.stderr.write(`${message}\n`);
  };
  pi.on("session_start", (_event, ctx) => {
    browsers.clear();
    warned.clear();
    compatibilityNotices.clear();
    report = (message) => {
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else process.stderr.write(`${message}\n`);
    };
  });
  const mcpDirectory = process.env["PI_AXON_MCP_DIR"] || getAgentDir();
  await integration.createMcpExtension({
    // Sharing only the auth file is insufficient: refresh locks must also be shared,
    // otherwise stable and beta can rotate the same refresh token simultaneously.
    credentials: new oauth.McpOAuthCredentialStore(
      new storage.FileAuthStorageBackend(join(mcpDirectory, "mcp-auth.json")),
      mcpDirectory,
    ),
    createTransport(entry, cwd, authProvider) {
      if (!("url" in entry.config)) {
        const kind = browserKind(entry.config);
        if (kind) browsers.set(entry.name.replace(/[^a-zA-Z0-9_]/g, "_"), kind);
        if (usesSafehouseChrome(entry.config) && !compatibilityNotices.has(entry.name)) {
          compatibilityNotices.add(entry.name);
          report(`MCP ${JSON.stringify(entry.name)}: ${CHROME_COMPATIBILITY_NOTICE}`);
        }
      }
      return runtime.createDefaultTransport(
        managedMcpEntry(entry, cwd, getAgentDir()),
        cwd,
        authProvider,
      );
    },
  })(pi);

  pi.on("tool_result", (event) => {
    if (!event.isError) return;
    const owner = /^mcp__(.+?)__/.exec(event.toolName)?.[1];
    if (!owner || warned.has(owner)) return;
    const kind = browsers.get(owner);
    if (!kind) return;
    const details = event.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    if (
      !/sandbox_init|sandbox initialization|Target closed|Failed to launch.*browser|browserType\.launch|(?:profile|user.data.dir).*(?:writ|access|permission)/i.test(
        details,
      )
    )
      return;
    warned.add(owner);
    const option = kind === "chrome" ? "--browserUrl" : "--cdp-endpoint";
    return {
      content: [
        ...event.content,
        {
          type: "text",
          text:
            "This MCP server is still inside Axon Safehouse. A browser launch failure does not " +
            "by itself prove that the profile directory is unwritable; inspect Chrome's launch " +
            "diagnostics as well. If Chromium's own sandbox is required, configure this server's " +
            `${option} to connect to a separately managed, isolated browser, or use a remote browser MCP. ` +
            "Axon has not granted access to your normal browser profile.",
        },
      ],
    };
  });
}
