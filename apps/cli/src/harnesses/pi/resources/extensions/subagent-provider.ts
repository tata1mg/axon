import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

type McpServerConfig = Parameters<ExtensionAPI["registerMcpServer"]>[1];

export default async function subagentProvider(pi: ExtensionAPI): Promise<void> {
  // pi-subagents sets this for both in-process and background child sessions.
  // This managed asset is also loaded by the parent, which already has LiteLLM.
  if (process.env["PI_SUBAGENT_EXTENSION_BINDINGS"] === undefined) return;

  const managedRequire = createRequire(join(getAgentDir(), "npm", "package.json"));
  const providerPath = managedRequire.resolve("pi-provider-litellm/src/index.ts");
  const provider: { default?: unknown } = await import(pathToFileURL(providerPath).href);
  if (typeof provider.default !== "function") {
    throw new Error("The LiteLLM provider extension is unavailable");
  }

  let sessionStarted = false;
  let hasMcpConnector = false;
  const pendingServers = new Map<string, McpServerConfig>();

  pi.on("session_start", () => {
    sessionStarted = true;
    // Child runners load the built-in connector only for explicitly selected MCP
    // tools. Do not load another connector or expand the agent's capabilities.
    hasMcpConnector = pi
      .getCommands()
      .some((command) => command.name === "mcp" && command.sourceInfo.path === "builtin:mcp");
    if (hasMcpConnector) {
      for (const [name, config] of pendingServers) pi.registerMcpServer(name, config);
    }
    pendingServers.clear();
  });

  // Keep the provider's model, authentication and request hooks unchanged. Only
  // its optional MCP registration needs a connector that isolated children omit.
  const childApi = new Proxy(pi, {
    get(target, property) {
      if (property === "registerMcpServer") {
        return (name: string, config: McpServerConfig) => {
          if (!sessionStarted) pendingServers.set(name, config);
          else if (hasMcpConnector) target.registerMcpServer(name, config);
        };
      }
      if (property === "unregisterMcpServer") {
        return (name: string) => {
          pendingServers.delete(name);
          if (hasMcpConnector) target.unregisterMcpServer(name);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await provider.default(childApi);
}
