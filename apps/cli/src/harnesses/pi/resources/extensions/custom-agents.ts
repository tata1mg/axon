import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, open, readdir, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  getAgentDir,
  getPackageDir,
  parseFrontmatter,
} from "@earendil-works/pi-coding-agent";

const NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const DEFAULT_MODEL = "Use the current Pi model";
const READ_ONLY_TOOLS = "Read-only: read, grep, find, ls";
const READ_WRITE_TOOLS = "Read + writing: read, write, edit, bash, grep, find, ls";
const DEFAULT_THINKING = "Use the current Pi thinking level";
const NO_DELEGATION = "No nested delegation";
const CHOOSE_DELEGATES = "Choose agents it may delegate to";
const MAX_AGENT_FILE_BYTES = 128 * 1024;
export type DefinitionKind = "agents" | "custom-workflows";

interface AgentFrontmatter extends Record<string, unknown> {
  description?: unknown;
  model?: unknown;
  tools?: unknown;
  thinking?: unknown;
  delegates?: unknown;
}

/** Nested-delegation controls are granted only through `delegates`, never a saved tool name. */
export const NESTED_AGENT_TOOLS: readonly string[] = Object.freeze([
  "agent",
  "get_subagent_result",
  "steer_subagent",
]);
export const MAX_DELEGATION_DEPTH = 3;

export interface AgentDraft {
  readonly name: string;
  readonly description: string;
  readonly systemPrompt: string;
  readonly model: string | undefined;
  readonly tools: readonly string[];
  readonly thinking: string | undefined;
  /** Saved specialists this agent may launch as nested children inside workflows. */
  readonly delegates: readonly string[];
  readonly frontmatter: AgentFrontmatter | undefined;
}

export interface SavedAgent {
  readonly kind: DefinitionKind;
  readonly name: string;
  readonly path: string;
  readonly content: string;
  readonly info: Stats;
}

type AgentAction = "create" | "edit" | "remove";

export class AgentManagementError extends Error {}

export function isAgentName(name: string): boolean {
  return name.length <= 64 && NAME_PATTERN.test(name);
}

export function isFileSystemError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function agentDirectory(create = false, kind: DefinitionKind = "agents"): Promise<string> {
  const directory = join(getAgentDir(), kind);
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (process.getuid && info.uid !== process.getuid())
  ) {
    throw new AgentManagementError(
      "The custom definition directory must be a directory you own, not a symlink.",
    );
  }
  return directory;
}

function serializeAgent(draft: AgentDraft): string {
  const frontmatter: AgentFrontmatter = {
    ...draft.frontmatter,
    name: draft.name,
    description: draft.description,
    tools: draft.tools.join(", "),
  };
  if (draft.model) frontmatter.model = draft.model;
  else delete frontmatter.model;
  if (draft.thinking) frontmatter.thinking = draft.thinking;
  else delete frontmatter.thinking;
  if (draft.delegates.length > 0) frontmatter.delegates = draft.delegates.join(", ");
  else delete frontmatter.delegates;

  // Retired runner settings have no meaning in Axon's workflow preparation hook.
  for (const key of [
    "advertise",
    "async",
    "acceptanceRole",
    "systemPromptMode",
    "inheritProjectContext",
    "inheritSkills",
  ]) {
    delete frontmatter[key];
  }
  // Keep plain YAML keys and JSON-escaped values for interoperable definitions.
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

export async function readAgent(
  name: string,
  kind: DefinitionKind = "agents",
): Promise<SavedAgent> {
  if (!isAgentName(name)) {
    throw new AgentManagementError("Choose a valid definition name, not a file path.");
  }
  const directory = await agentDirectory(false, kind);
  const path = join(directory, `${name}.${kind === "agents" ? "md" : "json"}`);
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
        "Only regular definition files you own, without hard links and at most 128 KiB, can be managed.",
      );
    }
    const content = new TextDecoder("utf-8", { fatal: true }).decode(await handle.readFile());
    if (Buffer.byteLength(content, "utf8") > MAX_AGENT_FILE_BYTES) {
      throw new AgentManagementError("The definition file exceeds 128 KiB.");
    }
    return { kind, name, path, content, info };
  } finally {
    await handle.close();
  }
}

export async function assertAgentUnchanged(existing: SavedAgent): Promise<void> {
  const current = await readAgent(existing.name, existing.kind);
  if (
    current.info.dev !== existing.info.dev ||
    current.info.ino !== existing.info.ino ||
    current.info.mtimeMs !== existing.info.mtimeMs ||
    current.info.ctimeMs !== existing.info.ctimeMs ||
    current.content !== existing.content
  ) {
    throw new AgentManagementError(
      "This definition changed while the dialog was open. Nothing was changed; reopen the dialog to use the latest version.",
    );
  }
}

async function saveAgent(draft: AgentDraft, existing?: SavedAgent): Promise<string> {
  return writeAgentFile(draft.name, serializeAgent(draft), existing);
}

export async function writeAgentFile(
  name: string,
  content: string,
  existing?: SavedAgent,
  kind: DefinitionKind = "agents",
): Promise<string> {
  if (!isAgentName(name) || (existing && (existing.name !== name || existing.kind !== kind))) {
    throw new AgentManagementError("Invalid definition name or scope.");
  }
  const directory = await agentDirectory(!existing, kind);
  if (Buffer.byteLength(content, "utf8") > MAX_AGENT_FILE_BYTES) {
    throw new AgentManagementError("The definition must be at most 128 KiB.");
  }
  const destination = join(directory, `${name}.${kind === "agents" ? "md" : "json"}`);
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

export async function listDefinitions(kind: DefinitionKind = "agents"): Promise<string[]> {
  try {
    const entries = await readdir(await agentDirectory(false, kind), { withFileTypes: true });
    const suffix = kind === "agents" ? ".md" : ".json";
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
      .map((entry) => entry.name.slice(0, -suffix.length))
      .filter(isAgentName)
      .sort();
  } catch (error) {
    if (isFileSystemError(error, "ENOENT")) return [];
    throw error;
  }
}

export async function availableAgents(onInvalid?: (name: string) => void): Promise<AgentDraft[]> {
  const agents = await Promise.all(
    (await listDefinitions()).map(async (name) => {
      try {
        return agentDraft(await readAgent(name));
      } catch {
        // One broken personal definition must not disable all other agents or chat.
        onInvalid?.(name);
        return undefined;
      }
    }),
  );
  return agents.filter((agent): agent is AgentDraft => agent !== undefined);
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

export function agentDraft(existing: SavedAgent): AgentDraft {
  let frontmatter: AgentFrontmatter;
  let body: string;
  try {
    if (!/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(existing.content)) {
      throw new Error("YAML frontmatter is required");
    }
    ({ frontmatter, body } = parseFrontmatter<AgentFrontmatter>(existing.content));
    if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) {
      throw new Error("Invalid agent metadata");
    }
  } catch {
    throw new AgentManagementError(
      "Could not parse this agent's YAML frontmatter. Correct the definition before editing it; removal is still available.",
    );
  }
  for (const field of ["description", "model", "thinking"] as const) {
    if (frontmatter[field] !== undefined && typeof frontmatter[field] !== "string") {
      throw new AgentManagementError(`Agent ${existing.name} has a non-string ${field}.`);
    }
  }
  if (
    typeof frontmatter.description !== "string" ||
    !frontmatter.description.trim() ||
    Buffer.byteLength(frontmatter.description, "utf8") > 512
  ) {
    throw new AgentManagementError(
      `Agent ${existing.name} requires a description of 1–512 UTF-8 bytes.`,
    );
  }
  if (frontmatter.model !== undefined && !(frontmatter.model as string).trim()) {
    throw new AgentManagementError(`Agent ${existing.name} has an empty model.`);
  }
  const nameList = (value: unknown, field: string): string[] => {
    if (typeof value === "string") {
      return value
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
    }
    if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value;
    if (value === undefined) return [];
    throw new AgentManagementError(
      `The agent's ${field} must be a comma-separated string or a list.`,
    );
  };
  const tools = nameList(frontmatter.tools, "tools");
  const delegates = [...new Set(nameList(frontmatter.delegates, "delegates"))];
  if (tools.some((tool) => NESTED_AGENT_TOOLS.includes(tool))) {
    throw new AgentManagementError(
      `Agent ${existing.name} lists a nested-delegation control as a tool. Use delegates: [agent-names] instead.`,
    );
  }
  if (delegates.some((delegate) => !isAgentName(delegate) || delegate === existing.name)) {
    throw new AgentManagementError(
      `Agent ${existing.name} must list other saved agent names as delegates.`,
    );
  }
  if (!body.trim() || Buffer.byteLength(body, "utf8") > 64 * 1024) {
    throw new AgentManagementError(
      `Agent ${existing.name} requires instructions between 1 byte and 64 KiB.`,
    );
  }
  if (tools.some((tool) => !/^[A-Za-z][A-Za-z0-9_-]*$/.test(tool))) {
    throw new AgentManagementError(
      `Agent ${existing.name} must list exact tool names, not selectors.`,
    );
  }
  if (
    frontmatter.thinking != null &&
    !["off", "minimal", "low", "medium", "high", "xhigh"].includes(String(frontmatter.thinking))
  ) {
    throw new AgentManagementError(`Agent ${existing.name} has an invalid thinking level.`);
  }
  return {
    name: existing.name,
    description: typeof frontmatter.description === "string" ? frontmatter.description : "",
    systemPrompt: body,
    model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
    tools,
    thinking: typeof frontmatter.thinking === "string" ? frontmatter.thinking : undefined,
    delegates,
    frontmatter,
  };
}

function referencesDefinition(value: unknown, key: string, name: string): boolean {
  if (Array.isArray(value)) return value.some((entry) => referencesDefinition(entry, key, name));
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([field, entry]) => (field === key && entry === name) || referencesDefinition(entry, key, name),
  );
}

/** Saved workflows and agents that would break if this definition were removed. */
export async function definitionReferences(
  name: string,
  kind: DefinitionKind,
): Promise<{ readonly workflows: string[]; readonly agents: string[] }> {
  const workflows: string[] = [];
  for (const workflow of await listDefinitions("custom-workflows")) {
    if (kind === "custom-workflows" && workflow === name) continue;
    try {
      const content: unknown = JSON.parse((await readAgent(workflow, "custom-workflows")).content);
      if (referencesDefinition(content, kind === "agents" ? "agent" : "workflow", name)) {
        workflows.push(workflow);
      }
    } catch {
      // Malformed workflows are reported by their own validation.
    }
  }
  const agents =
    kind === "agents"
      ? (await availableAgents())
          .filter((agent) => agent.delegates.includes(name))
          .map((agent) => agent.name)
      : [];
  return { workflows, agents };
}

/**
 * Delegation must form an acyclic graph of valid saved agents, at most MAX_DELEGATION_DEPTH
 * levels below `root`, so nesting stays bounded before any child launches.
 */
export async function validateDelegation(root: AgentDraft): Promise<void> {
  const visit = async (agent: AgentDraft, path: readonly string[]): Promise<void> => {
    for (const delegate of agent.delegates) {
      if (path.includes(delegate)) {
        throw new AgentManagementError(`Delegation cycle: ${[...path, delegate].join(" -> ")}.`);
      }
      if (path.length >= MAX_DELEGATION_DEPTH) {
        throw new AgentManagementError(
          `Delegation from ${root.name} exceeds ${MAX_DELEGATION_DEPTH} nested levels.`,
        );
      }
      let child: AgentDraft;
      try {
        child = agentDraft(await readAgent(delegate));
      } catch {
        throw new AgentManagementError(
          `Delegate ${delegate} of ${agent.name} is missing or invalid.`,
        );
      }
      await visit(child, [...path, delegate]);
    }
  };
  await visit(root, [root.name]);
}

function currentOptionFirst(options: string[], current: string | undefined): string[] {
  if (!current) return options;
  return [current, ...options.filter((option) => option !== current)];
}

export const AGENT_INSTRUCTION_TEMPLATE = `## Purpose
Describe the specialist's goal.

## When to use
Describe the work this specialist should receive.

## Inputs
The delegated task, relevant paths, and explicitly supplied context.

## Steps
1. Inspect the relevant inputs using only permitted tools.
2. Complete the delegated task and verify the outcome.

## Output requirements
Report results with evidence, relevant locations, and limitations.

## Constraints
Stay within the delegated task and permitted tools. Do not assume the parent conversation is available.

## Failure handling
Report missing context or blocked access; never claim incomplete work succeeded.`;

/** RPC clients may omit editor prefills or require a nonempty answer for text fields. */
export async function chooseDefinitionValue(
  ctx: ExtensionCommandContext,
  title: string,
  fallback: { label: string; value: string },
  enter: () => Promise<string | undefined>,
): Promise<string | undefined> {
  if (ctx.mode !== "rpc") return enter();
  const custom = "Enter text";
  const choice = await ctx.ui.select(title, [fallback.label, custom]);
  if (choice === fallback.label) return fallback.value;
  if (choice === custom) return enter();
  return undefined;
}

export function editDefinitionText(
  ctx: ExtensionCommandContext,
  title: string,
  prefill?: string,
): Promise<string | undefined> {
  const enter = () => ctx.ui.editor(title, prefill);
  if (!prefill) return enter();
  return chooseDefinitionValue(
    ctx,
    `${title}\n\nCurrent or suggested text:\n${prefill}`,
    { label: "Use text shown above", value: prefill },
    enter,
  );
}

async function collectAgent(
  initialName: string,
  ctx: ExtensionCommandContext,
  existing?: AgentDraft,
): Promise<AgentDraft | undefined> {
  // Keep the name stable while editing so saved workflow references still work.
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
      ? await editDefinitionText(ctx, "When should Pi use this agent?", existing.description)
      : await ctx.ui.input("When should Pi use this agent?")
  )?.trim();
  if (description === undefined) return;
  if (!description || Buffer.byteLength(description, "utf8") > 512) {
    ctx.ui.notify("Enter a description between 1 and 512 UTF-8 bytes.", "warning");
    return;
  }
  const systemPrompt = (
    await editDefinitionText(
      ctx,
      "Agent system prompt",
      existing?.systemPrompt ?? AGENT_INSTRUCTION_TEMPLATE,
    )
  )?.trim();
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
  const currentToolProfile = existing
    ? existing.tools.some((tool) => ["write", "edit", "bash", "powershell"].includes(tool))
      ? READ_WRITE_TOOLS
      : READ_ONLY_TOOLS
    : undefined;
  const toolProfile = await ctx.ui.select(
    "Agent tool access",
    currentOptionFirst([READ_ONLY_TOOLS, READ_WRITE_TOOLS], currentToolProfile),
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
    toolProfile === READ_WRITE_TOOLS
      ? ["read", "write", "edit", "bash", "grep", "find", "ls"]
      : ["read", "grep", "find", "ls"];
  const keepDelegates = existing?.delegates.length
    ? `Keep current delegates: ${existing.delegates.join(", ")}`
    : undefined;
  const delegation = await ctx.ui.select("Nested delegation (inside workflows only)", [
    ...(keepDelegates ? [keepDelegates] : []),
    NO_DELEGATION,
    CHOOSE_DELEGATES,
  ]);
  if (delegation === undefined) return;
  let delegates: readonly string[] = [];
  if (delegation === keepDelegates && existing) delegates = existing.delegates;
  else if (delegation === CHOOSE_DELEGATES) {
    const others = (await availableAgents())
      .map((agent) => agent.name)
      .filter((other) => other !== name);
    if (others.length === 0) {
      ctx.ui.notify("Create another custom agent before choosing delegates.", "warning");
      return;
    }
    const entered = await ctx.ui.input(`Delegates (comma-separated): ${others.join(", ")}`);
    if (entered === undefined) return;
    delegates = [
      ...new Set(
        entered
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      ),
    ];
    const unknown = delegates.filter((delegate) => !others.includes(delegate));
    if (delegates.length === 0 || unknown.length > 0) {
      ctx.ui.notify(
        `Choose existing agents other than ${name}. Unknown: ${unknown.join(", ") || "none"}.`,
        "warning",
      );
      return;
    }
  }
  return {
    name,
    description,
    systemPrompt,
    model: selectedModel === DEFAULT_MODEL ? undefined : selectedModel,
    tools,
    thinking: thinking === DEFAULT_THINKING ? undefined : thinking,
    delegates,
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
    const references = await definitionReferences(existing.name, "agents");
    const confirmed = await ctx.ui.confirm(
      `Remove ${existing.name}?`,
      [
        `Permanently delete this personal definition: ${existing.path}`,
        "This cannot be undone.",
        references.workflows.length > 0
          ? `These workflows will fail validation until you update them or recreate the agent: ${references.workflows.join(", ")}`
          : "No saved workflow references this agent.",
        ...(references.agents.length > 0
          ? [
              `These agents delegate to it and will fail delegation checks: ${references.agents.join(", ")}`,
            ]
          : []),
      ].join("\n"),
    );
    if (!confirmed) return;
    await assertAgentUnchanged(existing);
    await unlink(existing.path);
    ctx.ui.notify(`Removed personal agent ${existing.name}.`, "info");
    return existing.path;
  }

  const draft = await collectAgent(name, ctx, existing ? agentDraft(existing) : undefined);
  if (!draft) return;
  // The new definition is checked as saved, including cycles through agents that delegate back.
  await validateDelegation(draft);
  const confirmed = await ctx.ui.confirm(
    `${existing ? "Update" : "Create"} ${draft.name}?`,
    [
      draft.description,
      `Model: ${draft.model ?? DEFAULT_MODEL}`,
      `Tools: ${draft.tools.join(", ") || "none"}`,
      `Thinking: ${draft.thinking ?? DEFAULT_THINKING}`,
      `Delegates (inside workflows): ${draft.delegates.join(", ") || "none"}`,
      `Save to: ${join(getAgentDir(), "agents", `${draft.name}.md`)}`,
      "This personal agent is available across projects and in /custom-workflow.",
    ].join("\n"),
  );
  if (!confirmed) return;
  const savedPath = await saveAgent(draft, existing);
  ctx.ui.notify(
    `${existing ? "Updated" : "Created"} ${draft.name} at ${savedPath}. Use /custom-workflow to add it to a workflow, or ask Pi: Use ${draft.name} to <task>.${draft.delegates.length > 0 ? " Run /reload once if this is your first agent with delegates." : ""}`,
    "info",
  );
  return savedPath;
}

export async function requestAgentRun(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(args.trim());
  if (!match?.[1]) throw new AgentManagementError("Use /custom-agent run <name> [task].");
  const agent = agentDraft(await readAgent(match[1]));
  let ready = false;
  pi.events.emit("axon:workflow-runtime-status", {
    sessionId: ctx.sessionManager.getSessionId(),
    respond: (value: boolean) => {
      ready = value;
    },
  });
  if (!ready) {
    throw new AgentManagementError(
      "Protected runtime unavailable. Run axon setup pi --sync-packages, then /reload.",
    );
  }
  const task = match[2] ?? (await ctx.ui.editor(`Task for ${agent.name}`));
  if (task === undefined) return;
  if (!task.trim() || Buffer.byteLength(task, "utf8") > 64 * 1024) {
    throw new AgentManagementError("Enter a run task between 1 byte and 64 KiB.");
  }
  if (
    !(await ctx.ui.confirm(
      `Run ${agent.name}?`,
      [
        agent.description,
        `Model: ${agent.model ?? DEFAULT_MODEL}; thinking: ${agent.thinking ?? DEFAULT_THINKING}`,
        `Tools: ${agent.tools.join(", ") || "none"}`,
        `Working directory: ${ctx.cwd}`,
        `Task: ${task}`,
      ].join("\n"),
    ))
  )
    return;
  pi.sendUserMessage(
    `Delegate this task using subagents_run with exactly these arguments. Do not imitate the saved agent or execute its task in the parent conversation:\n${JSON.stringify({ axonAgent: agent.name, prompt: task, label: agent.name, mode: "background" })}`,
  );
}

export async function registerDefinitionShortcuts(
  pi: ExtensionAPI,
  kind: DefinitionKind,
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>,
  validate: (saved: SavedAgent) => unknown,
): Promise<void> {
  // Snapshot at extension load: additions/removals require /reload. The SDK's
  // command inventory is only bound at session_start, so publish after checking
  // that inventory, before the interactive command menu is built.
  const candidates: string[] = [];
  let duplicates: Set<string>;
  try {
    duplicates = new Set(await listDefinitions(kind === "agents" ? "custom-workflows" : "agents"));
    for (const name of await listDefinitions(kind)) {
      try {
        validate(await readAgent(name, kind));
        if (!duplicates.has(name)) candidates.push(name);
      } catch {
        /* Invalid definitions remain manageable through explicit commands. */
      }
    }
  } catch {
    return;
  }
  const { BUILTIN_SLASH_COMMANDS } = (await import(
    pathToFileURL(join(getPackageDir(), "dist/core/slash-commands.js")).href
  )) as { BUILTIN_SLASH_COMMANDS: { name: string }[] };
  pi.on("session_start", () => {
    const reserved = new Set([
      ...BUILTIN_SLASH_COMMANDS.map((command) => command.name),
      ...pi.getCommands().flatMap((command) => [command.name, command.name.replace(/^skill:/, "")]),
    ]);
    for (const name of candidates) {
      if (!reserved.has(name)) {
        pi.registerCommand(name, {
          description: `Run saved ${kind === "agents" ? "agent" : "workflow"} ${name}`,
          handler: (args, ctx) => handler(`run ${name}${args ? ` ${args}` : ""}`, ctx),
        });
      }
    }
  });
}

export default async function customAgents(pi: ExtensionAPI): Promise<void> {
  let managingAgent = false;

  pi.on("before_agent_start", async (event, ctx) => {
    let agents: AgentDraft[];
    try {
      agents = await availableAgents((name) => {
        ctx.ui.notify(
          `Skipping invalid custom agent ${name}. Edit or remove it with /custom-agent.`,
          "warning",
        );
      });
    } catch {
      ctx.ui.notify(
        "Could not read custom agents. Check your personal agents directory permissions.",
        "warning",
      );
      return;
    }
    if (agents.length === 0) return;
    return {
      systemPrompt: `${event.systemPrompt}\n\nAxon personal custom agents:\n${agents.map((agent) => `- ${agent.name}: ${agent.description}`).join("\n")}\nDelegate with the workflow tool: agent(task, { axonAgent: "<name>" }). The Axon preparation hook applies that agent's system prompt, model and tool ceiling. Never imitate an agent in the parent conversation. Use /custom-agent to manage definitions and /custom-workflow to compose them.`,
    };
  });

  const handler = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    if (args.trim() === "help" || args.trim() === "--help") {
      ctx.ui.notify(
        "Use /custom-agent for the Create / Edit / Remove menu, /custom-agent list, /custom-agent create [name], /custom-agent edit [name], /custom-agent remove [name], or /custom-agent run <name> [task]. Definitions are shared across projects. Use /custom-workflow to compose agents.",
        "info",
      );
      return;
    }
    if (!ctx.hasUI) {
      ctx.ui.notify("Manage custom agents in an interactive Axon Pi session.", "warning");
      return;
    }
    if (managingAgent) return;
    if (!ctx.isIdle() || ctx.hasPendingMessages()) {
      ctx.ui.notify("Wait for the current turn to finish, then run /custom-agent.", "warning");
      return;
    }
    managingAgent = true;
    try {
      if (args.trim() === "list") {
        const agents = await availableAgents();
        ctx.ui.notify(
          agents.map((agent) => `${agent.name}: ${agent.description}`).join("\n") ||
            "No custom agents yet. Use /custom-agent create.",
          "info",
        );
        return;
      }
      if (/^run(?:\s|$)/.test(args.trim())) {
        await requestAgentRun(pi, args.trim().slice(3).trim(), ctx);
      } else {
        await manageAgent(args, ctx);
      }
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
    // Definitions are read at preparation time; saving never tears down the session.
  };
  pi.registerCommand("custom-agent", {
    description: "Create, list, edit, remove or run personal custom agents",
    handler,
  });
  await registerDefinitionShortcuts(pi, "agents", handler, agentDraft);
}
