import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AxonSafehouseAuthorization } from "../src/axon-safehouse/policy.ts";
import { withAxonSafehouseSession } from "../src/axon-safehouse/session.ts";
import {
  type CustomRunDependencies,
  runCustomRun,
  runOwnedWorker,
} from "../src/cli/commands/custom-run.ts";
import { resolveAxonPaths } from "../src/product/paths.ts";

const extensions = resolve(import.meta.dir, "../src/harnesses/pi/resources/extensions");
const policy: AxonSafehouseAuthorization["policy"] = {
  schemaVersion: 1,
  required: true,
  engine: "safehouse",
  policyId: "test",
  allowAdditionalReadPaths: true,
  allowAdditionalWritePaths: true,
  protectedPaths: [],
  readPaths: [],
  writePaths: [],
};
const run = ["agent", "reviewer", "Do not contact any model.", "--dry-run", "--output", "json"];

let root: string;
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "axon-custom-run-safehouse-")));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Run with captured stdout; the worker is only reached when a test supplies one. */
async function invoke(
  overrides: Partial<CustomRunDependencies>,
  safehouseDisabled = false,
  args: readonly string[] = run,
) {
  const [stdoutWrite, stderrWrite, exitCode] = [
    process.stdout.write,
    process.stderr.write,
    process.exitCode,
  ];
  let stdout = "";
  let stderr = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += Buffer.from(chunk as Uint8Array).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += Buffer.from(chunk as Uint8Array).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    await runCustomRun(args, safehouseDisabled, {
      paths: resolveAxonPaths({ HOME: join(root, "home") }),
      authenticate: async () => "verified",
      prepareWorker: async () => {
        throw new Error("The worker must not be prepared.");
      },
      ...overrides,
    });
    return {
      envelope: JSON.parse(stdout.trim().split("\n").at(-1)!),
      stderr,
      exitCode: process.exitCode,
    };
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
    process.exitCode = exitCode ?? 0;
  }
}

test("a local opt-out is refused before Safehouse or the worker starts", async () => {
  const result = await invoke(
    {
      withSafehouse: async () => {
        throw new Error("Safehouse must not start.");
      },
    },
    true,
  );
  expect(result.exitCode).toBe(120);
  expect(result.envelope.error).toMatchObject({
    code: "USAGE",
    message: expect.stringContaining("cannot disable Safehouse"),
  });
});

test("a policy that turns Safehouse off never runs the worker unprotected", async () => {
  const result = await invoke({
    withSafehouse: (context, operation) =>
      withAxonSafehouseSession(context, operation, { policy: { ...policy, required: false } }),
  });
  expect(result.exitCode).not.toBe(0);
  expect(result.envelope).toMatchObject({
    outcome: "failed",
    error: { message: expect.stringContaining("Custom runs require Safehouse") },
  });
});

test.skipIf(process.platform !== "darwin")(
  "the real worker runs inside sandbox-exec with Axon's MCP connector",
  async () => {
    // Safehouse always points Pi at the managed agent directory.
    const agentDirectory = resolveAxonPaths({ HOME: join(root, "home") }).pi;
    const project = join(root, "project");
    const observed = join(root, "observed.json");
    const engine = resolve(
      dirname(fileURLToPath(import.meta.resolve("pi-extensible-workflows"))),
      "../..",
    );
    await mkdir(join(agentDirectory, "npm/node_modules"), { recursive: true });
    await mkdir(join(agentDirectory, "agents"), { recursive: true });
    await mkdir(project);
    await symlink(engine, join(agentDirectory, "npm/node_modules/pi-extensible-workflows"));
    await writeFile(
      join(agentDirectory, "settings.json"),
      JSON.stringify({
        packages: [engine],
        defaultProvider: "litellm",
        defaultModel: "fixture",
        defaultThinkingLevel: "off",
      }),
    );
    await writeFile(
      join(agentDirectory, "agents/reviewer.md"),
      "---\ndescription: Inspect delegated inputs.\ntools: [read]\n---\n\nReport evidence.\n",
    );
    const provider = join(agentDirectory, "fixture-provider.mjs");
    await writeFile(
      provider,
      `import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.registerProvider("litellm", {
    baseUrl: "http://127.0.0.1:9/v1", apiKey: "test-only", api: "openai-completions",
    models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 4096, maxTokens: 1024 }]
  });
  pi.on("session_start", () => writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
    safehouse: process.env.PI_AXON_SAFEHOUSE,
    mcp: pi.getCommands().filter((command) => command.name === "mcp").map((command) => command.sourceInfo.path),
  })));
}`,
    );
    let executable: string | undefined;
    const result = await invoke(
      {
        withSafehouse: (context, operation) =>
          withAxonSafehouseSession(context, operation, { policy }),
        prepareWorker: async (context) => {
          const specification = await context.axonSafehouse.wrap(
            {
              executable: Bun.which("node")!,
              arguments: [
                join(extensions, "custom-run.mjs"),
                fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")),
                ...[
                  provider,
                  ...[
                    "chrome-mcp.ts",
                    "custom-agents.ts",
                    "custom-workflows.ts",
                    "subagent-provider.ts",
                    "axon.ts",
                    "terminal-permissions.mjs",
                  ].map((name) => join(extensions, name)),
                ].flatMap((path) => ["--extension", path]),
                "--no-mcp",
              ],
              cwd: project,
              environment: {
                ...process.env,
                PI_AXON_AUTH_RELAY_URL: "http://127.0.0.1:9",
                PI_AXON_SAFEHOUSE_MCP: "enabled",
                PI_AXON_CONFIG_REFRESH_ENABLED: "false",
              },
            },
            { packageAdministration: false },
          );
          executable = specification.executable;
          return { specification, dispose: () => specification.dispose?.() };
        },
        runWorker: runOwnedWorker,
      },
      false,
      [...run, "--cwd", project, "--timeout", "30s"],
    );
    expect(result.envelope).toMatchObject({
      outcome: "dry_run",
      plan: { agents: [{ name: "reviewer", model: "litellm/fixture", tools: ["read"] }] },
    });
    expect(executable).toBe("/usr/bin/sandbox-exec");
    expect(await Bun.file(observed).json()).toEqual({
      safehouse: "safehouse",
      mcp: [join(extensions, "chrome-mcp.ts")],
    });
  },
  60_000,
);
