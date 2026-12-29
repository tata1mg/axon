import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { saveEncryptedSession } from "../src/cli/auth/session.ts";
import { PI_INSTALL_VERSION, PI_PACKAGE_NAME } from "../src/harnesses/pi/installation.ts";
import { normalizeManifestPackages } from "../src/harnesses/pi/setup/packages/manifest.ts";
import { resolveHarnessRegistration } from "../src/harnesses/registry.ts";
import { createHarnessEnvironment } from "../src/launcher/environment.ts";
import { SERVICE_ENDPOINTS } from "../src/product/endpoints.ts";
import { AXON_MANIFEST } from "../src/product/manifest.ts";
import { resolveAxonPaths } from "../src/product/paths.ts";
import { writePiPackageFixture } from "./fixtures/pi-packages.ts";

const projectRoot = resolve(import.meta.dir, "..");
let fixtureDirectory: string;
let fakeHarnessPath: string;
let authService: ReturnType<typeof Bun.serve>;
const DEVELOPMENT_VERSION = PI_INSTALL_VERSION === "0.90.0" ? "0.91.0" : "0.90.0";

beforeAll(async () => {
  authService = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (
        new URL(request.url).pathname === "/api/v1/auth/verify-auth-token" &&
        request.method === "POST" &&
        request.headers.get("authorization") === "Bearer launcher-fixture-session"
      ) {
        return Response.json({ status: "VERIFIED" });
      }
      if (
        new URL(request.url).pathname === SERVICE_ENDPOINTS.cli.config &&
        request.method === "GET" &&
        request.headers.get("authorization") === "Bearer launcher-fixture-session"
      ) {
        return Response.json({
          schemaVersion: 1,
          axonSafehouse: {
            schemaVersion: 1,
            required: true,
            engine: "safehouse",
            policyId: "launcher-fixture",
            allowAdditionalReadPaths: true,
            allowAdditionalWritePaths: true,
            protectedPaths: [],
            readPaths: [],
            writePaths: [],
          },
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  fixtureDirectory = await mkdtemp(join(tmpdir(), "axon launcher "));
  fakeHarnessPath = join(fixtureDirectory, "fake harness");
  await Bun.write(
    fakeHarnessPath,
    `#!/usr/bin/env -S bun --no-env-file
import { writePiPackageFixture } from ${JSON.stringify(join(import.meta.dir, "fixtures/pi-packages.ts"))};

const argumentsVector = process.argv.slice(2);
if (argumentsVector[0] === "--version") {
  console.log(process.env.FAKE_PI_VERSION ?? "${PI_INSTALL_VERSION}");
  process.exit(0);
}
const [action, source] = argumentsVector;
const managedPackages = ${JSON.stringify(normalizeManifestPackages(AXON_MANIFEST))};
const packageEntry = managedPackages.find((entry) => entry.configuredSource === source);
if (action === "install" && packageEntry !== undefined) {
  await writePiPackageFixture(packageEntry, process.env.PI_CODING_AGENT_DIR);
  process.exit(0);
}

console.log(JSON.stringify({
  arguments: argumentsVector,
  axonEnvironment: Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name.startsWith("AXON_")),
  ),
  harnessEnvironment: Object.fromEntries(
    Object.entries(process.env).filter(([name]) => [
      "PI_CODING_AGENT_DIR",
      "PI_CODING_AGENT_SESSION_DIR",
      "PI_SKIP_VERSION_CHECK",
      "PI_AXON_BACKUP_SERVICE_ORIGIN",
      "PI_AXON_BACKUP_HOME",
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
      "OPENCODE_API_KEY",
      "LITELLM_API_KEY",
      "LITELLM_BASE_URL",
      "LITELLM_DISPLAY_NAME",
      "OTEL_EXPORTER_OTLP_ENDPOINT",
      "OTEL_EXPORTER_OTLP_HEADERS",
      "PI_ORG_OTEL_ENABLED",
      "OSC7577_TOKEN",
    ].includes(name)),
  ),
  cwd: process.cwd(),
}));
const signal = process.env.FAKE_SIGNAL;
if (signal !== undefined) {
  process.kill(process.pid, signal);
}
process.exit(Number(process.env.FAKE_EXIT_CODE ?? "0"));
`,
  );
  await chmod(fakeHarnessPath, 0o755);
  for (const [home, version] of [
    [join(fixtureDirectory, ".axon"), PI_INSTALL_VERSION],
    ...[
      "managed home",
      "resource home",
      "print home",
      "setup home",
      "signal home",
      "locked settings home",
    ].map((name) => [join(fixtureDirectory, name), PI_INSTALL_VERSION]),
    [join(fixtureDirectory, "dev home"), DEVELOPMENT_VERSION],
  ]) {
    if (home === undefined || version === undefined) throw new Error("invalid Pi test fixture");
    const directory = join(home, "pi-runtime", version, "node_modules");
    const packageDirectory = join(directory, PI_PACKAGE_NAME);
    const binaryDirectory = join(directory, ".bin");
    await mkdir(packageDirectory, { recursive: true });
    await mkdir(binaryDirectory, { recursive: true });
    await Bun.write(
      join(packageDirectory, "package.json"),
      JSON.stringify({ name: PI_PACKAGE_NAME, version }),
    );
    await Bun.write(join(binaryDirectory, "pi"), Bun.file(fakeHarnessPath));
    await chmod(join(binaryDirectory, "pi"), 0o755);
    await saveEncryptedSession(
      resolveAxonPaths({ AXON_HOME: home, HOME: fixtureDirectory }),
      "launcher-fixture-session",
    );
  }
});

afterAll(async () => {
  await authService.stop(true);
  await rm(fixtureDirectory, { force: true, recursive: true });
});

async function installEmbeddedPiPackages(axonHome: string): Promise<void> {
  const { pi: piAgentDirectory } = resolveAxonPaths({ AXON_HOME: axonHome });
  const packages = normalizeManifestPackages(AXON_MANIFEST);

  for (const packageEntry of packages) {
    await writePiPackageFixture(packageEntry, piAgentDirectory);
  }

  await mkdir(piAgentDirectory, { recursive: true });
  await Bun.write(
    join(piAgentDirectory, "settings.json"),
    JSON.stringify({ packages: packages.map((packageEntry) => packageEntry.configuredSource) }),
  );
}

function runLauncher(
  argumentsVector: readonly string[],
  environment: Record<string, string> = {},
): Bun.Subprocess<"ignore", "pipe", "pipe"> {
  return Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--preload",
      join(import.meta.dir, "fixtures", "launcher-preload.ts"),
      "src/index.ts",
      ...argumentsVector,
    ],
    {
      cwd: projectRoot,
      env: {
        ...process.env,
        HOME: fixtureDirectory,
        AXON_SERVICE_ORIGIN: authService.url.origin,
        ...environment,
        AXON_LAUNCHER_FIXTURE_ROOT: fixtureDirectory,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

describe("harness registry", () => {
  test("registers only Pi", () => {
    expect(resolveHarnessRegistration("pi")?.id).toBe("pi");
    expect(resolveHarnessRegistration("pi")?.executableCandidates).toEqual(["pi"]);
    expect(resolveHarnessRegistration("opencode")).toBeUndefined();
    expect(resolveHarnessRegistration("opencode2")).toBeUndefined();
    expect(resolveHarnessRegistration("unknown")).toBeUndefined();
  });
});

describe("harness environment", () => {
  test("strips every Axon variable and retains unrelated credentials", () => {
    const environment = createHarnessEnvironment({
      PATH: "/bin",
      ANTHROPIC_API_KEY: "provider-secret",
      AXON_DEBUG: "1",
      AXON_PIN: "1.2.3",
      AXON_FUTURE_INTERNAL_CONTROL: "hidden",
    });

    expect(environment).toEqual({
      PATH: "/bin",
      ANTHROPIC_API_KEY: "provider-secret",
    });
  });

  test("forwards only the workflow tag among Axon variables", () => {
    const environment = createHarnessEnvironment({
      PATH: "/bin",
      AXON_WORKFLOW: "pr-review",
      AXON_DEBUG: "1",
    });

    expect(environment).toEqual({ PATH: "/bin", AXON_WORKFLOW: "pr-review" });
  });

  test("applies ordered overrides and explicit removals without mutating inputs", () => {
    const inheritedEnvironment = {
      PATH: "/bin",
      REMOVE_ME: "inherited",
      REPLACE_ME: "inherited",
    };
    const firstLayer = {
      ADDED: "first",
      REPLACE_ME: "first",
    };
    const secondLayer = {
      ADDED: "second",
      REMOVE_ME: undefined,
    };

    const environment = createHarnessEnvironment(inheritedEnvironment, firstLayer, secondLayer);

    expect(environment).toEqual({
      PATH: "/bin",
      ADDED: "second",
      REPLACE_ME: "first",
    });
    expect(inheritedEnvironment).toEqual({
      PATH: "/bin",
      REMOVE_ME: "inherited",
      REPLACE_ME: "inherited",
    });
    expect(firstLayer).toEqual({ ADDED: "first", REPLACE_ME: "first" });
    expect(secondLayer).toEqual({ ADDED: "second", REMOVE_ME: undefined });
  });
});

describe("managed paths", () => {
  test("resolves dedicated Pi agent and session directories without creating legacy paths", () => {
    const paths = resolveAxonPaths({ AXON_HOME: "/managed/axon" });

    expect(paths.pi).toBe("/managed/axon/pi");
    expect(paths.piSessions).toBe("/managed/axon/pi/sessions");
    expect(Object.keys(paths)).not.toContain("profiles");
    expect(Object.keys(paths)).not.toContain("opencodeStateRoot");
  });
});

test("rejects a manifest with a removed harness section", () => {
  expect(() =>
    normalizeManifestPackages({
      schemaVersion: 1,
      revision: "test",
      pi: { packages: [], resources: [] },
      opencode: { plugins: [], resources: [] },
    }),
  ).toThrow();
});

describe("launcher dispatch", () => {
  test("preserves Pi arguments and applies its isolated environment", async () => {
    const userArguments = ["--help", "--", "", "line one\nline two", "-leading-dash"];
    const axonHome = join(fixtureDirectory, "managed home");
    const subprocess = runLauncher(["pi", ...userArguments], {
      AXON_HOME: axonHome,
      AXON_DEBUG: "0",
      AXON_PIN: "1.2.3",
      PI_CODING_AGENT_DIR: "/inherited/pi",
      PI_CODING_AGENT_SESSION_DIR: "/inherited/pi/sessions",
      PI_SKIP_VERSION_CHECK: "0",
      PI_AXON_BACKUP_SERVICE_ORIGIN: "https://untrusted.example.test",
      PI_AXON_BACKUP_HOME: "/inherited/backup-home",
      ANTHROPIC_API_KEY: "anthropic-secret",
      OPENAI_API_KEY: "openai-secret",
      GEMINI_API_KEY: "gemini-secret",
      OPENCODE_API_KEY: "provider-secret",
      LITELLM_API_KEY: "litellm-token",
      LITELLM_BASE_URL: "https://litellm.example",
      LITELLM_DISPLAY_NAME: "Company AI Gateway",
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example",
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=secret",
      PI_ORG_OTEL_ENABLED: "true",
      OSC7577_TOKEN: "terminal-resume-token",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(subprocess.stdout).json(),
      new Response(subprocess.stderr).text(),
      subprocess.exited,
    ]);

    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toEqual({
      arguments: userArguments,
      axonEnvironment: {},
      harnessEnvironment: {
        PI_CODING_AGENT_DIR: resolveAxonPaths({ AXON_HOME: axonHome }).pi,
        PI_SKIP_VERSION_CHECK: "1",
        LITELLM_DISPLAY_NAME: "Company AI Gateway",
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example",
        PI_ORG_OTEL_ENABLED: "false",
      },
      cwd: projectRoot,
    });
    expect(stdout).not.toMatchObject({
      harnessEnvironment: { LITELLM_API_KEY: "litellm-token" },
    });
  });

  test("injects the materialized Axon extension for an ordinary Pi launch", async () => {
    const axonHome = join(fixtureDirectory, "resource home");
    await installEmbeddedPiPackages(axonHome);
    const subprocess = runLauncher(["pi", "hello"], {
      AXON_HOME: axonHome,
    });
    const [stdout, exitCode] = await Promise.all([
      new Response(subprocess.stdout).json() as Promise<{ arguments: string[] }>,
      subprocess.exited,
    ]);

    expect(exitCode).toBe(0);
    // Pi is pointed at the immutable content-addressed runtime, never at the
    // mutable runtime/current symlink that another launcher version could repoint.
    const activeRuntime = await readlink(join(axonHome, "runtime", "current"));
    expect(activeRuntime).not.toBe("current");
    expect(stdout.arguments).toEqual([
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "safehouse-mcp.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "managed-config.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "tui-default-model.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "axon.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "axon-changelog.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "axon-update-notice.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "axon-auth.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "axon-litellm-onboarding.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "pi-org-telemetry.mjs"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "custom-agents.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "custom-workflows.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "custom-run.mjs"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "subagent-provider.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "model-recommender.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "session-naming.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "session-backup.mjs"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "web-search.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "compaction.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "request-context.mjs"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "t3-codemode-exposure.ts"),
      "--extension",
      join(axonHome, "runtime", activeRuntime, "pi", "extensions", "terminal-permissions.mjs"),
      "--skill",
      join(axonHome, "runtime", activeRuntime, "pi", "skills", "axon", "SKILL.md"),
      "--theme",
      join(axonHome, "runtime", activeRuntime, "pi", "themes", "axon-dark.json"),
      "--theme",
      join(axonHome, "runtime", activeRuntime, "pi", "themes", "axon-light.json"),
      // Select Axon's Safehouse connector without colliding with Pi's built-in /mcp.
      "--no-mcp",
      // Piped launches are not interactive, so no initial theme is chosen for them.
      "hello",
    ]);
    expect(stdout.arguments[1]).not.toContain("/current/");
    expect(stdout.arguments[3]).not.toContain("/current/");
    expect(stdout.arguments[5]).not.toContain("/current/");
    const paths = resolveAxonPaths({ AXON_HOME: axonHome });
    expect((await Bun.file(join(paths.pi, "settings.json")).json()).lastChangelogVersion).toBe(
      PI_INSTALL_VERSION,
    );
  });

  test("recovers dead Pi settings locks and explains live locks without debug mode", async () => {
    const axonHome = join(fixtureDirectory, "locked settings home");
    const environment = { AXON_HOME: axonHome, AXON_DEBUG: "0" };
    await installEmbeddedPiPackages(axonHome);
    // Seed verified package state so startup proceeds directly to settings preparation.
    const initial = runLauncher(["pi", "hello"], environment);
    const [initialStderr, initialStatus] = await Promise.all([
      new Response(initial.stderr).text(),
      initial.exited,
    ]);
    expect(initialStderr).toBe("");
    expect(initialStatus).toBe(0);

    // Required packages use the managed global lock, just like the launcher.
    const { piPackageLock: lockPath } = resolveAxonPaths(environment);
    await mkdir(lockPath);
    const owner = {
      createdAt: Date.now(),
      pid: 999_999_999,
      token: "private-lock-token",
    };
    await Bun.write(join(lockPath, "owner.json"), JSON.stringify(owner));
    const recovered = runLauncher(["pi", "hello"], environment);
    const [recoveredStdout, recoveredStderr, recoveredStatus] = await Promise.all([
      new Response(recovered.stdout).json() as Promise<{ arguments: string[] }>,
      new Response(recovered.stderr).text(),
      recovered.exited,
    ]);
    expect(recoveredStatus).toBe(0);
    expect(recoveredStdout.arguments.at(-1)).toBe("hello");
    expect(recoveredStderr).toBe("");
    expect(await Bun.file(join(lockPath, "owner.json")).exists()).toBe(false);

    // Live owners still block startup and receive the actionable warning.
    await mkdir(lockPath);
    const liveOwner = { ...owner, pid: process.pid };
    await Bun.write(join(lockPath, "owner.json"), JSON.stringify(liveOwner));
    const subprocess = runLauncher(["pi", "hello"], environment);
    const [stderr, status] = await Promise.all([
      new Response(subprocess.stderr).text(),
      subprocess.exited,
    ]);

    expect(status).toBe(123);
    expect(stderr).toContain("Could not prepare Axon's Pi startup settings safely");
    expect(stderr).toContain(`timed out waiting for lock: ${lockPath}`);
    expect(stderr).toContain(`owner process (PID ${process.pid}) is still running`);
    expect(stderr).toContain("Remediation: Wait for the other operation");
    expect(stderr).not.toContain("remove the abandoned lock automatically");
    expect(stderr).not.toContain("Run axon doctor pi");
    expect(stderr).not.toContain(owner.token);
    expect(stderr).not.toContain("launcher-fixture-session");
    expect(await Bun.file(join(lockPath, "owner.json")).json()).toEqual(liveOwner);
  }, 20_000);

  test("forwards Pi auth commands without setup arguments", async () => {
    const subprocess = runLauncher(["pi", "auth", "print-api-key", "--provider", "openai"]);
    const [stdout, exitCode] = await Promise.all([
      new Response(subprocess.stdout).json() as Promise<{ arguments: string[] }>,
      subprocess.exited,
    ]);

    expect(exitCode).toBe(0);
    expect(stdout.arguments).toEqual(["auth", "print-api-key", "--provider", "openai"]);
  });

  test("skips the organization MCP request for non-interactive launches", async () => {
    const axonHome = join(fixtureDirectory, "print home");
    await installEmbeddedPiPackages(axonHome);
    const subprocess = runLauncher(["pi", "-p", "hello"], {
      AXON_HOME: axonHome,
    });
    const [stdout, exitCode] = await Promise.all([
      new Response(subprocess.stdout).json() as Promise<{ arguments: string[] }>,
      subprocess.exited,
    ]);

    expect(exitCode).toBe(0);
    expect(stdout.arguments.slice(-2)).toEqual(["-p", "hello"]);
    expect(await Bun.file(join(axonHome, "pi-mcp-sync.json")).exists()).toBe(false);
  });

  test("keeps forwarded Pi package commands free of setup arguments", async () => {
    for (const userArguments of [
      ["install", "npm:user-package"],
      ["remove", "npm:user-package"],
      ["uninstall", "npm:user-package"],
      ["update", "npm:user-package"],
      ["update", "--extensions"],
      ["update", "--extension", "git:github.com/example/pi-tools"],
    ]) {
      const subprocess = runLauncher(["pi", ...userArguments]);
      const [stdout, exitCode] = await Promise.all([
        new Response(subprocess.stdout).json() as Promise<{ arguments: string[] }>,
        subprocess.exited,
      ]);

      expect(exitCode).toBe(0);
      expect(stdout.arguments).toEqual(userArguments);
    }
  });

  test("source runs use the developer's exact Pi version without touching global Pi", async () => {
    const home = join(fixtureDirectory, "dev home");
    const subprocess = runLauncher(["pi", "--help"], {
      AXON_HOME: home,
      AXON_PI_VERSION: DEVELOPMENT_VERSION,
      FAKE_PI_VERSION: DEVELOPMENT_VERSION,
    });
    const [stdout, status] = await Promise.all([
      new Response(subprocess.stdout).json() as Promise<{ arguments: string[] }>,
      subprocess.exited,
    ]);
    expect(status).toBe(0);
    expect(stdout.arguments).toEqual(["--help"]);
    expect(
      await Bun.file(
        join(home, "pi-runtime", DEVELOPMENT_VERSION, "node_modules", ".bin", "pi"),
      ).exists(),
    ).toBe(true);
  });

  test("doctor reports the isolated exact Pi executable without installing", async () => {
    await chmod(join(fixtureDirectory, ".axon"), 0o700);
    await installEmbeddedPiPackages(join(fixtureDirectory, ".axon"));
    const installed = runLauncher(["doctor", "pi"]);
    const [output, status] = await Promise.all([
      new Response(installed.stdout).text(),
      installed.exited,
    ]);
    expect(status).toBe(0);
    expect(output).toContain(`pi-runtime/${PI_INSTALL_VERSION}/node_modules/.bin/pi`);
    expect(output).toContain(`version ${PI_INSTALL_VERSION} (pinned)`);

    const absentHome = join(fixtureDirectory, "doctor missing home");
    await saveEncryptedSession(
      resolveAxonPaths({ AXON_HOME: absentHome, HOME: fixtureDirectory }),
      "launcher-fixture-session",
    );
    const absent = runLauncher(["doctor", "pi"], { AXON_HOME: absentHome });
    const [missingOutput, missingStatus] = await Promise.all([
      new Response(absent.stdout).text(),
      absent.exited,
    ]);
    expect(missingStatus).toBe(121);
    expect(missingOutput).toContain(`managed Pi ${PI_INSTALL_VERSION} is unavailable`);
    expect(await Bun.file(join(absentHome, "pi-runtime", PI_INSTALL_VERSION)).exists()).toBe(false);
  });

  test("doctor keeps diagnosing when Axon Safehouse cannot start", async () => {
    const home = join(fixtureDirectory, ".axon");
    await chmod(home, 0o700);
    await installEmbeddedPiPackages(home);
    // Without a cached Pi version, every Pi check would have to execute Pi.
    await rm(resolveAxonPaths({ AXON_HOME: home }).piExecutableState, { force: true });
    // A saved login with an unreachable backend: the Safehouse policy cannot be fetched.
    const subprocess = runLauncher(["doctor", "pi"], {
      AXON_SERVICE_ORIGIN: "http://127.0.0.1:9",
    });
    const [output, status] = await Promise.all([
      new Response(subprocess.stdout).text(),
      subprocess.exited,
    ]);
    expect(status).not.toBe(0);
    expect(output).toContain("Axon Safehouse unavailable:");
    // Checks that execute nothing still report; executions are skipped, never unsandboxed.
    expect(output).toContain("pi: executable check skipped: Axon Safehouse is unavailable");
    expect(output).toContain("pi: managed runtime check skipped: Axon Safehouse is unavailable");
    expect(output).toContain("pi package pi-provider-litellm:");
    expect(output).not.toContain(`version ${PI_INSTALL_VERSION} (pinned)`);
  });

  test("blocks Pi self-updates before resolving or installing Pi", async () => {
    for (const argumentsVector of [
      ["pi", "update"],
      ["pi", "update", "--self"],
      ["pi", "update", "--all"],
      ["pi", "update", "self"],
      ["pi", "update", "pi", "--extensions"],
      ["pi", "update", "--models"],
      ["pi", "update", "--self", "--extensions"],
    ]) {
      const subprocess = runLauncher(argumentsVector, {
        AXON_HOME: join(fixtureDirectory, "no installed Pi"),
      });
      const [stderr, status] = await Promise.all([
        new Response(subprocess.stderr).text(),
        subprocess.exited,
      ]);
      expect(status).toBe(120);
      expect(stderr).toContain("axon pi update is disabled");
    }
  });

  test("runs explicit Pi setup", async () => {
    const axonHome = join(fixtureDirectory, "setup home");
    const subprocess = runLauncher(["setup", "pi", "--sync-packages"], {
      AXON_HOME: axonHome,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text(),
      subprocess.exited,
    ]);

    expect(exitCode).toBe(0);
    for (const entry of normalizeManifestPackages(AXON_MANIFEST)) {
      expect(stderr).toContain(`Installing ${entry.configuredSource}...`);
    }
    expect(stdout).toContain("Pi resources ready:");
    expect(stdout).toContain(`Pi required packages ready: ${AXON_MANIFEST.pi.packages.length}`);
  });

  test("passes through the Pi child exit code", async () => {
    const subprocess = runLauncher(["pi", "--help"], {
      FAKE_EXIT_CODE: "42",
    });
    const [stdout, exitCode] = await Promise.all([
      new Response(subprocess.stdout).json() as Promise<{ arguments: string[] }>,
      subprocess.exited,
    ]);

    expect(exitCode).toBe(42);
    expect(stdout.arguments).toEqual(["--help"]);
  });

  test("lists and advertises only Pi, rejecting removed harness commands", async () => {
    const harnesses = runLauncher(["harnesses"]);
    const help = runLauncher(["--help"]);
    const removed = runLauncher(["opencode2"], {
      AXON_OPENCODE_BIN: fakeHarnessPath,
    });
    const removedDoctor = runLauncher(["doctor", "opencode"]);
    const removedOption = runLauncher(["uninstall", "--remove-profiles"]);
    const [harnessesOutput, helpOutput, removedStatus, doctorStatus, optionStatus] =
      await Promise.all([
        new Response(harnesses.stdout).text(),
        new Response(help.stdout).text(),
        removed.exited,
        removedDoctor.exited,
        removedOption.exited,
      ]);

    expect(await harnesses.exited).toBe(0);
    expect(harnessesOutput.trim()).toBe("pi");
    expect(await help.exited).toBe(0);
    expect(helpOutput).toContain("axon pi [pi arguments...]");
    expect(helpOutput).not.toContain("opencode");
    expect(removedStatus).toBe(120);
    expect(doctorStatus).toBe(120);
    expect(optionStatus).toBe(120);
  });

  test("re-raises a child termination signal", async () => {
    const axonHome = join(fixtureDirectory, "signal home");
    await installEmbeddedPiPackages(axonHome);
    const subprocess = runLauncher(["pi"], {
      AXON_HOME: axonHome,
      FAKE_SIGNAL: "SIGTERM",
    });

    await subprocess.exited;

    expect(subprocess.signalCode).toBe("SIGTERM");
    expect(subprocess.exitCode).toBeNull();
  });

  test("uses reserved launcher statuses before a harness starts", async () => {
    const unknown = runLauncher(["not-a-command"]);
    const missingExecutable = runLauncher(["pi"], {
      AXON_PI_BIN: join(fixtureDirectory, "missing"),
    });

    const [unknownStatus, missingStatus] = await Promise.all([
      unknown.exited,
      missingExecutable.exited,
    ]);

    expect(unknownStatus).toBe(120);
    expect(missingStatus).toBe(123);
  });
});
