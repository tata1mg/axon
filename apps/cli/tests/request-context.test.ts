import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, VERSION } from "@earendil-works/pi-coding-agent";

import requestContext, {
  buildRequestContext,
  inheritedTrace,
  PARENT_OBSERVATION_ID_ENV,
  REQUEST_CONTEXT_CHANNEL,
  type RequestContext,
  repoFromRemote,
  TRACE_ID_ENV,
  ticketFromBranch,
} from "../src/harnesses/pi/resources/extensions/request-context.ts";
import { normalizeWorkflowName } from "../src/harnesses/pi/telemetry/src/environment.ts";
import {
  type AgentIds,
  type SpanIds,
  TRACE_CONTEXT_CHANNEL,
  type TraceContextAccessor,
} from "../src/harnesses/pi/telemetry/src/trace-context.ts";

const environmentKeys = [
  "AXON_WORKFLOW",
  "PI_AXON_CLI_VERSION",
  "AXON_LANGFUSE_TRACE_ID",
  "AXON_LANGFUSE_PARENT_OBSERVATION_ID",
  "PASEO_AGENT_ID",
  "T3CODE_THREAD_ID",
  "T3_PI_MCP_EXTENSION_PATH",
  "GHOSTEX_SESSION_ID",
  "ORCA_WORKTREE_PATH",
  "ORCA_ROOT_PATH",
  "HERDR_ENV",
  "HERDR_PANE_ID",
  "REX_BLOCK",
  "REX_SERVER",
  "PI_AXON_LANGFUSE_LINK",
] as const;
let savedEnvironment: Record<string, string | undefined>;
const directories: string[] = [];

beforeEach(() => {
  savedEnvironment = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
  process.env["AXON_WORKFLOW"] = " PR-Review ";
  process.env["PI_AXON_CLI_VERSION"] = "1.0.4";
  delete process.env["AXON_LANGFUSE_TRACE_ID"];
  delete process.env["AXON_LANGFUSE_PARENT_OBSERVATION_ID"];
  // Tests may run inside one of these hosts; start every test as a direct launch.
  for (const key of environmentKeys.slice(4)) delete process.env[key];
});
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
  for (const key of environmentKeys) {
    const value = savedEnvironment[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface Repository {
  inRepo: boolean;
  branch: string | undefined;
  commit: string;
  remote: string;
}

function setup(repository: Partial<Repository> = {}, execute?: ExtensionAPI["exec"]) {
  const repo: Repository = {
    inRepo: true,
    branch: "feat/DD-520-price-sync",
    commit: "a1b2c3d",
    remote: "git@ssh.bitbucket.org:tata1mg/Catalog-Autopilot-Backend.git",
    ...repository,
  };
  const cwd = mkdtempSync(join(tmpdir(), "axon-request-context-"));
  directories.push(cwd);
  if (repo.inRepo) mkdirSync(join(cwd, ".git"));
  const handlers = new Map<string, Handler[]>();
  const gitCalls: string[] = [];
  const published: unknown[] = [];
  const listeners = new Map<string, ((data: unknown) => void)[]>();
  let onPublished: (() => void) | undefined;
  let gate: Promise<void> | undefined;
  const failures = new Map<string, Error | Partial<Awaited<ReturnType<ExtensionAPI["exec"]>>>>();
  const answer = (args: readonly string[]): string | undefined => {
    if (!repo.inRepo) return undefined;
    const command = args.slice(2).join(" ");
    if (command === "rev-parse --show-prefix") return "services/pricing/\n";
    if (command === "remote get-url origin") return `${repo.remote}\n`;
    if (command === "symbolic-ref --quiet --short HEAD") return repo.branch && `${repo.branch}\n`;
    if (command === "rev-parse --verify --quiet --short HEAD")
      return repo.commit && `${repo.commit}\n`;
    return undefined;
  };
  requestContext({
    on(name: string, handler: Handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    async exec(_command: string, args: string[]) {
      gitCalls.push(args.slice(2).join(" "));
      const command = args.slice(2).join(" ");
      const stdout = answer(args);
      const failure = failures.get(command);
      const heldBy = gate;
      if (heldBy) await heldBy;
      if (failure instanceof Error) throw failure;
      return {
        stdout: stdout ?? "",
        stderr: "",
        code: stdout ? 0 : command === "remote get-url origin" ? 2 : 1,
        killed: false,
        truncated: false,
        ...failure,
      };
    },
    ...(execute === undefined ? {} : { exec: execute }),
    events: {
      emit(channel: string, data: unknown) {
        if (channel === REQUEST_CONTEXT_CHANNEL) {
          published.push(data);
          onPublished?.();
          onPublished = undefined;
        }
      },
      on(channel: string, listener: (data: unknown) => void) {
        listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
        return () => {};
      },
    },
  } as unknown as ExtensionAPI);
  /** Another extension publishing on Pi's event bus. */
  const broadcast = (channel: string, data: unknown) => {
    for (const listener of listeners.get(channel) ?? []) listener(data);
  };

  const context = (provider: string) =>
    ({
      cwd,
      mode: "print",
      model: { provider },
      sessionManager: { getSessionId: () => "child-session" },
    }) as unknown as ExtensionContext;
  const fire = async (name: string, event: unknown = {}, provider = "litellm") => {
    for (const handler of handlers.get(name) ?? []) await handler(event, context(provider));
  };
  const request = async (provider = "litellm", headers: Record<string, string> = {}) => {
    const event = { type: "before_provider_headers", headers: { ...headers } };
    await fire("before_provider_headers", event, provider);
    return event.headers;
  };
  const metadata = (headers: Record<string, string>) =>
    JSON.parse(headers["x-litellm-spend-logs-metadata"] as string) as Record<string, string>;
  /** Git calls started from now on answer with the repository as it is now, but only once resumed. */
  const holdGit = (): (() => void) => {
    const held = Promise.withResolvers<void>();
    gate = held.promise;
    return held.resolve;
  };
  const branchSent = async () => metadata(await request())?.["branch"];
  return {
    cwd,
    repo,
    gitCalls,
    published,
    failures,
    fire,
    request,
    metadata,
    holdGit,
    branchSent,
    broadcast,
    nextPublished: () =>
      new Promise<void>((resolve) => {
        onPublished = resolve;
      }),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test.each([
  undefined,
  "",
  " PR-Review ",
  "nightly.dependency_bump-v2",
  "a".repeat(64),
  "a".repeat(65),
  "pr review",
  "team/pr-review",
  "-leading-dash",
  ".hidden",
  "pr\nreview",
  "émoji",
])("request workflow %j uses the same normalizer as Grafana telemetry", (workflow) => {
  const context = buildRequestContext({}, {}, { AXON_WORKFLOW: workflow });
  expect(context.metadata("main")["axon_workflow"]).toBe(normalizeWorkflowName(workflow));
});

test.each([
  [{}, "direct"],
  [{ PASEO_AGENT_ID: "6f1c" }, "paseo"],
  [{ T3CODE_THREAD_ID: "thread-1" }, "t3code"],
  [{ T3_PI_MCP_EXTENSION_PATH: "/x/pi-t3-mcp-extension.ts" }, "t3code"],
  [{ GHOSTEX_SESSION_ID: "S0a-P89jj-G1l4c" }, "ghostex"],
  [{ GHOSTEX_SESSION_ID: "S0a", PASEO_AGENT_ID: "6f1c" }, "paseo"],
  [{ PASEO_AGENT_ID: "  " }, "direct"],
] as const)("launch host from %j is %s on tags and metadata", (environment, host) => {
  const context = buildRequestContext({}, {}, environment);
  expect(context.tags("main")).toBe(`launch_host:${host},call_kind:main`);
  expect(context.metadata("main")["launch_host"]).toBe(host);
});

test("tags and spend-log metadata describe the session on LiteLLM requests", async () => {
  const fixture = setup();
  await fixture.fire("session_start", { reason: "startup" });
  const headers = await fixture.request();

  expect(headers["x-litellm-tags"]).toBe(
    "axon_workflow:pr-review,axon_version:1.0.4,repo:tata1mg/catalog-autopilot-backend,pi_mode:print,launch_host:direct,call_kind:main",
  );
  expect(fixture.metadata(headers)).toEqual({
    axon_version: "1.0.4",
    pi_version: VERSION,
    axon_workflow: "pr-review",
    repo: "tata1mg/catalog-autopilot-backend",
    repo_dir: "services/pricing",
    branch: "feat/DD-520-price-sync",
    commit: "a1b2c3d",
    ticket: "DD-520",
    pi_mode: "print",
    launch_host: "direct",
    call_kind: "main",
  });
});

test("requests to other providers never receive repository context", async () => {
  const fixture = setup();
  await fixture.fire("session_start");
  expect(await fixture.request("anthropic")).toEqual({});
});

test("requests never run git, and a prompt's read is used once it finishes", async () => {
  const fixture = setup();
  await fixture.fire("session_start");
  await fixture.request();
  const callsAfterStartup = fixture.gitCalls.length;

  fixture.repo.branch = "feat/DD-777-next";
  fixture.repo.commit = "e5f6a7b";
  await fixture.request();
  expect(await fixture.branchSent()).toBe("feat/DD-520-price-sync");
  expect(fixture.gitCalls).toHaveLength(callsAfterStartup);

  await fixture.fire("before_agent_start");
  await settle();
  const nextPrompt = fixture.metadata(await fixture.request());
  expect(nextPrompt?.["branch"]).toBe("feat/DD-777-next");
  expect(nextPrompt?.["commit"]).toBe("e5f6a7b");
  expect(nextPrompt?.["ticket"]).toBe("DD-777");
});

test("a slow git read never delays a request, and a late older read never wins", async () => {
  const fixture = setup();
  await fixture.fire("session_start");
  await fixture.request();

  fixture.repo.branch = "feat/older";
  const resumeOlder = fixture.holdGit();
  await fixture.fire("before_agent_start");
  expect(await fixture.branchSent()).toBe("feat/DD-520-price-sync");

  fixture.repo.branch = "feat/newer";
  const resumeNewer = fixture.holdGit();
  await fixture.fire("agent_end");
  resumeNewer();
  await settle();
  resumeOlder();
  await settle();
  expect(await fixture.branchSent()).toBe("feat/newer");
});

test("a branch the agent switches to during a prompt is sent from the next prompt", async () => {
  const fixture = setup();
  await fixture.fire("session_start");
  await fixture.request();

  fixture.repo.branch = "feat/agent-made";
  await fixture.fire("agent_end");
  await settle();
  expect(await fixture.branchSent()).toBe("feat/agent-made");
});

test("outside a repository only the launch context is sent and prompts run no git", async () => {
  const fixture = setup({ inRepo: false });
  await fixture.fire("session_start");
  await fixture.request();
  const callsAfterStartup = fixture.gitCalls.length;
  expect(callsAfterStartup).toBe(0);
  await fixture.fire("before_agent_start");
  await fixture.fire("agent_end");
  await settle();
  const headers = await fixture.request();

  expect(headers["x-litellm-tags"]).toBe(
    "axon_workflow:pr-review,axon_version:1.0.4,pi_mode:print,launch_host:direct,call_kind:main",
  );
  expect(fixture.metadata(headers)).toEqual({
    axon_version: "1.0.4",
    pi_version: VERSION,
    axon_workflow: "pr-review",
    pi_mode: "print",
    launch_host: "direct",
    call_kind: "main",
  });
  expect(fixture.gitCalls).toHaveLength(callsAfterStartup);
});

test.each([
  new Error("git execution failed"),
  { code: 128 },
  { code: 1 },
  { code: 0, killed: true },
  { code: 0, truncated: true },
])(
  "initial Git failure omits unavailable Git metadata and a later prompt can recover: %j",
  async (failure) => {
    const fixture = setup();
    fixture.failures.set("rev-parse --show-prefix", failure);
    await fixture.fire("session_start");
    const headers = await fixture.request();
    expect(fixture.metadata(headers)).toEqual({
      axon_version: "1.0.4",
      pi_version: VERSION,
      axon_workflow: "pr-review",
      pi_mode: "print",
      launch_host: "direct",
      call_kind: "main",
    });
    expect(fixture.published).toHaveLength(1);
    const callsAfterFailure = fixture.gitCalls.length;

    fixture.failures.clear();
    const recovered = fixture.nextPublished();
    await fixture.fire("before_agent_start");
    await recovered;
    expect(fixture.gitCalls.length).toBeGreaterThan(callsAfterFailure);
    expect(await fixture.branchSent()).toBe("feat/DD-520-price-sync");
  },
);

test("background Git failures omit stale Git context, preserve tracing, then recover", async () => {
  const fixture = setup();
  await fixture.fire("session_start");
  await fixture.request();
  await fixture.fire("before_agent_start");
  await settle();
  const beforeFailure = await fixture.request();
  fixture.failures.set("symbolic-ref --quiet --short HEAD", { code: 128 });
  await fixture.fire("agent_end");
  await settle();
  const headers = await fixture.request();
  expect(fixture.metadata(headers)).toEqual({
    axon_version: "1.0.4",
    pi_version: VERSION,
    axon_workflow: "pr-review",
    pi_mode: "print",
    launch_host: "direct",
    call_kind: "main",
  });
  expect(headers["langfuse_trace_id"]).toBe(beforeFailure["langfuse_trace_id"]);
  const published = fixture.published.at(-1) as RequestContext;
  expect(published.metadata("main")).toEqual(fixture.metadata(headers));

  fixture.failures.clear();
  fixture.repo.branch = "feat/recovered";
  const recovered = fixture.nextPublished();
  await fixture.fire("before_agent_start");
  await recovered;
  expect(await fixture.branchSent()).toBe("feat/recovered");
});

test.each([
  ["remote get-url origin", 128],
  ["symbolic-ref --quiet --short HEAD", 2],
  ["rev-parse --verify --quiet --short HEAD", 128],
])("unexpected exit from %s omits Git fields without failing requests", async (command, code) => {
  const fixture = setup();
  fixture.failures.set(command, { code });
  await fixture.fire("session_start");
  const metadata = fixture.metadata(await fixture.request());
  expect(metadata["repo_dir"]).toBeUndefined();
  expect(metadata["branch"]).toBeUndefined();
  expect(metadata["call_kind"]).toBe("main");
});

test("missing origin and unborn HEAD omit only unavailable metadata", async () => {
  const fixture = setup({ remote: "", commit: "", branch: "main" });
  await fixture.fire("session_start");
  const metadata = fixture.metadata(await fixture.request());
  expect(metadata?.["repo_dir"]).toBe("services/pricing");
  expect(metadata?.["branch"]).toBe("main");
  expect(metadata?.["repo"]).toBeUndefined();
  expect(metadata?.["commit"]).toBeUndefined();
});

test("detached HEAD omits the branch, not the commit", async () => {
  const fixture = setup({ branch: undefined });
  await fixture.fire("session_start");
  const metadata = fixture.metadata(await fixture.request());
  expect(metadata?.["branch"]).toBeUndefined();
  expect(metadata?.["commit"]).toBe("a1b2c3d");
});

test("real Git distinguishes unborn/detached HEAD and a missing origin from corrupt repository state", async () => {
  const execute: ExtensionAPI["exec"] = async (command, args) => {
    const child = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr, killed: false, truncated: false };
  };
  const fixture = setup({}, execute);
  const git = async (...args: string[]) => {
    const result = await execute("git", ["-C", fixture.cwd, ...args]);
    expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({
      code: 0,
      stderr: "",
    });
  };
  await git("init", "--initial-branch=main");
  await fixture.fire("session_start");
  const unborn = fixture.metadata(await fixture.request());
  expect(unborn).toMatchObject({ repo_dir: ".", branch: "main" });
  expect(unborn?.["commit"]).toBeUndefined();
  expect(unborn?.["repo"]).toBeUndefined();

  await git(
    "-c",
    "user.name=Axon",
    "-c",
    "user.email=axon@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  await git("checkout", "--detach", "--quiet", "HEAD");
  await fixture.fire("session_start");
  const detached = fixture.metadata(await fixture.request());
  expect(detached?.["branch"]).toBeUndefined();
  expect(detached?.["commit"]).toMatch(/^[0-9a-f]{4,64}$/);

  await writeFile(join(fixture.cwd, ".git/config"), "[broken");
  await fixture.fire("session_start");
  const corrupted = fixture.metadata(await fixture.request());
  expect(corrupted["repo_dir"]).toBeUndefined();
  expect(corrupted["branch"]).toBeUndefined();
  expect(corrupted["commit"]).toBeUndefined();
  expect(corrupted["call_kind"]).toBe("main");
});

test("filesystem discovery failures omit Git metadata without failing the request", async () => {
  const fixture = setup();
  await rm(fixture.cwd, { recursive: true, force: true });
  await fixture.fire("session_start");
  const metadata = fixture.metadata(await fixture.request());
  expect(metadata["repo_dir"]).toBeUndefined();
  expect(metadata["branch"]).toBeUndefined();
  expect(metadata["call_kind"]).toBe("main");
});

test("native compaction requests are tagged until the compaction ends", async () => {
  const fixture = setup();
  await fixture.fire("session_start");

  await fixture.fire("session_before_compact");
  const during = await fixture.request();
  expect(during["x-litellm-tags"]).toEndWith(",call_kind:compaction");
  expect(fixture.metadata(during)?.["call_kind"]).toBe("compaction");

  for (const end of ["session_compact", "session_compact_failed", "turn_start"]) {
    await fixture.fire("session_before_compact");
    await fixture.fire(end);
    expect(fixture.metadata(await fixture.request())?.["call_kind"]).toBe("main");
  }
});

test("every request a prompt causes shares one Langfuse trace, and each prompt starts a new one", async () => {
  const fixture = setup();
  await fixture.fire("session_start");
  const beforePrompt = await fixture.request();
  expect(beforePrompt["langfuse_trace_id"]).toBeUndefined();
  expect(beforePrompt["langfuse_trace_name"]).toBeUndefined();
  const publishedBeforePrompt = fixture.published.at(-1) as RequestContext;

  await fixture.fire("before_agent_start");
  const first = await fixture.request();
  const traceId = first["langfuse_trace_id"];
  expect(traceId).toMatch(/^[0-9a-f]{32}$/);
  expect(first["langfuse_trace_name"]).toBe("axon-prompt");
  await fixture.fire("turn_start");
  expect((await fixture.request())["langfuse_trace_id"]).toBe(traceId);
  await fixture.fire("session_before_compact");
  expect((await fixture.request())["langfuse_trace_id"]).toBe(traceId);
  expect(publishedBeforePrompt.traceHeaders()).toEqual({
    langfuse_trace_id: traceId as string,
    langfuse_trace_name: "axon-prompt",
  });

  await fixture.fire("before_agent_start");
  const next = (await fixture.request())["langfuse_trace_id"];
  expect(next).toMatch(/^[0-9a-f]{32}$/);
  expect(next).not.toBe(traceId);

  await fixture.fire("session_start");
  expect((await fixture.request())["langfuse_trace_id"]).toBeUndefined();
});

test("headers configured elsewhere are kept", async () => {
  const fixture = setup();
  await fixture.fire("session_start");
  await fixture.fire("before_agent_start");
  const headers = await fixture.request("litellm", {
    "x-litellm-tags": "team:search",
    "x-litellm-spend-logs-metadata": '{"owner":"search"}',
    langfuse_trace_id: "0123456789abcdef0123456789abcdef",
  });
  expect(headers["x-litellm-tags"]).toStartWith("team:search,axon_workflow:pr-review,");
  expect(headers["x-litellm-spend-logs-metadata"]).toBe('{"owner":"search"}');
  expect(headers["langfuse_trace_id"]).toBe("0123456789abcdef0123456789abcdef");
});

test("invalid launch values are dropped and branch names stay printable ASCII", async () => {
  process.env["AXON_WORKFLOW"] = "nightly run, prod";
  process.env["PI_AXON_CLI_VERSION"] = "1.0.4\nInjected: yes";
  const fixture = setup({ branch: "feat/café,ünïcode" });
  await fixture.fire("session_start");
  const headers = await fixture.request();

  expect(headers["x-litellm-tags"]).toBe(
    "repo:tata1mg/catalog-autopilot-backend,pi_mode:print,launch_host:direct,call_kind:main",
  );
  const sent = fixture.metadata(headers);
  expect(sent?.["axon_workflow"]).toBeUndefined();
  expect(sent?.["axon_version"]).toBeUndefined();
  expect(sent?.["branch"]).toBe("feat/caf_,_n_code");
  expect(headers["x-litellm-spend-logs-metadata"]).toMatch(/^[\x20-\x7e]+$/);
});

test("publishes the context for requests that bypass Pi's header hook", async () => {
  const fixture = setup();
  await fixture.fire("session_start");
  await fixture.request();
  const context = fixture.published.at(-1) as RequestContext;

  expect(context.tags("web_search")).toEndWith(",call_kind:web_search");
  expect(context.metadata("compaction")).toMatchObject({
    repo: "tata1mg/catalog-autopilot-backend",
    call_kind: "compaction",
  });
});

test.each([
  "file:///Users/alice/work/private-repo.git",
  "file:/Users/alice/work/private-repo.git",
  "FILE://localhost/Users/alice/work/private-repo.git",
  "/Users/alice/work/private-repo.git",
  "../alice/work/private-repo.git",
  "C:/Users/alice/work/private-repo.git",
])("local remote %s never enters exported tags or metadata", async (remote) => {
  const fixture = setup({ remote });
  await fixture.fire("session_start");
  const headers = await fixture.request();
  expect(headers["x-litellm-tags"]).not.toContain("repo:");
  expect(fixture.metadata(headers)?.["repo"]).toBeUndefined();
  expect(JSON.stringify(headers)).not.toContain("alice");
});

test.each([
  ["git@ssh.bitbucket.org:tata1mg/axon_harness.git", "tata1mg/axon_harness"],
  ["https://user:secret-token@github.com/Org/Repo.git", "org/repo"],
  ["ssh://git@gitlab.example.com:2222/group/sub/repo.git/", "group/sub/repo"],
  ["/srv/git/repo.git", undefined],
  ["file:///home/alice/projects/app.git", undefined],
  ["not a remote", undefined],
])("repo name from remote %s", (remote, expected) => {
  expect(repoFromRemote(remote)).toBe(expected);
});

test.each([
  ["feat/DD-520-price-sync", "DD-520"],
  ["LIT-1234", "LIT-1234"],
  ["feat/cli-1.0.4-pi-1.5.2-workflow-tagging", undefined],
  ["fix/dd-520-lowercase", undefined],
])("ticket from branch %s", (branch, expected) => {
  expect(ticketFromBranch(branch)).toBe(expected);
});

const PARENT_TRACE = "fedcba9876543210fedcba9876543210";
const PARENT_GENERATION = "1122334455667788";

test("each LLM call is its own generation, and a tool's requests nest under the call that asked", async () => {
  const fixture = setup();
  await fixture.fire("session_start");
  await fixture.fire("before_agent_start");
  const first = await fixture.request();
  const firstGeneration = first["langfuse_generation_id"];
  expect(firstGeneration).toMatch(/^[0-9a-f]{16}$/);
  expect(first["langfuse_parent_observation_id"]).toBeUndefined();
  expect(first["langfuse_generation_name"]).toBeUndefined();

  await fixture.fire("tool_execution_start", { toolCallId: "search-1", toolName: "web_search" });
  await fixture.fire("turn_start");
  const second = await fixture.request();
  expect(second["langfuse_generation_id"]).toMatch(/^[0-9a-f]{16}$/);
  expect(second["langfuse_generation_id"]).not.toBe(firstGeneration);
  await fixture.fire("tool_execution_start", { toolCallId: "search-2", toolName: "web_search" });

  const context = fixture.published.at(-1) as RequestContext;
  const traceId = first["langfuse_trace_id"];
  expect(context.traceHeaders("search-1")).toEqual({
    langfuse_trace_id: traceId as string,
    langfuse_trace_name: "axon-prompt",
    langfuse_parent_observation_id: firstGeneration as string,
  });
  expect(context.traceHeaders("search-2")["langfuse_parent_observation_id"]).toBe(
    second["langfuse_generation_id"],
  );
  expect(context.traceHeaders("unknown")["langfuse_parent_observation_id"]).toBeUndefined();
  expect(context.traceHeaders()["langfuse_parent_observation_id"]).toBeUndefined();

  await fixture.fire("before_agent_start");
  expect(context.traceHeaders("search-1")["langfuse_parent_observation_id"]).toBeUndefined();
});

test("compaction calls never become a tool's parent", async () => {
  const fixture = setup();
  await fixture.fire("session_start");
  await fixture.fire("before_agent_start");
  const main = (await fixture.request())["langfuse_generation_id"];
  await fixture.fire("session_before_compact");
  const compaction = await fixture.request();
  expect(compaction["langfuse_generation_id"]).toMatch(/^[0-9a-f]{16}$/);
  await fixture.fire("tool_execution_start", { toolCallId: "call-1", toolName: "subagent" });

  const context = fixture.published.at(-1) as RequestContext;
  expect(context.traceHeaders("call-1")["langfuse_parent_observation_id"]).toBe(main);
});

test("requests outside a prompt get no generation id", async () => {
  const fixture = setup();
  await fixture.fire("session_start");
  const headers = await fixture.request();
  expect(headers["langfuse_generation_id"]).toBeUndefined();
  await fixture.fire("tool_execution_start", { toolCallId: "call-1", toolName: "bash" });
  expect(process.env[TRACE_ID_ENV]).toBeUndefined();
});

test("a running tool hands the trace and its asking generation to processes it starts", async () => {
  const fixture = setup();
  await fixture.fire("session_start");
  await fixture.fire("before_agent_start");
  const headers = await fixture.request();
  await fixture.fire("tool_execution_start", { toolCallId: "call-1", toolName: "subagent" });
  expect(process.env[TRACE_ID_ENV]).toBe(headers["langfuse_trace_id"]);
  expect(process.env[PARENT_OBSERVATION_ID_ENV]).toBe(headers["langfuse_generation_id"]);

  await fixture.fire("agent_end");
  expect(process.env[TRACE_ID_ENV]).toBeUndefined();
  expect(process.env[PARENT_OBSERVATION_ID_ENV]).toBeUndefined();
});

test("a subagent appends to its parent's trace under the generation that started it", async () => {
  process.env[TRACE_ID_ENV] = PARENT_TRACE;
  process.env[PARENT_OBSERVATION_ID_ENV] = PARENT_GENERATION;
  const fixture = setup();
  await fixture.fire("session_start");
  await fixture.fire("before_agent_start");
  const headers = await fixture.request();

  expect(headers["langfuse_existing_trace_id"]).toBe(PARENT_TRACE);
  expect(headers["langfuse_parent_observation_id"]).toBe(PARENT_GENERATION);
  expect(headers["langfuse_generation_name"]).toBe("axon-subagent:child-session");
  expect(headers["langfuse_generation_id"]).toMatch(/^[0-9a-f]{16}$/);
  // A trace id or name would let the subagent rename and rewrite the parent's trace.
  expect(headers["langfuse_trace_id"]).toBeUndefined();
  expect(headers["langfuse_trace_name"]).toBeUndefined();

  // Its own tools nest under its own generation, and nested subagents inherit that.
  await fixture.fire("tool_execution_start", { toolCallId: "call-1", toolName: "web_search" });
  const context = fixture.published.at(-1) as RequestContext;
  expect(context.traceHeaders("call-1")).toEqual({
    langfuse_existing_trace_id: PARENT_TRACE,
    langfuse_parent_observation_id: headers["langfuse_generation_id"] as string,
  });
  expect(context.traceHeaders()["langfuse_parent_observation_id"]).toBe(PARENT_GENERATION);
  expect(process.env[TRACE_ID_ENV]).toBe(PARENT_TRACE);
  expect(process.env[PARENT_OBSERVATION_ID_ENV]).toBe(headers["langfuse_generation_id"] as string);

  // After the prompt the process hands on what it inherited, not its own generation.
  await fixture.fire("agent_end");
  expect(process.env[PARENT_OBSERVATION_ID_ENV]).toBe(PARENT_GENERATION);

  const compaction = await fixture.fire("session_before_compact").then(() => fixture.request());
  expect(compaction["langfuse_generation_name"]).toBeUndefined();
  expect(compaction["langfuse_parent_observation_id"]).toBe(PARENT_GENERATION);
});

test.each([
  [{}, undefined],
  [{ [TRACE_ID_ENV]: PARENT_TRACE }, undefined],
  [{ [PARENT_OBSERVATION_ID_ENV]: PARENT_GENERATION }, undefined],
  [{ [TRACE_ID_ENV]: "not-a-trace", [PARENT_OBSERVATION_ID_ENV]: PARENT_GENERATION }, undefined],
  [{ [TRACE_ID_ENV]: PARENT_TRACE, [PARENT_OBSERVATION_ID_ENV]: "1122-3344" }, undefined],
  [
    { [TRACE_ID_ENV]: ` ${PARENT_TRACE} `, [PARENT_OBSERVATION_ID_ENV]: PARENT_GENERATION },
    { traceId: PARENT_TRACE, parentObservationId: PARENT_GENERATION },
  ],
])("inherited trace from %j", (environment, expected) => {
  expect(inheritedTrace(environment)).toEqual(expected);
});

// ---------------------------------------------------------------------------
// Linked to the backend's Langfuse copy of the telemetry extension's spans
// ---------------------------------------------------------------------------

const AGENT_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const AGENT_SPAN = "00f067aa0ba902b7";
const TOOL_SPAN = "53995c3f42cd8ad8";

/** Stands in for the telemetry extension's accessor; tests move its interaction and tools. */
function fakeTraceContext(initial?: AgentIds) {
  let current = initial;
  let reserved: AgentIds | undefined;
  let compaction: SpanIds | undefined;
  const tools = new Map<string, string>();
  const accessor: TraceContextAccessor = {
    agent: (options) => current ?? (options?.reserve ? reserved : undefined),
    toolSpanId: (toolCallId) => tools.get(toolCallId),
    compaction: () => compaction,
  };
  return {
    accessor,
    set: (agent: AgentIds | undefined) => {
      current = agent;
    },
    compact: (ids: SpanIds | undefined) => {
      compaction = ids;
    },
    reserve: (agent: AgentIds) => {
      reserved = agent;
    },
    tools,
  };
}

test("linked, LiteLLM writes the trace for agent-turn calls while tool requests nest under the tool span", async () => {
  process.env["PI_AXON_LANGFUSE_LINK"] = "true";
  const trace = fakeTraceContext({ traceId: AGENT_TRACE, spanId: AGENT_SPAN, subagent: false });
  const fixture = setup();
  await fixture.fire("session_start");
  fixture.broadcast(TRACE_CONTEXT_CHANNEL, trace.accessor);
  await fixture.fire("before_agent_start", { messageType: "user", prompt: "find the docs" });

  const first = await fixture.request();
  // An agent-turn call writes the trace, so LiteLLM sets its input and output from the conversation.
  expect(first["langfuse_trace_id"]).toBe(AGENT_TRACE);
  expect(first["langfuse_trace_name"]).toBe("axon-prompt");
  expect(first["langfuse_parent_observation_id"]).toBe(AGENT_SPAN);
  expect(first["langfuse_existing_trace_id"]).toBeUndefined();
  expect(first["langfuse_generation_name"]).toBe("llm-call");
  expect(first["langfuse_generation_id"]).toMatch(/^[0-9a-f]{16}$/);

  trace.tools.set("search-1", TOOL_SPAN);
  await fixture.fire("tool_execution_start", { toolCallId: "search-1", toolName: "web_search" });
  // AXON_TRACEPARENT links a subagent; these let one whose telemetry is off still append here.
  expect(process.env[TRACE_ID_ENV]).toBe(AGENT_TRACE);
  expect(process.env[PARENT_OBSERVATION_ID_ENV]).toBe(TOOL_SPAN);
  const context = fixture.published.at(-1) as RequestContext;
  expect(context.traceHeaders("search-1")).toEqual({
    langfuse_existing_trace_id: AGENT_TRACE,
    langfuse_parent_observation_id: TOOL_SPAN,
  });

  await fixture.fire("session_before_compact");
  const compaction = await fixture.request();
  expect(compaction["langfuse_generation_name"]).toBe("compaction");
  // Every other call only appends, so it never replaces the trace's input and output.
  expect(compaction["langfuse_existing_trace_id"]).toBe(AGENT_TRACE);
  expect(compaction["langfuse_trace_id"]).toBeUndefined();
  await fixture.fire("session_compact");

  // After the prompt settles, requests still belong to its trace.
  trace.set(undefined);
  expect(context.traceHeaders()).toEqual({
    langfuse_existing_trace_id: AGENT_TRACE,
    langfuse_parent_observation_id: AGENT_SPAN,
  });
});

const COMPACTION_TRACE = "0af7651916cd43dd8448eb211c80319c";
const COMPACTION_SPAN = "b7ad6b7169203331";

test("linked, compaction summaries nest under the compaction span on both paths", async () => {
  process.env["PI_AXON_LANGFUSE_LINK"] = "true";
  const trace = fakeTraceContext({ traceId: AGENT_TRACE, spanId: AGENT_SPAN, subagent: false });
  const fixture = setup();
  await fixture.fire("session_start");
  fixture.broadcast(TRACE_CONTEXT_CHANNEL, trace.accessor);
  await fixture.fire("before_agent_start", { messageType: "user", prompt: "keep going" });

  // Pi's own compaction during a prompt: the span sits in the prompt's trace.
  trace.compact({ traceId: AGENT_TRACE, spanId: COMPACTION_SPAN });
  await fixture.fire("session_before_compact");
  const native = await fixture.request();
  expect(native["langfuse_existing_trace_id"]).toBe(AGENT_TRACE);
  expect(native["langfuse_parent_observation_id"]).toBe(COMPACTION_SPAN);
  expect(native["langfuse_generation_name"]).toBe("compaction");
  expect(native["langfuse_trace_id"]).toBeUndefined();
  await fixture.fire("session_compact");
  trace.compact(undefined);

  // Axon's configured compaction bypasses the header hook; a manual /compact between prompts
  // is its own trace.
  trace.set(undefined);
  trace.compact({ traceId: COMPACTION_TRACE, spanId: COMPACTION_SPAN });
  const context = fixture.published.at(-1) as RequestContext;
  expect(context.traceHeaders(undefined, "compaction")).toEqual({
    langfuse_existing_trace_id: COMPACTION_TRACE,
    langfuse_parent_observation_id: COMPACTION_SPAN,
    langfuse_generation_name: "compaction",
  });

  // An unexported compaction span falls back to the prompt, still named as a compaction.
  trace.compact(undefined);
  expect(context.traceHeaders(undefined, "compaction")).toEqual({
    langfuse_existing_trace_id: AGENT_TRACE,
    langfuse_parent_observation_id: AGENT_SPAN,
    langfuse_generation_name: "compaction",
  });
});

test("unlinked, compaction summaries keep LiteLLM-only nesting and no name", async () => {
  const fixture = setup();
  await fixture.fire("session_start");
  await fixture.fire("before_agent_start", { messageType: "user", prompt: "keep going" });
  await fixture.request();
  const context = fixture.published.at(-1) as RequestContext;
  const headers = context.traceHeaders(undefined, "compaction");
  expect(headers["langfuse_generation_name"]).toBeUndefined();
  expect(headers).toEqual(context.traceHeaders());
});

test("linked, a prompt whose trace is not exported never reuses the previous prompt's trace", async () => {
  process.env["PI_AXON_LANGFUSE_LINK"] = "true";
  const trace = fakeTraceContext({ traceId: AGENT_TRACE, spanId: AGENT_SPAN, subagent: false });
  const fixture = setup();
  await fixture.fire("session_start");
  fixture.broadcast(TRACE_CONTEXT_CHANNEL, trace.accessor);
  await fixture.fire("before_agent_start", { messageType: "user", prompt: "first" });
  expect((await fixture.request())["langfuse_trace_id"]).toBe(AGENT_TRACE);

  // The next prompt is sampled out: the accessor has no agent for it.
  trace.set(undefined);
  await fixture.fire("before_agent_start", { messageType: "user", prompt: "second" });
  const headers = await fixture.request();
  expect(headers["langfuse_trace_id"]).toMatch(/^[0-9a-f]{32}$/);
  expect(headers["langfuse_trace_id"]).not.toBe(AGENT_TRACE);
  expect(headers["langfuse_parent_observation_id"]).toBeUndefined();
  expect(headers["langfuse_existing_trace_id"]).toBeUndefined();
  expect(headers["langfuse_generation_name"]).toBeUndefined();
});

test("linked, a subagent only appends to its parent's trace", async () => {
  process.env["PI_AXON_LANGFUSE_LINK"] = "true";
  const trace = fakeTraceContext({ traceId: AGENT_TRACE, spanId: AGENT_SPAN, subagent: true });
  const fixture = setup();
  await fixture.fire("session_start");
  fixture.broadcast(TRACE_CONTEXT_CHANNEL, trace.accessor);
  await fixture.fire("before_agent_start", { messageType: "user", prompt: "research" });
  const headers = await fixture.request();
  expect(headers["langfuse_existing_trace_id"]).toBe(AGENT_TRACE);
  expect(headers["langfuse_parent_observation_id"]).toBe(AGENT_SPAN);
  expect(headers["langfuse_trace_id"]).toBeUndefined();
  expect(headers["langfuse_trace_name"]).toBeUndefined();
});

test("linked, a request before the first prompt uses the ids reserved for that prompt", async () => {
  process.env["PI_AXON_LANGFUSE_LINK"] = "true";
  const trace = fakeTraceContext();
  const reserved = { traceId: AGENT_TRACE, spanId: AGENT_SPAN, subagent: false };
  trace.reserve(reserved);
  const fixture = setup();
  await fixture.fire("session_start");
  fixture.broadcast(TRACE_CONTEXT_CHANNEL, trace.accessor);
  await fixture.request();
  // Session naming sends its title request from Pi's input event, before the run starts.
  const context = fixture.published.at(-1) as RequestContext;
  expect(context.traceHeaders()).toEqual({
    langfuse_existing_trace_id: AGENT_TRACE,
    langfuse_parent_observation_id: AGENT_SPAN,
  });
});

test.each([
  ["telemetry has no exported interaction", "true", true],
  ["the backend does not forward to Langfuse", undefined, true],
  ["no telemetry extension published ids", "true", false],
])("unlinked when %s: requests keep the LiteLLM-only nesting", async (_name, link, publish) => {
  if (link === undefined) delete process.env["PI_AXON_LANGFUSE_LINK"];
  else process.env["PI_AXON_LANGFUSE_LINK"] = link;
  const trace = fakeTraceContext(
    _name === "telemetry has no exported interaction"
      ? undefined
      : { traceId: AGENT_TRACE, spanId: AGENT_SPAN, subagent: false },
  );
  const fixture = setup();
  await fixture.fire("session_start");
  if (publish) fixture.broadcast(TRACE_CONTEXT_CHANNEL, trace.accessor);
  await fixture.fire("before_agent_start");
  const headers = await fixture.request();
  expect(headers["langfuse_trace_id"]).toMatch(/^[0-9a-f]{32}$/);
  expect(headers["langfuse_trace_id"]).not.toBe(AGENT_TRACE);
  expect(headers["langfuse_parent_observation_id"]).toBeUndefined();
  expect(headers["langfuse_generation_name"]).toBeUndefined();
});
