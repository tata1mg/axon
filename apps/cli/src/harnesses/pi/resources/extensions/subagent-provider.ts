import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as piSdk from "@earendil-works/pi-coding-agent";
import { type ExtensionAPI, getAgentDir, getPackageDir } from "@earendil-works/pi-coding-agent";
import type { AgentTransport } from "pi-extensible-workflows";
import axon from "./axon.ts";
import { agentDraft, readAgent } from "./custom-agents.ts";
import terminalPermissions from "./terminal-permissions.mjs";

const SETUP_WARNING =
  "Axon's protected workflow runtime is unavailable. Run axon setup pi --sync-packages, then /reload. Agent and workflow creation are still available.";
const RUNTIME_STATUS_CHANNEL = "axon:workflow-runtime-status";

// Typecheck against the pinned public API, but resolve the implementation from
// Axon's managed installation, never the current project's node_modules.
type WorkflowModule = Pick<
  typeof import("pi-extensible-workflows/registry"),
  "registerWorkflowExtension"
>;
interface RuntimeStatusRequest {
  sessionId: string;
  respond(ready: boolean): void;
}

type McpServerConfig = Parameters<ExtensionAPI["registerMcpServer"]>[1];

export function isWorkflowRuntimeReady(pi: ExtensionAPI, sessionId: string): boolean {
  let ready = false;
  // Use the session's event bus rather than module state: Pi can load a managed
  // asset and its relative imports through different module-loading generations.
  pi.events.emit(RUNTIME_STATUS_CHANNEL, {
    sessionId,
    respond: (status: boolean) => {
      ready = status;
    },
  } satisfies RuntimeStatusRequest);
  return ready;
}

async function loadProviderFactory(): Promise<(pi: ExtensionAPI) => void | Promise<void>> {
  const managedRequire = createRequire(join(getAgentDir(), "npm", "package.json"));
  // The host SDK is import-only; CommonJS resolution cannot select its entry.
  const sdkDirectory = getPackageDir();
  const sdkRequire = createRequire(join(sdkDirectory, "package.json"));
  // Reuse Pi's installed TypeScript loader. Native import bypasses Pi's SDK
  // aliases and cannot resolve the provider's .js imports to its .ts sources.
  const { createJiti } = (await import(pathToFileURL(sdkRequire.resolve("jiti")).href)) as {
    createJiti(
      path: string,
      options: Record<string, unknown>,
    ): { import(path: string, options: { default: true }): Promise<unknown> };
  };
  const piAiView = join(sdkDirectory, "dist", "core", "extensions", "pi-ai-extension-view.js");
  const loader = createJiti(import.meta.url, {
    moduleCache: false,
    tryNative: false,
    virtualModules: { "@earendil-works/pi-coding-agent": piSdk },
    alias: {
      "@earendil-works/pi-ai/compat": piAiView,
      "@earendil-works/pi-ai": piAiView,
    },
  });
  const factory = await loader.import(managedRequire.resolve("pi-provider-litellm/src/index.ts"), {
    default: true,
  });
  if (typeof factory !== "function") {
    throw new Error("A required Axon extension is unavailable");
  }
  return factory as (pi: ExtensionAPI) => void | Promise<void>;
}

async function loadChildGuards(pi: ExtensionAPI, tools: readonly string[]): Promise<void> {
  const provider = await loadProviderFactory();
  const allowedTools = new Set(tools);
  let sessionStarted = false;
  let hasMcpConnector = false;
  const pendingServers = new Map<string, McpServerConfig>();

  pi.on("session_start", () => {
    sessionStarted = true;
    hasMcpConnector = pi
      .getCommands()
      .some((command) => command.name === "mcp" && command.sourceInfo.path === "builtin:mcp");
    if (hasMcpConnector) {
      for (const [name, config] of pendingServers) pi.registerMcpServer(name, config);
    }
    pendingServers.clear();
  });
  pi.on("tool_call", (event) => {
    if (!allowedTools.has(event.toolName)) {
      return {
        block: true,
        reason: "This tool is outside the custom agent's prepared tool ceiling.",
      };
    }
    return undefined;
  });

  // Axon's guards replace native tools, but must never add a tool excluded by
  // preparation. Optional MCP integration also needs a loaded connector.
  const childApi = new Proxy(pi, {
    get(target, property) {
      if (property === "registerTool") {
        return (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => {
          if (allowedTools.has(tool.name)) target.registerTool(tool);
        };
      }
      if (property === "setActiveTools") {
        return (names: string[]) =>
          target.setActiveTools(names.filter((name) => allowedTools.has(name)));
      }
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
  await axon(childApi);
  await provider(childApi);
  if (typeof terminalPermissions !== "function") {
    throw new Error("Axon's terminal permission guard is unavailable");
  }
  // Register permission handlers last, after the core's filesystem/shell tools.
  await terminalPermissions(childApi);
}

/** The filename remains a managed asset; no retired subagent runner is loaded. */
export default async function workflowProvider(pi: ExtensionAPI): Promise<void> {
  let runtimeReady = false;
  let sessionId: string | undefined;
  const unsubscribe = pi.events.on(RUNTIME_STATUS_CHANNEL, (data: unknown) => {
    const request = data as Partial<RuntimeStatusRequest> | undefined;
    if (request?.sessionId === sessionId && typeof request?.respond === "function") {
      request.respond(runtimeReady);
    }
  });

  try {
    const managedRequire = createRequire(join(getAgentDir(), "npm", "package.json"));
    const runtime: WorkflowModule = await import(
      pathToFileURL(managedRequire.resolve("pi-extensible-workflows/registry")).href
    );
    if (typeof runtime.registerWorkflowExtension !== "function") {
      throw new Error("Unsupported workflow runtime");
    }

    const protectedTransport = (transport: AgentTransport): AgentTransport => ({
      id: "local",
      async createSession(prepared, context) {
        if (context.signal.aborted) throw new Error("Workflow cancelled");
        let guardsReady = false;
        const session = await transport.createSession(
          {
            ...prepared,
            extensionFactories: [
              ...(prepared.extensionFactories ?? []),
              {
                name: "axon-workflow-protection",
                factory: async (childPi: ExtensionAPI) => {
                  guardsReady = false;
                  await loadChildGuards(childPi, [
                    ...prepared.tools,
                    ...(prepared.resultTool ? [prepared.resultTool.name] : []),
                  ]);
                  guardsReady = true;
                },
              },
            ],
          },
          context,
        );
        // Pi records factory failures as diagnostics. Do not let a child prompt
        // run if mandatory guards failed, even when session creation succeeds.
        if (!guardsReady) {
          await session.dispose();
          throw new Error(SETUP_WARNING);
        }
        return new Proxy(session, {
          get(target, property) {
            const value = Reflect.get(target, property, target);
            if (property === "prompt" && typeof value === "function") {
              return (...args: unknown[]) => {
                // A resumed local session reloads factories; recheck every turn.
                if (!guardsReady) throw new Error(SETUP_WARNING);
                return Reflect.apply(value, target, args);
              };
            }
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    });

    runtime.registerWorkflowExtension({
      version: "1.0.0",
      headline: "Axon custom agents and protected workflows",
      source: import.meta.url,
      agentPreparationHooks: {
        axonCustomAgent: {
          priority: 1000,
          optionsSchema: {
            type: "object",
            properties: {
              axonAgent: {
                type: "string",
                pattern: "^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$",
                maxLength: 64,
              },
            },
            additionalProperties: true,
          },
          async prepare(configuration, context) {
            const name = context.options["axonAgent"];
            if (name === undefined) return;
            if (typeof name !== "string") throw new Error("axonAgent must be a custom agent name");
            if (context.signal.aborted) throw new Error("Workflow cancelled");
            const agent = agentDraft(await readAgent(name));
            const baseline = context.defaults.model;
            const model = agent.model ?? `${baseline.provider}/${baseline.model}`;
            const thinking = agent.thinking ?? baseline.thinking;
            configuration.model = thinking ? `${model}:${thinking}` : model;
            // Explicit selectors start empty, including for reasoning-only agents.
            // Core intersects these with root/parent authorization afterwards.
            const requested = context.options.tools;
            configuration.tools = [
              "!*",
              ...agent.tools.filter(
                (tool) => !Array.isArray(requested) || requested.includes(tool),
              ),
            ];
            configuration.skills = ["!*"];
            configuration.systemPromptAppend += `\n\nCustom agent: ${agent.name}\n${agent.systemPrompt}`;
          },
        },
      },
      agentSetupHooks: {
        axonProtectedLocalRunner: {
          priority: Number.MAX_SAFE_INTEGER,
          setup(agent) {
            // Workflow, standalone and nested children cannot omit Axon's guards.
            if (agent.transport.id !== "local") {
              throw new Error("Axon workflows require the protected local agent transport.");
            }
            agent.transport = protectedTransport(agent.transport);
          },
        },
      },
    });
    runtimeReady = true;
  } catch {
    // Authoring does not depend on runtime availability. Execution fails closed.
    runtimeReady = false;
  }

  pi.on("session_start", (_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId();
    if (runtimeReady) return;
    if (ctx.hasUI) ctx.ui.notify(SETUP_WARNING, "warning");
    else process.stderr.write(`${SETUP_WARNING}\n`);
  });
  pi.on("session_shutdown", () => {
    runtimeReady = false;
    unsubscribe();
  });
  pi.on("tool_call", (event) => {
    if (
      !runtimeReady &&
      (event.toolName === "workflow" ||
        event.toolName === "subagents_run" ||
        event.toolName === "workflow_resume" ||
        event.toolName === "workflow_retry")
    ) {
      return { block: true, reason: SETUP_WARNING };
    }
    return undefined;
  });
}
