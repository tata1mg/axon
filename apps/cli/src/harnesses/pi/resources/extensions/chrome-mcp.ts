import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createMcpExtension,
  type ExtensionAPI,
  getAgentDir,
  getPackageDir,
} from "@earendil-works/pi-coding-agent";

type LoadConfig = NonNullable<NonNullable<Parameters<typeof createMcpExtension>[0]>["loadConfig"]>;
type McpEntry = ReturnType<LoadConfig>["servers"][number];
type LoadMcpConfig = (options: {
  agentDir: string;
  cwd: string;
  projectTrusted: boolean;
}) => ReturnType<LoadConfig>;

const CHROME_NOTICE =
  "runs inside Safehouse with Chromium's own sandbox disabled, because macOS rejects nested " +
  "sandboxes. Set AXON_MCP_BROWSER_SANDBOX=strict in this MCP server's env to opt out.";

function hasOption(args: readonly string[], names: readonly string[]): boolean {
  return args.some((argument) => {
    if (!argument.startsWith("--")) return false;
    const name = argument.split("=", 1)[0]?.slice(2).replaceAll("-", "").toLowerCase();
    return name !== undefined && names.includes(name);
  });
}

/** The value of `--name value` or `--name=value`. */
function optionValue(args: readonly string[], option: string): string | undefined {
  const index = args.indexOf(option);
  if (index !== -1) return args[index + 1];
  return args.find((argument) => argument.startsWith(`${option}=`))?.slice(option.length + 1);
}

function chromeDevtoolsArguments(configured: readonly string[]): readonly string[] {
  if (hasOption(configured, ["browserurl", "wsendpoint", "browserwsendpoint", "autoconnect"]))
    return [];
  const added: string[] = [];
  // Fresh profiles avoid stale locks between sessions. Explicit choices, including --no-*, win.
  if (!hasOption(configured, ["isolated", "noisolated", "userdatadir"])) added.push("--isolated");
  if (!hasOption(configured, ["headless", "noheadless"])) added.push("--headless");
  for (const flag of ["--no-sandbox", "--use-mock-keychain"]) {
    const forms = [flag, `--chrome-arg=${flag}`, `--chromeArg=${flag}`];
    if (!forms.some((form) => configured.includes(form))) added.push(`--chrome-arg=${flag}`);
  }
  return added;
}

/** Playwright keeps its own window and profile defaults; only its Chromium sandbox must be off. */
function playwrightArguments(
  configured: readonly string[],
  env: Readonly<Record<string, string>> = {},
): readonly string[] {
  // Playwright reads the same choices from its environment.
  const browser = optionValue(configured, "--browser") ?? env["PLAYWRIGHT_MCP_BROWSER"] ?? "";
  if (
    hasOption(configured, ["sandbox", "nosandbox", "cdpendpoint", "endpoint", "extension"]) ||
    ["SANDBOX", "CDP_ENDPOINT", "EXTENSION"].some((name) => env[`PLAYWRIGHT_MCP_${name}`]) ||
    /^(?:firefox|webkit)/.test(browser)
  )
    return [];
  return ["--no-sandbox"];
}

/**
 * Chromium cannot start its own sandbox inside Safehouse, so local browser servers
 * (chrome-devtools-mcp and Playwright) need extra arguments. Every other server, and a browser
 * they only connect to, is unchanged.
 */
export function withBrowserArguments(entry: McpEntry): McpEntry {
  const { config } = entry;
  if (process.platform !== "darwin" || "url" in config) return entry;
  // `strict` keeps Chromium's sandbox. Unknown values must never silently turn it off either.
  const mode = config.env?.["AXON_MCP_BROWSER_SANDBOX"] ?? process.env["AXON_MCP_BROWSER_SANDBOX"];
  if (mode !== undefined && mode !== "safehouse") return entry;
  const configured = config.args ?? [];
  const runs = (server: RegExp) =>
    [config.command, ...configured].some((argument) => server.test(argument));
  const added = runs(/(?:^|\/)chrome-devtools-mcp(?:@[^/]+)?(?:\.[cm]?js)?$/)
    ? chromeDevtoolsArguments(configured)
    : runs(
          /(?:^|\/)(?:@playwright\/mcp(?:@[^/]+)?(?:\/(?:cli|index)\.[cm]?js)?|playwright-mcp(?:\.[cm]?js)?)$/,
        )
      ? playwrightArguments(configured, config.env)
      : [];
  return added.length === 0
    ? entry
    : { ...entry, config: { ...config, args: [...configured, ...added] } };
}

/** Pi's own mcp.json loader, with browser arguments added in memory and never saved to the file. */
export async function createConfigLoader(): Promise<LoadConfig> {
  // Not exported publicly. Import only this small module of the pinned Pi package: its MCP
  // runtime would load hundreds of unbundled files and slow every launch.
  const path = join(getPackageDir(), "dist", "extensions", "mcp", "config.js");
  const { loadMcpConfig } = (await import(pathToFileURL(path).href)) as {
    loadMcpConfig?: LoadMcpConfig;
  };
  if (typeof loadMcpConfig !== "function")
    throw new Error("Managed MCP configuration is unavailable. Run axon setup pi, then /reload.");
  return (ctx) => {
    const loaded = loadMcpConfig({
      agentDir: getAgentDir(),
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted(),
    });
    const servers = loaded.servers.map((entry) => {
      const adjusted = withBrowserArguments(entry);
      if (adjusted !== entry && entry.config.enabled !== false) {
        const message = `MCP ${JSON.stringify(entry.name)} ${CHROME_NOTICE}`;
        if (ctx.hasUI) ctx.ui.notify(message, "warning");
        else process.stderr.write(`${message}\n`);
      }
      return adjusted;
    });
    return { ...loaded, servers };
  };
}

/**
 * Pi's built-in MCP connector with browser arguments added. The launcher passes --no-mcp so that
 * only this copy registers /mcp, and enables it unless the user disabled MCP or Safehouse.
 */
export default async function chromeMcp(pi: ExtensionAPI): Promise<void> {
  if (
    process.env["PI_AXON_SAFEHOUSE"] !== "safehouse" ||
    process.env["PI_AXON_SAFEHOUSE_MCP"] !== "enabled"
  )
    return;
  await createMcpExtension({ loadConfig: await createConfigLoader() })(pi);
}
