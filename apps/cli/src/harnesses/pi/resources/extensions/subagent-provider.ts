import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as piSdk from "@earendil-works/pi-coding-agent";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  getPackageDir,
} from "@earendil-works/pi-coding-agent";
import type { AgentTransport } from "pi-extensible-workflows";
import axon from "./axon.ts";
import {
  type AgentDraft,
  agentDraft,
  availableAgents,
  NESTED_AGENT_TOOLS,
  readAgent,
  validateDelegation,
} from "./custom-agents.ts";
import terminalPermissions, { evaluateCommandPolicy } from "./terminal-permissions.mjs";

const SETUP_WARNING =
  "Axon's protected workflow runtime is unavailable. Run axon setup pi --sync-packages, then /reload. Agent and workflow creation are still available.";
const RUNTIME_STATUS_CHANNEL = "axon:workflow-runtime-status";
/** Published on the launching session's bus; headless runs end as approval_blocked. */
export const APPROVAL_BLOCKED_CHANNEL = "axon:workflow-approval-blocked";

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
type SessionUi = Pick<ExtensionContext["ui"], "confirm" | "input" | "select" | "editor">;
type StepJson = null | boolean | number | string | StepJson[] | { [key: string]: StepJson };
interface StepRunContext {
  readonly run: { readonly cwd: string; readonly sessionId: string; readonly signal: AbortSignal };
}

/**
 * Interactive sessions that can ask a human. Shared across module-loading generations so
 * registered workflow functions find the session that launched their run.
 */
const SESSION_UI: Map<string, SessionUi> = (() => {
  const key = Symbol.for("axon.workflow-session-ui");
  const store = globalThis as unknown as Record<symbol, Map<string, SessionUi> | undefined>;
  store[key] ??= new Map();
  return store[key];
})();
const OUTPUT_LIMIT_BYTES = 1024 * 1024;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];

/** Commands from saved steps never inherit Axon's relay or provider credentials. */
export function stepCommandEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(environment)) {
    if (
      /(?:_API_KEY|_RELAY_KEY|_RELAY_URL|_TOKEN|_SECRET|_PASSWORD)$/.test(key) ||
      key === "LITELLM_BASE_URL"
    )
      continue;
    result[key] = value;
  }
  return result;
}

/** Run argv directly (no shell) with bounded output, a deadline, and process-group cleanup. */
export function runStepCommand(
  command: readonly string[],
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Record<string, StepJson>> {
  return new Promise((resolvePromise, reject) => {
    const startedAt = Date.now();
    const [executable = "", ...argumentsList] = command;
    const child = spawn(executable, argumentsList, {
      cwd,
      env: stepCommandEnvironment(process.env),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      shell: false,
    });
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const sizes = { stdout: 0, stderr: 0 };
    const truncated = { stdout: false, stderr: false };
    const collect = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      const room = OUTPUT_LIMIT_BYTES - sizes[stream];
      if (room <= 0) {
        truncated[stream] = true;
        return;
      }
      output[stream].push(chunk.subarray(0, room));
      sizes[stream] += Math.min(room, chunk.length);
      if (chunk.length > room) truncated[stream] = true;
    };
    child.stdout.on("data", collect("stdout"));
    child.stderr.on("data", collect("stderr"));
    let timedOut = false;
    let cancelled = false;
    let forced: ReturnType<typeof setTimeout> | undefined;
    const kill = (killSignal: NodeJS.Signals): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, killSignal);
      } catch {
        child.kill(killSignal);
      }
    };
    const stop = (): void => {
      kill("SIGTERM");
      forced ??= setTimeout(() => kill("SIGKILL"), 2000);
    };
    const deadline = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const abort = (): void => {
      cancelled = true;
      stop();
    };
    signal.addEventListener("abort", abort, { once: true });
    let settled = false;
    const finish = (exitCode: number, killSignal: string | null, error?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (forced) clearTimeout(forced);
      signal.removeEventListener("abort", abort);
      kill("SIGKILL");
      if (cancelled) {
        reject(new Error("Command step cancelled"));
        return;
      }
      resolvePromise({
        exitCode,
        signal: killSignal,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: Buffer.concat(output.stdout).toString("utf8"),
        stderr: error ?? Buffer.concat(output.stderr).toString("utf8"),
        stdoutTruncated: truncated.stdout,
        stderrTruncated: truncated.stderr,
      });
    };
    child.on("error", (error) =>
      finish(127, null, `Could not start ${executable}: ${error.message}`),
    );
    child.on("close", (code, killSignal) => finish(code ?? (timedOut ? 124 : 1), killSignal));
    if (signal.aborted) abort();
  });
}

const NAMED_STEP = { step: { type: "string", minLength: 1, maxLength: 512 } } as const;

/** Host functions behind saved workflow steps. Results are journaled, so resumes never repeat them. */
export function workflowFunctions(pi: ExtensionAPI) {
  const blocked = (sessionId: string): void => {
    pi.events.emit(APPROVAL_BLOCKED_CHANNEL, { sessionId });
  };
  const interactiveUi = (context: StepRunContext): SessionUi | undefined =>
    SESSION_UI.get(context.run.sessionId);
  return {
    axonCommand: {
      description:
        "Run a saved workflow command step without a shell, under Axon's terminal policy.",
      input: {
        type: "object",
        properties: {
          ...NAMED_STEP,
          command: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 64 },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 1_800_000 },
        },
        required: ["step", "command"],
        additionalProperties: false,
      },
      output: { type: "object" },
      async run(input: Readonly<Record<string, unknown>>, context: StepRunContext) {
        const step = String(input["step"]);
        const command = input["command"] as string[];
        const policy = evaluateCommandPolicy(command);
        if (policy.action === "block")
          throw new Error(`Command step ${step} is blocked: ${policy.reason}.`);
        if (policy.action === "approve") {
          const ui = interactiveUi(context);
          if (!ui) {
            blocked(context.run.sessionId);
            throw new Error(
              `Command step ${step} needs approval (${policy.reason}), which is unavailable here.`,
            );
          }
          const approved = await ui.confirm(
            "Allow workflow command?",
            `${policy.reason}\nWorkflow step: ${step}\nWorking directory: ${context.run.cwd}\n\n${command.join(" ")}`,
            { timeout: policy.approvalTimeoutMs, signal: context.run.signal },
          );
          if (approved !== true) throw new Error(`Command step ${step} was not approved.`);
        }
        const timeoutMs = typeof input["timeoutMs"] === "number" ? input["timeoutMs"] : 300_000;
        return runStepCommand(command, context.run.cwd, timeoutMs, context.run.signal);
      },
    },
    axonApproval: {
      description: "Ask the user to approve or reject a saved workflow step.",
      input: {
        type: "object",
        properties: {
          ...NAMED_STEP,
          workflow: { type: "string" },
          prompt: { type: "string", minLength: 1, maxLength: 4096 },
        },
        required: ["step", "prompt"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { decision: { type: "string", enum: ["approved", "rejected"] } },
      },
      async run(input: Readonly<Record<string, unknown>>, context: StepRunContext) {
        const ui = interactiveUi(context);
        if (!ui) {
          // Never approve implicitly: a run without a person blocks.
          blocked(context.run.sessionId);
          throw new Error(`Approval ${String(input["step"])} needs you in an interactive session.`);
        }
        const approved = await ui.confirm(
          `Approve ${String(input["workflow"] ?? "workflow")} step ${String(input["step"])}?`,
          String(input["prompt"]),
          { signal: context.run.signal },
        );
        return { decision: approved === true ? "approved" : "rejected" };
      },
    },
    axonInput: {
      description: "Ask the user a saved workflow question.",
      input: {
        type: "object",
        properties: {
          ...NAMED_STEP,
          prompt: { type: "string", minLength: 1, maxLength: 4096 },
          kind: { type: "string", enum: ["text", "choice", "json"] },
          choices: { type: "array", items: { type: "string" } },
        },
        required: ["step", "prompt", "kind"],
        additionalProperties: false,
      },
      output: { type: "object" },
      async run(input: Readonly<Record<string, unknown>>, context: StepRunContext) {
        const step = String(input["step"]);
        const ui = interactiveUi(context);
        if (!ui) {
          blocked(context.run.sessionId);
          throw new Error(
            `Question ${step} needs an answer from you; supply it with --input-json in headless runs.`,
          );
        }
        const prompt = String(input["prompt"]);
        let value: StepJson | undefined;
        if (input["kind"] === "choice")
          value = await ui.select(prompt, (input["choices"] as string[] | undefined) ?? []);
        else {
          const text = await ui.editor(prompt);
          if (text !== undefined && input["kind"] === "json") {
            try {
              value = JSON.parse(text) as StepJson;
            } catch {
              throw new Error(`Question ${step} needs a valid JSON answer.`);
            }
          } else value = text;
        }
        if (value === undefined || (typeof value === "string" && !value.trim())) {
          throw new Error(`Question ${step} was not answered.`);
        }
        return { value };
      },
    },
  };
}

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

type PackageExports =
  | string
  | { readonly import?: string; readonly default?: string }
  | null
  | undefined;

/**
 * Mirror Pi's extension-loader aliases: managed packages receive the SDK's packages through
 * the loader, never through their own node_modules, so resolve each from the SDK's location.
 */
export function piLoaderAliases(sdkDirectory: string): Record<string, string> {
  const sdkRequire = createRequire(join(sdkDirectory, "package.json"));
  const packageDirectory = (name: string): string | undefined => {
    for (const base of sdkRequire.resolve.paths(name) ?? []) {
      if (existsSync(join(base, name, "package.json"))) return join(base, name);
    }
    return undefined;
  };
  const entry = (name: string, subpath = "."): string | undefined => {
    const directory = packageDirectory(name);
    if (!directory) return undefined;
    const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
      readonly exports?: Record<string, PackageExports> | null;
      readonly module?: string;
      readonly main?: string;
    };
    const target = manifest.exports?.[subpath];
    const relative = typeof target === "string" ? target : (target?.import ?? target?.default);
    if (relative) return join(directory, relative);
    if (subpath !== ".") return undefined;
    return join(directory, manifest.module ?? manifest.main ?? "index.js");
  };
  const view = join(sdkDirectory, "dist", "core", "extensions", "pi-ai-extension-view.js");
  const entries: Record<string, string | undefined> = {
    "pi-coding-agent": join(sdkDirectory, "dist", "index.js"),
    "pi-agent-core": entry("@earendil-works/pi-agent-core"),
    "pi-tui": entry("@earendil-works/pi-tui"),
    "pi-ai": view,
    "pi-ai/compat": view,
    "pi-ai/models": entry("@earendil-works/pi-ai", "./models"),
    "pi-ai/oauth": entry("@earendil-works/pi-ai", "./oauth"),
    "pi-ai/providers/all":
      entry("@earendil-works/pi-ai", "./providers/all") ??
      (packageDirectory("@earendil-works/pi-ai")
        ? join(packageDirectory("@earendil-works/pi-ai") as string, "dist", "providers", "all.js")
        : undefined),
  };
  const aliases: Record<string, string> = {};
  for (const [name, path] of Object.entries(entries)) {
    if (!path) continue;
    aliases[`@earendil-works/${name}`] = path;
    aliases[`@mariozechner/${name}`] = path;
  }
  for (const specifier of ["typebox", "typebox/compile", "typebox/value"]) {
    try {
      aliases[specifier] = sdkRequire.resolve(specifier);
    } catch {
      // Optional for packages that do not use TypeBox.
    }
  }
  return aliases;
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
  const { "@earendil-works/pi-coding-agent": _sdkEntry, ...aliases } =
    piLoaderAliases(sdkDirectory);
  const loader = createJiti(import.meta.url, {
    moduleCache: false,
    tryNative: false,
    // The live SDK instance, so the provider shares this session's registries.
    virtualModules: { "@earendil-works/pi-coding-agent": piSdk },
    alias: aliases,
  });
  const factory = await loader.import(managedRequire.resolve("pi-provider-litellm/src/index.ts"), {
    default: true,
  });
  if (typeof factory !== "function") {
    throw new Error("A required Axon extension is unavailable");
  }
  return factory as (pi: ExtensionAPI) => void | Promise<void>;
}

/** Terminal guards report an approval no child can obtain through structured telemetry. */
export function isApprovalBlocked(data: unknown): boolean {
  const event = data as
    | { category?: unknown; stage?: unknown; outcome?: unknown }
    | null
    | undefined;
  return (
    event?.category === "terminal" && event.stage === "approval" && event.outcome === "blocked"
  );
}

async function loadChildGuards(
  pi: ExtensionAPI,
  tools: readonly string[],
  onApprovalBlocked: () => void,
  delegates: readonly string[],
): Promise<void> {
  const provider = await loadProviderFactory();
  pi.events.on("axon:telemetry", (data: unknown) => {
    if (isApprovalBlocked(data)) onApprovalBlocked();
  });
  // Nested children may only be the saved specialists this agent's definition names.
  pi.on("tool_call", (event) => {
    // The standalone entry point belongs to the parent session. Children must
    // use the engine's bounded delegate control, never re-enter the root launcher.
    if (event.toolName === "custom_subagent") {
      return {
        block: true,
        reason: "Launch nested subagents only through the saved subagent's declared delegates.",
      };
    }
    if (event.toolName !== "agent") return undefined;
    const requested = (event.input as Record<string, unknown>)["axonAgent"];
    if (typeof requested === "string" && delegates.includes(requested)) return undefined;
    return {
      block: true,
      reason: `Delegate only to saved agents, with axonAgent set to one of: ${delegates.join(", ") || "none"}.`,
    };
  });
  const allowedTools = new Set(tools);
  let sessionStarted = false;
  let hasMcpConnector = false;
  const pendingServers = new Map<string, McpServerConfig>();

  pi.on("session_start", () => {
    sessionStarted = true;
    hasMcpConnector = pi
      .getCommands()
      .some(
        (command) =>
          command.name === "mcp" &&
          (command.sourceInfo.path === "builtin:mcp" ||
            command.sourceInfo.path ===
              fileURLToPath(new URL("./safehouse-mcp.ts", import.meta.url))),
      );
    if (hasMcpConnector) {
      for (const [name, config] of pendingServers) pi.registerMcpServer(name, config);
    }
    pendingServers.clear();
  });
  pi.on("tool_call", (event) => {
    if (!allowedTools.has(event.toolName)) {
      return {
        block: true,
        reason: "This tool is outside the custom subagent's prepared tool ceiling.",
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

type WorkflowToolSelection = Pick<
  typeof import("pi-extensible-workflows/utils"),
  "selectResourcesByLayers" | "validateResourcePattern"
>;

export function restrictAgentTools(
  saved: readonly string[],
  requested: unknown,
  selection: WorkflowToolSelection,
): string[] {
  // Reuse the managed engine's ordered minimatch semantics, but expose only the
  // saved tool inventory so positive selectors can never widen its ceiling.
  if (requested !== undefined && !Array.isArray(requested)) {
    throw new Error("Agent tool restrictions must be an ordered selector list.");
  }
  for (const selector of requested ?? []) {
    if (typeof selector !== "string") throw new Error("Invalid tool selector.");
    selection.validateResourcePattern(selector);
  }
  return selection.selectResourcesByLayers([requested], saved);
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
    const { WorkflowError }: typeof import("pi-extensible-workflows/types") = await import(
      pathToFileURL(managedRequire.resolve("pi-extensible-workflows/types")).href
    );

    const toolSelection: WorkflowToolSelection = await import(
      pathToFileURL(managedRequire.resolve("pi-extensible-workflows/utils")).href
    );

    const protectedTransport = (transport: AgentTransport): AgentTransport => ({
      id: "local",
      async createSession(prepared, context) {
        if (context.signal.aborted) throw new WorkflowError("CANCELLED", "Workflow cancelled");
        // Nested controls exist only for saved specialists with delegates, and only where
        // the engine supplies them (workflow children); everyone else loses the capability.
        const savedName = prepared.options?.["axonAgent"];
        let delegates: readonly string[] = [];
        if (typeof savedName === "string") {
          try {
            delegates = agentDraft(await readAgent(savedName)).delegates;
          } catch {
            delegates = [];
          }
        }
        const nested =
          delegates.length > 0 &&
          (prepared.customTools ?? []).some((tool) => tool.name === "agent");
        const tools = prepared.tools.filter((tool) => nested || !NESTED_AGENT_TOOLS.includes(tool));
        const customTools = (prepared.customTools ?? []).filter(
          (tool) => nested || !NESTED_AGENT_TOOLS.includes(tool.name),
        );
        let guardsReady = false;
        let session: Awaited<ReturnType<AgentTransport["createSession"]>>;
        try {
          session = await transport.createSession(
            {
              ...prepared,
              tools,
              ...(prepared.customTools ? { customTools } : {}),
              extensionFactories: [
                ...(prepared.extensionFactories ?? []),
                {
                  name: "axon-workflow-protection",
                  factory: async (childPi: ExtensionAPI) => {
                    guardsReady = false;
                    await loadChildGuards(
                      childPi,
                      [
                        ...tools,
                        ...(prepared.resultTool ? [prepared.resultTool.name] : []),
                        ...(nested ? NESTED_AGENT_TOOLS : []),
                      ],
                      () => pi.events.emit(APPROVAL_BLOCKED_CHANNEL, { sessionId }),
                      nested ? delegates : [],
                    );
                    guardsReady = true;
                  },
                },
              ],
            },
            context,
          );
        } catch (error) {
          if (!guardsReady) {
            runtimeReady = false;
            throw new WorkflowError("RESUME_INCOMPATIBLE", SETUP_WARNING);
          }
          throw error;
        }
        // Pi records factory failures as diagnostics. Do not let a child prompt
        // run if mandatory guards failed, even when session creation succeeds.
        if (!guardsReady) {
          runtimeReady = false;
          await session.dispose();
          // This is not a transient provider failure. The engine must never
          // consume agent retries attempting to work around missing guards.
          throw new WorkflowError("RESUME_INCOMPATIBLE", SETUP_WARNING);
        }
        return new Proxy(session, {
          get(target, property) {
            const value = Reflect.get(target, property, target);
            if (property === "prompt" && typeof value === "function") {
              return (...args: unknown[]) => {
                // A resumed local session reloads factories; recheck every turn.
                if (!guardsReady) {
                  runtimeReady = false;
                  throw new WorkflowError("RESUME_INCOMPATIBLE", SETUP_WARNING);
                }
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
      headline: "Axon custom subagents and protected workflows",
      source: import.meta.url,
      functions: workflowFunctions(pi),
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
              // Explicit run-local overrides (headless --model/--thinking flags); a plain
              // caller `model` never replaces saved settings.
              axonModel: { type: "string", minLength: 3, maxLength: 256 },
              axonThinking: { type: "string", enum: THINKING_LEVELS },
            },
            additionalProperties: true,
          },
          async prepare(configuration, context) {
            const name = context.options["axonAgent"];
            if (name === undefined) return;
            if (typeof name !== "string") throw new Error("axonAgent must be a custom subagent name");
            if (context.signal.aborted) throw new Error("Workflow cancelled");
            const agent = agentDraft(await readAgent(name));
            const baseline = context.defaults.model;
            const overrideModel = context.options["axonModel"];
            const overrideThinking = context.options["axonThinking"];
            if (overrideModel !== undefined) {
              if (
                typeof overrideModel !== "string" ||
                !context.availableModels.has(overrideModel)
              ) {
                throw new Error(
                  `Model ${String(overrideModel)} is not available for ${agent.name}.`,
                );
              }
            }
            const model =
              (overrideModel as string | undefined) ??
              agent.model ??
              `${baseline.provider}/${baseline.model}`;
            const thinking =
              (overrideThinking as string | undefined) ?? agent.thinking ?? baseline.thinking;
            configuration.model = thinking ? `${model}:${thinking}` : model;
            // Explicit selectors start empty, including for reasoning-only agents.
            // Core intersects these with root/parent authorization afterwards.
            const requested = context.options.tools;
            const delegating =
              agent.delegates.length > 0 && context.capabilities.tools.includes("agent");
            if (delegating) await validateDelegation(agent);
            configuration.tools = [
              "!*",
              ...restrictAgentTools(agent.tools, requested, toolSelection),
              ...(delegating ? ["agent"] : []),
            ];
            configuration.skills = ["!*"];
            configuration.systemPromptAppend += `\n\nCustom subagent: ${agent.name}\n${agent.systemPrompt}`;
            if (delegating) {
              const delegates = await Promise.all(
                agent.delegates.map(async (delegate) => agentDraft(await readAgent(delegate))),
              );
              configuration.systemPromptAppend += `\n\nInside workflows you may delegate bounded subtasks to these saved specialists. Call agent({ prompt, label, axonAgent: "<name>" }) with all the context they need, then collect each child once with get_subagent_result:\n${delegates.map((delegate) => `- ${delegate.name}: ${delegate.description}`).join("\n")}`;
            }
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

  // Root authorization for nested delegation: present only when a saved agent declares
  // delegates. It is not declared to the model and refuses direct calls.
  if (runtimeReady) {
    let delegating: AgentDraft[] = [];
    try {
      delegating = (await availableAgents()).filter((agent) => agent.delegates.length > 0);
    } catch {
      delegating = [];
    }
    if (delegating.length > 0) {
      pi.registerTool({
        name: "agent",
        label: "Axon nested delegation",
        description:
          "Capability marker that lets saved Axon specialists with delegates start nested children inside workflows. It cannot be called from the main conversation.",
        parameters: { type: "object", properties: {}, additionalProperties: true } as Parameters<
          ExtensionAPI["registerTool"]
        >[0]["parameters"],
        exposure: "deferred",
        async execute() {
          throw new Error(
            "Nested delegation is available only to saved specialists inside workflows.",
          );
        },
      });
    }
  }

  pi.on("session_start", (_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId();
    if (ctx.hasUI) SESSION_UI.set(sessionId, ctx.ui);
    if (runtimeReady) return;
    if (ctx.hasUI) ctx.ui.notify(SETUP_WARNING, "warning");
    else process.stderr.write(`${SETUP_WARNING}\n`);
  });
  pi.on("session_shutdown", () => {
    if (sessionId !== undefined) SESSION_UI.delete(sessionId);
    runtimeReady = false;
    unsubscribe();
  });
  pi.on("tool_call", (event) => {
    if (
      !runtimeReady &&
      (event.toolName === "custom_subagent" ||
        event.toolName === "workflow" ||
        event.toolName === "subagents_run" ||
        event.toolName === "workflow_resume" ||
        event.toolName === "workflow_retry" ||
        event.toolName === "subagents_retry")
    ) {
      return { block: true, reason: SETUP_WARNING };
    }
    return undefined;
  });
}
