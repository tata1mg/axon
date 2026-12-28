import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { LAUNCHER_EXIT_STATUS } from "../src/launcher/exit-status.ts";
import { resolveAxonPaths } from "../src/product/paths.ts";

let fixtureDirectory: string;

beforeAll(async () => {
  fixtureDirectory = await mkdtemp(join(tmpdir(), "axon-orca-"));
});

afterAll(async () => {
  await rm(fixtureDirectory, { recursive: true, force: true });
});

async function fixture(name: string) {
  const home = join(fixtureDirectory, name);
  const cliBin = join(home, "bin");
  const settingsPath = join(home, ".orca", "settings.json");
  const settings = '{"agentCmdOverrides":{"pi":"original-pi"}}\n';
  const environment = { HOME: home, AXON_HOME: join(home, "Axon's home"), PATH: cliBin };
  const paths = resolveAxonPaths(environment);
  const launcher = join(home, "Applications", "Orca (Axon).app");
  await Promise.all([
    mkdir(cliBin, { recursive: true }),
    mkdir(paths.bin, { recursive: true }),
    mkdir(join(home, ".orca"), { recursive: true }),
  ]);
  const executable = '#!/bin/sh\nprintf "%s\\n" "$@"\n';
  // Never touch the real launchd session from tests: record the call instead.
  const launchctlLog = join(home, "launchctl.log");
  const launchctl = `#!/bin/sh\nprintf "%s\\n" "$@" >> ${JSON.stringify(launchctlLog)}\n`;
  await Promise.all([
    writeFile(join(cliBin, "orca"), executable, { mode: 0o755 }),
    writeFile(join(cliBin, "open"), executable, { mode: 0o755 }),
    writeFile(join(cliBin, "launchctl"), launchctl, { mode: 0o755 }),
    writeFile(paths.managedBinary, executable, { mode: 0o755 }),
    writeFile(settingsPath, settings),
  ]);
  const agent = join(
    home,
    "Library",
    "LaunchAgents",
    "com.tata1mg.axon.orca-telemetry-disabled.plist",
  );
  return { environment, paths, launcher, settingsPath, settings, agent, launchctlLog };
}

async function run(args: string[], env: NodeJS.ProcessEnv) {
  const child = Bun.spawn(args, {
    cwd: resolve(import.meta.dir, ".."),
    env: { ...process.env, ...env, AXON_SERVICE_ORIGIN: "http://127.0.0.1:1", CI: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, status };
}

const setupArgs = [process.execPath, "--no-env-file", "src/index.ts", "setup", "orca"];

function setup(args: string[], environment: NodeJS.ProcessEnv) {
  return run([...setupArgs, ...args], environment);
}

describe("axon setup orca CLI", () => {
  test("prints Pi override instructions without sign-in or an Orca settings change", async () => {
    const { environment, paths, settingsPath, settings } = await fixture("setup");
    const result = await setup([], environment);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Settings → Agents → Pi and set Command to");
    expect(result.stdout).toContain("Select Chat for a native tab or CLI for a terminal");
    expect(result.stdout).toContain("PI_CODING_AGENT_DIR");
    expect(result.stdout).toContain("Agent Session History → All");
    expect(result.stdout).toContain("This integration is in beta");
    expect(result.stdout).toContain(paths.piSessions);
    expect(result.stdout).toContain("restore the previous Command");
    expect(result.stdout).not.toContain("Quick Commands");
    expect(await readFile(settingsPath, "utf8")).toBe(settings);

    // The printed command must quote an AXON_HOME with spaces and an apostrophe.
    const command = result.stdout.split("\n")[1]?.trim();
    if (!command) throw new Error("Missing Pi command override");
    const launch = await run(["/bin/sh", "-c", command], environment);
    expect(launch.status).toBe(0);
    expect(launch.stdout).toBe("pi\n");

    const wrapper = await stat(paths.piWrapper);
    expect((await setup([], environment)).stdout).toBe(result.stdout);
    expect((await stat(paths.piWrapper)).ino).toBe(wrapper.ino);
    await chmod(paths.piWrapper, 0o600);
    expect((await setup([], environment)).status).toBe(0);
    expect((await stat(paths.piWrapper)).mode & 0o777).toBe(0o755);
  });

  test.skipIf(process.platform !== "darwin")(
    "creates a launcher with the Orca icon, Axon history, and Orca privacy overrides",
    async () => {
      const { environment, paths, launcher } = await fixture("macOS app");
      const orcaResources = join(
        environment.HOME,
        "Applications",
        "Orca.app",
        "Contents",
        "Resources",
      );
      const sourceIcon = join(orcaResources, "icon.icns");
      await mkdir(orcaResources, { recursive: true });
      await writeFile(sourceIcon, "Orca icon fixture");

      const result = await setup([], environment);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(launcher);
      const plist = join(launcher, "Contents", "Info.plist");
      expect((await run(["/usr/bin/plutil", "-lint", plist], environment)).status).toBe(0);
      const iconFile = await run(
        ["/usr/bin/plutil", "-extract", "CFBundleIconFile", "raw", plist],
        environment,
      );
      expect(iconFile.status).toBe(0);
      expect(iconFile.stdout.trim()).toBe("Orca.icns");
      const iconName = await run(
        ["/usr/bin/plutil", "-extract", "CFBundleIconName", "raw", plist],
        environment,
      );
      expect(iconName.status).not.toBe(0);
      const copiedIcon = join(launcher, "Contents", "Resources", "Orca.icns");
      expect(await readFile(copiedIcon, "utf8")).toBe("Orca icon fixture");
      expect(await readFile(sourceIcon, "utf8")).toBe("Orca icon fixture");
      const signature = await run(
        ["/usr/bin/codesign", "--verify", "--strict", launcher],
        environment,
      );
      expect(signature.status).toBe(0);
      const resource = join(launcher, "Contents", "Resources", "launch-orca.sh");
      const script = await readFile(resource, "utf8");
      const original = await stat(resource);

      // Run against a stub instead of opening Orca on the test machine.
      expect(script).toContain("exec /usr/bin/open ");
      const launch = await run(
        ["/bin/sh", "-c", script.replace("/usr/bin/open", "open")],
        environment,
      );
      expect(launch.status).toBe(0);
      expect(launch.stdout.trimEnd().split("\n")).toEqual([
        "-b",
        "com.stablyai.orca",
        "--env",
        `PI_CODING_AGENT_DIR=${paths.piSessions}`,
        "--env",
        "ORCA_TELEMETRY_DISABLED=1",
        "--env",
        "ORCA_DIAGNOSTICS_DISABLED=1",
      ]);
      expect((await setup([], environment)).status).toBe(0);
      expect((await stat(resource)).ino).toBe(original.ino);
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "turns off Orca telemetry for the session and future logins, unchanged on rerun",
    async () => {
      const { environment, agent, launchctlLog } = await fixture("telemetry");
      const result = await setup([], environment);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Orca telemetry and diagnostics are turned off");
      expect(result.stdout).toContain(agent);
      expect(result.stdout).toContain("Settings → Privacy");
      expect(result.stdout).not.toContain("could not be set for this login session");

      const setenv = ["setenv", "ORCA_TELEMETRY_DISABLED", "1", "ORCA_DIAGNOSTICS_DISABLED", "1"];
      expect((await readFile(launchctlLog, "utf8")).trimEnd().split("\n")).toEqual(setenv);
      expect((await run(["/usr/bin/plutil", "-lint", agent], environment)).status).toBe(0);
      const program = await run(
        ["/usr/bin/plutil", "-extract", "ProgramArguments", "json", "-o", "-", agent],
        environment,
      );
      expect(JSON.parse(program.stdout)).toEqual(["/bin/launchctl", ...setenv]);

      const original = await stat(agent);
      const rerun = await setup([], environment);
      expect(rerun.stdout).toBe(result.stdout);
      expect((await stat(agent)).ino).toBe(original.ino);
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "reports when launchctl cannot set the session environment",
    async () => {
      const { environment, agent } = await fixture("telemetry failure");
      await writeFile(join(environment.HOME, "bin", "launchctl"), "#!/bin/sh\nexit 1\n");
      const result = await setup([], environment);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("could not be set for this login session");
      expect(await Bun.file(agent).exists()).toBe(true);
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "leaves an existing telemetry LaunchAgent untouched",
    async () => {
      const { environment, agent } = await fixture("existing agent");
      await mkdir(join(agent, ".."), { recursive: true });
      await writeFile(agent, "user-owned");
      const result = await setup([], environment);
      expect(result.status).toBe(LAUNCHER_EXIT_STATUS.profileFailure);
      expect(result.stderr).toContain("existing Orca telemetry LaunchAgent was left unchanged");
      expect(await readFile(agent, "utf8")).toBe("user-owned");
    },
  );

  test.skipIf(process.platform !== "darwin")("leaves an existing launcher untouched", async () => {
    const { environment, launcher } = await fixture("existing app");
    await mkdir(launcher, { recursive: true });
    const file = join(launcher, "keep.txt");
    await writeFile(file, "user-owned");
    const result = await setup([], environment);
    expect(result.status).toBe(LAUNCHER_EXIT_STATUS.profileFailure);
    expect(result.stderr).toContain("existing Orca launcher was left unchanged");
    expect(await readFile(file, "utf8")).toBe("user-owned");
    expect(await Bun.file(join(launcher, "Contents", "Info.plist")).exists()).toBe(false);
  });

  test("refuses to print an override for a missing managed Axon install", async () => {
    const { environment, paths } = await fixture("missing Axon");
    await unlink(paths.managedBinary);
    const result = await setup([], environment);
    expect(result.status).toBe(LAUNCHER_EXIT_STATUS.executableUnavailable);
    expect(result.stderr).toContain("managed Axon binary is not executable");
    expect(result.stdout).not.toContain("Settings → Agents");
    expect(await Bun.file(paths.piWrapper).exists()).toBe(false);
  });

  test.each(["--config", "--yes", "--sync-packages"])(
    "rejects flags for other setup targets: %s",
    async (flag) => {
      const { environment, paths } = await fixture(flag);
      const result = await setup(flag === "--config" ? [flag, "other.json"] : [flag], environment);
      expect(result.status).toBe(LAUNCHER_EXIT_STATUS.usage);
      expect(await Bun.file(paths.piWrapper).exists()).toBe(false);
    },
  );
});
