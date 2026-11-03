import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, open, readdir, rename, rm, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  getAgentDir,
  parseFrontmatter,
} from "@earendil-works/pi-coding-agent";

const NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const DEFAULT_MODEL = "Use the current Pi / subagent default";
const READ_ONLY_TOOLS = "Read-only: read, grep, find, ls";
const CODING_TOOLS = "Coding: read, write, edit, bash, grep, find, ls";
const NO_TOOLS = "No tools: reasoning only";
const DEFAULT_THINKING = "Use Pi / subagent default";
const MAX_AGENT_FILE_BYTES = 128 * 1024;
const SETUP_WARNING =
  "Axon could not initialize protected subagents. Run axon setup pi --sync-packages, then /reload before delegating.";

type RequiredChildRegistration = { dispose(): void };
type RegisterRequiredChildExtensions = (input: {
  sessionId: string;
  extensions: { id: string; path: string }[];
  requireForAllRunners: boolean;
}) => RequiredChildRegistration;

interface AgentFrontmatter extends Record<string, unknown> {
  description?: unknown;
  model?: unknown;
  tools?: unknown;
  thinking?: unknown;
}

interface AgentDraft {
  readonly name: string;
  readonly description: string;
  readonly systemPrompt: string;
  readonly model: string | undefined;
  readonly tools: readonly string[];
  readonly thinking: string | undefined;
  readonly frontmatter: AgentFrontmatter | undefined;
}

interface SavedAgent {
  readonly name: string;
  readonly path: string;
  readonly content: string;
  readonly info: Stats;
}

type AgentAction = "create" | "edit" | "remove";

class AgentManagementError extends Error {}

function isAgentName(name: string): boolean {
  return name.length <= 64 && NAME_PATTERN.test(name);
}

function isFileSystemError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function agentDirectory(create = false): Promise<string> {
  const directory = join(getAgentDir(), "agents");
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (process.getuid && info.uid !== process.getuid())
  ) {
    throw new AgentManagementError(
      "The custom agent directory must be a directory you own, not a symlink.",
    );
  }
  return directory;
}

function serializeAgent(draft: AgentDraft): string {
  const frontmatter: AgentFrontmatter = {
    advertise: true,
    systemPromptMode: "append",
    inheritProjectContext: true,
    inheritSkills: false,
    // Detached children load the provider's lifecycle hooks and ambient extensions.
    async: true,
    ...draft.frontmatter,
    name: draft.name,
    description: draft.description,
    tools: draft.tools.join(", "),
    acceptanceRole: draft.tools.includes("write") ? "writer" : "read-only",
  };
  if (draft.model) frontmatter.model = draft.model;
  else delete frontmatter.model;
  if (draft.thinking) frontmatter.thinking = draft.thinking;
  else delete frontmatter.thinking;

  // pi-subagents uses a restricted frontmatter reader, not a full YAML parser.
  // It silently ignores quoted keys, so validate keys and write them unquoted.
  const fields = Object.entries(frontmatter).map(([key, value]) => {
    if (!/^[A-Za-z_][\w-]*$/.test(key)) {
      throw new AgentManagementError(
        "Agent metadata keys must start with a letter or underscore and contain only letters, digits, underscores or hyphens.",
      );
    }
    return `${key}: ${JSON.stringify(value)}`;
  });
  return `---\n${fields.join("\n")}\n---\n\n${draft.systemPrompt}\n`;
}

async function readAgent(name: string): Promise<SavedAgent> {
  if (!isAgentName(name)) {
    throw new AgentManagementError("Choose a valid personal agent name, not a file path.");
  }
  const directory = await agentDirectory();
  const path = join(directory, `${name}.md`);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > MAX_AGENT_FILE_BYTES ||
      (process.getuid && info.uid !== process.getuid())
    ) {
      throw new AgentManagementError(
        "Only regular personal agent files you own, without hard links and at most 128 KiB, can be managed.",
      );
    }
    const content = await handle.readFile("utf8");
    if (Buffer.byteLength(content, "utf8") > MAX_AGENT_FILE_BYTES) {
      throw new AgentManagementError("The personal agent file exceeds 128 KiB.");
    }
    return { name, path, content, info };
  } finally {
    await handle.close();
  }
}

async function assertAgentUnchanged(existing: SavedAgent): Promise<void> {
  const current = await readAgent(existing.name);
  if (
    current.info.dev !== existing.info.dev ||
    current.info.ino !== existing.info.ino ||
    current.info.mtimeMs !== existing.info.mtimeMs ||
    current.info.ctimeMs !== existing.info.ctimeMs ||
    current.content !== existing.content
  ) {
    throw new AgentManagementError(
      "This agent changed while the dialog was open. Nothing was changed; reopen /custom-agent to use the latest version.",
    );
  }
}

async function saveAgent(draft: AgentDraft, existing?: SavedAgent): Promise<string> {
  return writeAgentFile(draft.name, serializeAgent(draft), existing);
}

async function writeAgentFile(
  name: string,
  content: string,
  existing?: SavedAgent,
): Promise<string> {
  const directory = await agentDirectory(!existing);
  if (Buffer.byteLength(content, "utf8") > MAX_AGENT_FILE_BYTES) {
    throw new AgentManagementError("The personal agent definition must be at most 128 KiB.");
  }
  const destination = join(directory, `${name}.md`);
  const temporary = join(directory, `.${name}.${crypto.randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (existing) {
      await assertAgentUnchanged(existing);
      // Replace the complete definition atomically, never write through a file link.
      await rename(temporary, destination);
    } else {
      // Publish without replacing an existing file or symlink.
      await link(temporary, destination);
    }
  } finally {
    await rm(temporary, { force: true });
  }
  return destination;
}

async function repairQuotedAgentHeaders(): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(await agentDirectory());
  } catch (error) {
    if (isFileSystemError(error, "ENOENT")) return [];
    return [
      "Could not inspect personal agent definitions. Check Axon's Pi agents directory permissions.",
    ];
  }

  const warnings: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".md")) continue;
    const name = entry.slice(0, -3);
    if (!isAgentName(name)) continue;
    try {
      const existing = await readAgent(name);
      if (!/^---\r?\n/.test(existing.content)) continue;
      const headerEnd = existing.content.indexOf("\n---", 3);
      if (headerEnd === -1) continue;
      const header = existing.content.slice(0, headerEnd);
      const repairedHeader = header.replace(/^"([A-Za-z_][\w-]*)":/gm, "$1:");
      if (repairedHeader === header) continue;
      // Change only field-name quoting. Preserve every value and the prompt byte-for-byte.
      // Finish before session_start so pi-subagents snapshots the repaired definitions.
      await writeAgentFile(name, repairedHeader + existing.content.slice(headerEnd), existing);
    } catch {
      warnings.push(
        `Could not repair personal agent ${name}. Use /custom-agent edit ${name}, save it, then /reload.`,
      );
    }
  }
  return warnings;
}

async function selectAgent(
  initialName: string,
  action: "edit" | "remove",
  ctx: ExtensionCommandContext,
): Promise<SavedAgent | undefined> {
  let name: string | undefined = initialName;
  if (!name) {
    let names: string[];
    try {
      const directory = await agentDirectory();
      const entries = await readdir(directory, { withFileTypes: true });
      names = entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
        .map((entry) => entry.name.slice(0, -3))
        .filter(isAgentName)
        .sort();
    } catch (error) {
      if (!isFileSystemError(error, "ENOENT")) throw error;
      names = [];
    }
    if (names.length === 0) {
      ctx.ui.notify(
        "No personal custom agents found. Use /custom-agent create to add one.",
        "info",
      );
      return;
    }
    name = await ctx.ui.select(
      action === "edit" ? "Edit personal agent" : "Remove personal agent",
      names,
    );
  }
  if (name === undefined) return;
  return readAgent(name);
}

function agentDraft(existing: SavedAgent): AgentDraft {
  let frontmatter: AgentFrontmatter;
  let body: string;
  try {
    ({ frontmatter, body } = parseFrontmatter<AgentFrontmatter>(existing.content));
    if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) {
      throw new Error("Invalid agent metadata");
    }
  } catch {
    throw new AgentManagementError(
      "Could not parse this agent's YAML frontmatter. Correct the definition before editing it; removal is still available.",
    );
  }
  const rawTools = frontmatter.tools;
  let tools: string[];
  if (typeof rawTools === "string") {
    tools = rawTools
      .split(",")
      .map((tool) => tool.trim())
      .filter(Boolean);
  } else if (Array.isArray(rawTools) && rawTools.every((tool) => typeof tool === "string")) {
    tools = rawTools;
  } else if (rawTools == null) {
    tools = [];
  } else {
    throw new AgentManagementError("The agent's tools must be a comma-separated string or a list.");
  }
  return {
    name: existing.name,
    description: typeof frontmatter.description === "string" ? frontmatter.description : "",
    systemPrompt: body,
    model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
    tools,
    thinking: typeof frontmatter.thinking === "string" ? frontmatter.thinking : undefined,
    frontmatter,
  };
}

function currentOptionFirst(options: string[], current: string | undefined): string[] {
  if (!current) return options;
  return [current, ...options.filter((option) => option !== current)];
}

async function collectAgent(
  initialName: string,
  ctx: ExtensionCommandContext,
  existing?: AgentDraft,
): Promise<AgentDraft | undefined> {
  // Keep the name stable while editing so references from prompts and chains still work.
  const name = (
    existing?.name ||
    initialName ||
    (await ctx.ui.input("Agent name", "security-reviewer"))
  )?.trim();
  if (name === undefined) return;
  if (!isAgentName(name)) {
    ctx.ui.notify(
      "Use a lowercase name of at most 64 characters, starting with a letter; separate words with hyphens.",
      "warning",
    );
    return;
  }
  const description = (
    existing
      ? await ctx.ui.editor("When should Pi use this agent?", existing.description)
      : await ctx.ui.input("When should Pi use this agent?")
  )?.trim();
  if (description === undefined) return;
  if (!description || Buffer.byteLength(description, "utf8") > 512) {
    ctx.ui.notify("Enter a description between 1 and 512 UTF-8 bytes.", "warning");
    return;
  }
  const systemPrompt = (await ctx.ui.editor("Agent system prompt", existing?.systemPrompt))?.trim();
  if (systemPrompt === undefined) return;
  if (!systemPrompt || Buffer.byteLength(systemPrompt, "utf8") > 64 * 1024) {
    ctx.ui.notify("Enter a system prompt between 1 byte and 64 KiB.", "warning");
    return;
  }
  const availableModels =
    ctx.scopedModels.length > 0
      ? ctx.scopedModels.map((entry) => entry.model)
      : ctx.modelRegistry.getAvailable();
  const modelNames = [...new Set(availableModels.map((model) => `${model.provider}/${model.id}`))];
  const selectedModel = await ctx.ui.select(
    "Agent model",
    currentOptionFirst([DEFAULT_MODEL, ...modelNames], existing?.model),
  );
  if (selectedModel === undefined) return;
  const keepTools = existing ? `Keep current: ${existing.tools.join(", ") || "none"}` : undefined;
  const toolProfile = await ctx.ui.select(
    "Agent tool access",
    currentOptionFirst([READ_ONLY_TOOLS, CODING_TOOLS, NO_TOOLS], keepTools),
  );
  if (toolProfile === undefined) return;
  const thinking = await ctx.ui.select(
    "Thinking level",
    currentOptionFirst(
      [DEFAULT_THINKING, "off", "minimal", "low", "medium", "high", "xhigh"],
      existing?.thinking,
    ),
  );
  if (thinking === undefined) return;
  const tools =
    existing && toolProfile === keepTools
      ? existing.tools
      : toolProfile === CODING_TOOLS
        ? ["read", "write", "edit", "bash", "grep", "find", "ls"]
        : toolProfile === READ_ONLY_TOOLS
          ? ["read", "grep", "find", "ls"]
          : [];
  return {
    name,
    description,
    systemPrompt,
    model: selectedModel === DEFAULT_MODEL ? undefined : selectedModel,
    tools,
    thinking: thinking === DEFAULT_THINKING ? undefined : thinking,
    frontmatter: existing?.frontmatter,
  };
}

async function manageAgent(
  args: string,
  ctx: ExtensionCommandContext,
): Promise<string | undefined> {
  let action: AgentAction = "create";
  let name = args.trim();
  if (!name) {
    const choice = await ctx.ui.select("Custom agents", [
      "Create agent",
      "Edit existing agent",
      "Remove existing agent",
    ]);
    if (choice === undefined) return;
    if (choice === "Edit existing agent") action = "edit";
    else if (choice === "Remove existing agent") action = "remove";
  } else {
    const [command, ...rest] = name.split(/\s+/);
    if (
      command === "create" ||
      command === "edit" ||
      command === "remove" ||
      command === "delete"
    ) {
      action = command === "delete" ? "remove" : command;
      name = rest.join(" ");
    }
  }

  const existing = action === "create" ? undefined : await selectAgent(name, action, ctx);
  if (action !== "create" && !existing) return;
  if (action === "remove" && existing) {
    const confirmed = await ctx.ui.confirm(
      `Remove ${existing.name}?`,
      [
        `Permanently delete this personal definition: ${existing.path}`,
        "This cannot be undone. Builtin, package and project agents are not deleted; a same-name definition in another scope may still be available.",
      ].join("\n"),
    );
    if (!confirmed) return;
    await assertAgentUnchanged(existing);
    await unlink(existing.path);
    ctx.ui.notify(`Removed personal agent ${existing.name}. Reloading agents.`, "info");
    return existing.path;
  }

  const draft = await collectAgent(name, ctx, existing ? agentDraft(existing) : undefined);
  if (!draft) return;
  const confirmed = await ctx.ui.confirm(
    `${existing ? "Update" : "Create"} ${draft.name}?`,
    [
      draft.description,
      `Model: ${draft.model ?? DEFAULT_MODEL}`,
      `Tools: ${draft.tools.join(", ") || "none"}`,
      `Thinking: ${draft.thinking ?? DEFAULT_THINKING}`,
      `Save to: ${join(getAgentDir(), "agents", `${draft.name}.md`)}`,
      "This personal definition overrides a same-name builtin. A project definition or settings override may take precedence.",
    ].join("\n"),
  );
  if (!confirmed) return;
  const savedPath = await saveAgent(draft, existing);
  ctx.ui.notify(
    `${existing ? "Updated" : "Created"} ${draft.name} at ${savedPath}. Reloading agents. Ask Pi: Use ${draft.name} to <task>.`,
    "info",
  );
  return savedPath;
}

export default async function customAgents(pi: ExtensionAPI): Promise<void> {
  const repairWarnings = await repairQuotedAgentHeaders();
  let registration: RequiredChildRegistration | undefined;
  let protectedSubagentsReady = false;
  let managingAgent = false;

  pi.on("session_start", async (_event, ctx) => {
    protectedSubagentsReady = false;
    registration?.dispose();
    registration = undefined;
    for (const warning of repairWarnings) {
      if (ctx.hasUI) ctx.ui.notify(warning, "warning");
      else process.stderr.write(`${warning}\n`);
    }
    try {
      // Resolve against Axon's managed installation, not the current project's packages
      // or the embedded asset's content-addressed location. No build-time dependency is needed.
      const managedRequire = createRequire(join(getAgentDir(), "npm", "package.json"));
      const apiPath = managedRequire.resolve("pi-subagents/required-child-extensions");
      const api: { registerRequiredChildExtensions?: unknown } = await import(
        pathToFileURL(apiPath).href
      );
      if (typeof api.registerRequiredChildExtensions !== "function") {
        throw new Error("Required child extension API is unavailable");
      }
      const register = api.registerRequiredChildExtensions as RegisterRequiredChildExtensions;
      registration = register({
        sessionId: ctx.sessionManager.getSessionId(),
        extensions: [
          {
            id: "axon-core",
            path: join(dirname(fileURLToPath(import.meta.url)), "axon.ts"),
          },
          {
            id: "axon-litellm-provider",
            path: join(dirname(fileURLToPath(import.meta.url)), "subagent-provider.ts"),
          },
          {
            id: "axon-terminal-permissions",
            path: join(dirname(fileURLToPath(import.meta.url)), "terminal-permissions.mjs"),
          },
        ],
        // External runners cannot load Axon's mandatory guards. Refuse rather than bypass them.
        requireForAllRunners: true,
      });
      protectedSubagentsReady = true;
    } catch {
      if (ctx.hasUI) ctx.ui.notify(SETUP_WARNING, "warning");
      else process.stderr.write(`${SETUP_WARNING}\n`);
    }
  });

  pi.on("session_shutdown", () => {
    protectedSubagentsReady = false;
    registration?.dispose();
    registration = undefined;
  });

  pi.on("tool_call", (event) => {
    if (event.toolName === "subagent" && !protectedSubagentsReady) {
      return { block: true, reason: SETUP_WARNING };
    }
    return undefined;
  });

  pi.registerCommand("custom-agent", {
    description: "Create, edit or remove personal custom subagents (/custom-agent)",
    handler: async (args, ctx) => {
      if (args.trim() === "help" || args.trim() === "--help") {
        ctx.ui.notify(
          "Use /custom-agent for the Create / Edit / Remove menu, /custom-agent create [name], /custom-agent edit [name], or /custom-agent remove [name]. /custom-agent [name] still creates an agent. Only personal definitions under Axon's Pi agents directory are managed; they are shared across projects. Ask Pi: Use <name> to <task>.",
          "info",
        );
        return;
      }
      if (!ctx.hasUI) {
        ctx.ui.notify("Manage custom agents in an interactive Axon Pi session.", "warning");
        return;
      }
      if (!protectedSubagentsReady) {
        ctx.ui.notify(SETUP_WARNING, "warning");
        return;
      }
      if (managingAgent) return;
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify("Wait for the current turn to finish, then run /custom-agent.", "warning");
        return;
      }
      managingAgent = true;
      let changedPath: string;
      try {
        const path = await manageAgent(args, ctx);
        if (!path) return;
        changedPath = path;
      } catch (error) {
        const message =
          error instanceof AgentManagementError
            ? error.message
            : isFileSystemError(error, "EEXIST")
              ? "An agent with that name already exists. Use /custom-agent edit <name> or choose another name. Nothing was overwritten."
              : isFileSystemError(error, "ENOENT")
                ? "The selected personal agent no longer exists. Run /custom-agent again."
                : "Could not manage the custom agent. Check permissions on Axon's Pi agents directory and try again.";
        ctx.ui.notify(message, "error");
        return;
      } finally {
        managingAgent = false;
      }

      // pi-subagents snapshots advertised agent files at start/reload, not on each turn.
      // Reload invalidates ctx and pi, even if it fails after replacing the session.
      // Keep it outside management's catch so no error path reuses the stale context.
      try {
        await ctx.reload();
      } catch {
        process.stderr.write(
          `Changes to the personal agent at ${changedPath} are already applied. Run /reload to refresh Pi; automatic reload failed.\n`,
        );
      }
    },
  });
}
