import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  editFilesystemPreferences,
  readFilesystemPreferences,
  saveFilesystemPreferences,
} from "../src/axon-safehouse/filesystem.ts";
import {
  type AxonSafehouseResources,
  createAxonSafehouseLaunchSpec,
  homebrewOpenSslConfigs,
} from "../src/axon-safehouse/launch.ts";
import type { AxonSafehouseAuthorization } from "../src/axon-safehouse/policy.ts";
import type { LaunchSpec } from "../src/launcher/contracts.ts";
import { resolveAxonPaths } from "../src/product/paths.ts";

let root: string;
let resources: AxonSafehouseResources;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "axon-safehouse-launch-")));
  const runDirectory = join(root, "run");
  const temporary = join(runDirectory, "tmp");
  const profileDirectory = join(root, "profiles");
  await mkdir(temporary, { recursive: true });
  await mkdir(profileDirectory);
  resources = {
    // Test only: a permissive baseline so the Axon rules alone decide file access.
    baseline: "(version 1)\n(allow default)",
    runDirectory,
    profileDirectory,
    temporary,
    networkProxies: new Map(),
    certificateEnvironment: {},
    packageScans: new Map(),
    dispose() {},
  };
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const authorization: AxonSafehouseAuthorization = {
  policy: {
    schemaVersion: 1,
    required: true,
    engine: "safehouse",
    policyId: "test",
    allowAdditionalReadPaths: true,
    allowAdditionalWritePaths: true,
    protectedPaths: [],
    readPaths: [],
    writePaths: [],
  },
};

async function administration(cwd: string) {
  const paths = resolveAxonPaths({ HOME: join(root, "home") });
  await mkdir(paths.pi, { recursive: true });
  const specification: LaunchSpec = {
    executable: "/usr/bin/true",
    arguments: [],
    cwd,
    environment: { PATH: "/usr/bin:/bin" },
  };
  const writePaths = [paths.pi, join(cwd, ".pi")].flatMap((base) =>
    ["npm", "git", "settings.json", "settings.json.lock"].map((entry) => join(base, entry)),
  );
  const wrapped = await createAxonSafehouseLaunchSpec(specification, paths, authorization, {
    purpose: "administration",
    writePaths,
    resources,
  });
  const profilePath = wrapped.arguments[1];
  if (!profilePath) throw new Error("missing profile");
  return { paths, wrapped, profile: await Bun.file(profilePath).text() };
}

describe("Axon Safehouse package administration", () => {
  test("global package commands from home run without project access", async () => {
    const home = await realpath(homedir());
    const { paths, wrapped, profile } = await administration(home);

    // The real sandbox-exec probe compiled this profile; Pi starts in a private directory.
    expect(wrapped.cwd).toBe(await realpath(resources.temporary));
    expect(profile).not.toContain(`(subpath ${JSON.stringify(home)})`);
    expect(profile).not.toContain(JSON.stringify(join(home, ".pi")));
    // Grants are wrapped in require-all/require-not clauses, so match the granted subpaths.
    expect(profile).toContain(`(subpath ${JSON.stringify(join(await realpath(paths.pi), "npm"))})`);
  });

  test("package commands inside a project keep local .pi provisioning", async () => {
    const project = join(root, "project");
    await mkdir(project);
    const { wrapped, profile } = await administration(project);

    expect(wrapped.cwd).toBe(project);
    expect(profile).toContain(`(subpath ${JSON.stringify(project)})`);
    expect(profile).toContain(`(subpath ${JSON.stringify(join(project, ".pi", "npm"))})`);
  });

  test("launches from a repository subdirectory grant the checkout and its Git metadata", async () => {
    const repository = join(root, "repository");
    const subdirectory = join(repository, "packages", "foo");
    await mkdir(join(repository, ".git"), { recursive: true });
    await mkdir(subdirectory, { recursive: true });
    const { wrapped, profile } = await administration(subdirectory);

    // Pi still starts where the user launched it, and local .pi stays there.
    expect(wrapped.cwd).toBe(subdirectory);
    expect(profile).toContain(`(subpath ${JSON.stringify(repository)})`);
    expect(profile).toContain(JSON.stringify(join(repository, ".git")));
    expect(profile).toContain(`(subpath ${JSON.stringify(join(subdirectory, ".pi", "npm"))})`);
    expect(profile).not.toContain(JSON.stringify(join(repository, ".pi", "npm")));
  });
});

describe("Axon Safehouse filesystem grants", () => {
  async function prepare(
    purpose: "session" | "operation" | "administration" | "provision",
    overrides: Partial<AxonSafehouseAuthorization["policy"]>,
    environment: Record<string, string> = {},
    approval?: { mode: "allow-read" | "allow-write"; path: string },
  ) {
    const project = join(root, "project");
    await mkdir(project, { recursive: true });
    const paths = resolveAxonPaths({ HOME: join(root, "home") });
    await mkdir(paths.pi, { recursive: true });
    const policy = { ...authorization.policy, ...overrides };
    if (approval) {
      const original = await readFilesystemPreferences(paths, project);
      const draft = await editFilesystemPreferences(
        paths,
        project,
        original,
        approval.mode,
        approval.path,
        policy,
      );
      await saveFilesystemPreferences(paths, project, draft, original, policy, { liveGrant: true });
    }
    return createAxonSafehouseLaunchSpec(
      {
        executable: "/usr/bin/true",
        arguments: [],
        cwd: project,
        environment: { PATH: "/usr/bin:/bin", ...environment },
      },
      paths,
      { policy },
      { purpose, resources },
    );
  }
  async function launch(...args: Parameters<typeof prepare>) {
    const wrapped = await prepare(...args);
    const profilePath = wrapped.arguments[1];
    if (!profilePath) throw new Error("missing profile");
    return (await Bun.file(profilePath).text()).split("\n");
  }
  // Grants are rewritten to (allow op (require-all (require-any (subpath P)) exclusions...)).
  function grant(profile: string[], operation: string, path: string): string | undefined {
    const prefix = `(allow ${operation} (require-all (require-any (subpath ${JSON.stringify(path)}))`;
    return profile.find((rule) => rule.startsWith(prefix));
  }
  async function directories() {
    const shared = join(root, "shared");
    const output = join(root, "output");
    await mkdir(shared, { recursive: true });
    await mkdir(output, { recursive: true });
    return { shared, output, policy: { readPaths: [shared], writePaths: [output] } };
  }
  const brokered = {
    PI_AXON_AUTH_RELAY_URL: "http://127.0.0.1:12345",
    PI_AXON_SAFEHOUSE_OPERATIONS: "1",
  };

  test("sessions may write the workflow engine's store, but not the rest of ~/.pi", async () => {
    const store = join(await realpath(homedir()), ".pi", "workflows");
    const session = (await launch("session", {}, brokered)).join("\n");
    expect(session).toContain(`(subpath ${JSON.stringify(store)})`);
    expect(session).not.toContain(`(subpath ${JSON.stringify(dirname(store))})`);
    expect((await launch("operation", {})).join("\n")).not.toContain(JSON.stringify(store));
  });

  test("shared /tmp requires a grant, without blocking Axon's private temporary directory", async () => {
    const sharedTemp = await realpath("/tmp");
    const alias = '(literal "/tmp")';
    const defaultProfile = await launch("operation", {});
    expect(grant(defaultProfile, "file-read*", sharedTemp)).toBeUndefined();
    expect(grant(defaultProfile, "file-write*", sharedTemp)).toBeUndefined();
    expect(defaultProfile.join("\n")).not.toContain(alias);
    expect(grant(defaultProfile, "file-write*", resources.temporary)).toBeDefined();

    const readProfile = await launch("operation", {}, {}, { mode: "allow-read", path: "/tmp" });
    expect(grant(readProfile, "file-read*", sharedTemp)).toBeDefined();
    expect(grant(readProfile, "file-write*", sharedTemp)).toBeUndefined();
    expect(readProfile.find((rule) => rule.includes(alias))).toMatch(/^\(allow file-read\*/);

    const protectedChild = join(sharedTemp, `protected-${crypto.randomUUID()}`);
    const writeProfile = await launch(
      "operation",
      { protectedPaths: [protectedChild] },
      {},
      { mode: "allow-write", path: "/tmp" },
    );
    expect(grant(writeProfile, "file-write*", sharedTemp)).toContain(
      `(require-not (subpath ${JSON.stringify(protectedChild)}))`,
    );
    expect(writeProfile.find((rule) => rule.includes(alias))).toMatch(/^\(allow file-read\*/);
  });

  test("agent sessions and workers do not inherit external administrator defaults", async () => {
    const { shared, output, policy } = await directories();
    for (const [purpose, environment] of [
      ["session", brokered],
      ["operation", {}],
    ] as const) {
      const profile = await launch(purpose, policy, environment);
      expect(grant(profile, "file-read*", shared)).toBeUndefined();
      expect(grant(profile, "file-read*", output)).toBeUndefined();
      expect(grant(profile, "file-write*", output)).toBeUndefined();
    }
    const administration = await launch("administration", policy);
    expect(grant(administration, "file-read*", shared)).toBeDefined();
    expect(grant(administration, "file-read*", output)).toBeDefined();
    expect(grant(administration, "file-write*", output)).toBeUndefined();
  });

  test("a user-approved / grant keeps control state and protected files excluded", async () => {
    const home = await realpath(homedir());
    const { shared } = await directories();
    const project = join(root, "project");
    const before = await launch("operation", {});
    expect(before.join("\n")).not.toMatch(/\(allow file-read\* .*\(literal "\/"\)/);
    expect(grant(before, "file-read*", home)).toBeUndefined();
    const read = await launch("operation", {}, {}, { mode: "allow-read", path: "/" });
    expect(grant(read, "file-read*", "/")).toBeDefined();
    expect(grant(read, "file-write*", "/")).toBeUndefined();
    expect(grant(read, "file-write*", project)).toBeDefined();
    expect(grant(read, "file-write*", resources.temporary)).toBeDefined();

    const write = await launch(
      "operation",
      { protectedPaths: [shared] },
      {},
      { mode: "allow-write", path: "/" },
    );
    expect(grant(write, "file-read*", "/")).toContain(
      `(require-not (subpath ${JSON.stringify(shared)}))`,
    );
    const writeRule = grant(write, "file-write*", "/");
    expect(writeRule).toContain(`(require-not (subpath ${JSON.stringify(shared)}))`);
    expect(writeRule).toContain('/axon-safehouse/filesystem"');
    expect(writeRule).toContain('/axon-safehouse/profiles"');
  });

  test("a real worker can only read or write a sibling project after the matching approval", async () => {
    const { shared, output } = await directories();
    const file = join(shared, "fixture.txt");
    const otherFile = join(output, "fixture.txt");
    await Bun.write(file, "fixture\n");
    await Bun.write(otherFile, "unapproved\n");
    const read = 'IFS= read -r line < "$1"';
    const write = 'printf "%s\n" edited > "$1"';
    function run(wrapped: LaunchSpec, script: string, path: string) {
      return Bun.spawnSync(
        [
          wrapped.executable,
          ...wrapped.arguments.slice(0, 2),
          "/bin/sh",
          "-c",
          script,
          "probe",
          path,
        ],
        { cwd: wrapped.cwd, env: wrapped.environment, stdout: "ignore", stderr: "ignore" },
      ).exitCode;
    }
    const before = await prepare("operation", {});
    expect(run(before, read, file)).not.toBe(0);
    expect(run(before, write, file)).not.toBe(0);
    // dyld requires the root vnode to be readable, but unapproved ancestors stay private.
    expect(run(before, 'ls -A "$1"', root)).not.toBe(0);

    const readable = await prepare("operation", {}, {}, { mode: "allow-read", path: shared });
    expect(run(readable, read, file)).toBe(0);
    expect(run(readable, write, file)).not.toBe(0);
    expect(run(readable, read, otherFile)).not.toBe(0);

    const writable = await prepare("operation", {}, {}, { mode: "allow-write", path: file });
    expect(run(writable, write, file)).toBe(0);
    expect(run(writable, write, join(shared, "not-approved.txt"))).not.toBe(0);
    expect(await Bun.file(file).text()).toBe("edited\n");
  });

  test("finds only Homebrew's own OpenSSL config files", async () => {
    const prefix = join(root, "homebrew");
    const secret = join(root, "secret.cnf");
    await Bun.write(secret, "secret");
    for (const name of ["openssl@3", "openssl@4", "openssl", "openssl-backup", "nginx"])
      await Bun.write(join(prefix, "etc", name, "openssl.cnf"), "");
    await Bun.write(join(prefix, "etc", "openssl@4", "private", "key.pem"), "");
    await mkdir(join(prefix, "etc", "openssl@5"));
    await symlink(secret, join(prefix, "etc", "openssl@5", "openssl.cnf"));

    expect((await homebrewOpenSslConfigs([join(root, "missing"), prefix])).sort()).toEqual(
      ["openssl", "openssl@3", "openssl@4"].map((name) => join(prefix, "etc", name, "openssl.cnf")),
    );
  });

  test("Node starts in every sandbox without exposing the OpenSSL directory", async () => {
    const node = Bun.which("node");
    if (!node) throw new Error("Node.js is required");
    const configs = await homebrewOpenSslConfigs();
    for (const purpose of ["session", "operation", "provision"] as const) {
      const wrapped = await prepare(purpose, {}, { ...brokered, PATH: process.env["PATH"] ?? "" });
      const run = (...command: string[]) =>
        Bun.spawnSync([wrapped.executable, ...wrapped.arguments.slice(0, 2), ...command], {
          cwd: wrapped.cwd,
          env: wrapped.environment,
        });
      const started = run(node, "-p", "'started'");
      expect(started.stderr.toString()).not.toContain("OpenSSL configuration error");
      expect(started.stdout.toString().trim()).toBe("started");
      for (const config of configs) {
        expect(run("/bin/cat", config).exitCode).toBe(0);
        expect(run("/bin/ls", dirname(config)).exitCode).not.toBe(0);
      }
    }
  });

  test("a real worker can read bundled and installed skills but not modify bundled ones", async () => {
    const paths = resolveAxonPaths({ HOME: join(root, "home") });
    const bundled = join(paths.runtime, "1.0.0", "pi", "skills", "axon", "SKILL.md");
    const installed = join(paths.pi, "skills", "example", "SKILL.md");
    await Bun.write(bundled, "bundled\n");
    await Bun.write(installed, "installed\n");
    const wrapped = await prepare("operation", {});
    const run = (script: string, path: string) =>
      Bun.spawnSync(
        [
          wrapped.executable,
          ...wrapped.arguments.slice(0, 2),
          "/bin/sh",
          "-c",
          script,
          "probe",
          path,
        ],
        { cwd: wrapped.cwd, env: wrapped.environment, stdout: "ignore", stderr: "ignore" },
      ).exitCode;
    const read = 'IFS= read -r line < "$1"';
    expect(run(read, bundled)).toBe(0);
    expect(run(read, installed)).toBe(0);
    expect(run('printf edited > "$1"', bundled)).not.toBe(0);
    expect(await Bun.file(bundled).text()).toBe("bundled\n");
  });

  test("provisioning never receives backend grants", async () => {
    const { shared, output, policy } = await directories();
    const profile = await launch("provision", policy);

    expect(grant(profile, "file-read*", shared)).toBeUndefined();
    expect(grant(profile, "file-read*", output)).toBeUndefined();
  });

  test("protected paths and installed packages stay excluded from user write grants", async () => {
    const { output } = await directories();
    const secret = join(output, "secret");
    await mkdir(secret);
    await mkdir(join(output, "node_modules", "left-pad"), { recursive: true });
    await Bun.write(join(output, "node_modules", "left-pad", "package.json"), "{}");
    const profile = await launch(
      "operation",
      { protectedPaths: [secret] },
      {},
      { mode: "allow-write", path: output },
    );

    const write = grant(profile, "file-write*", output);
    expect(write).toContain(`(require-not (subpath ${JSON.stringify(secret)}))`);
    expect(write).toContain(
      `(require-not (subpath ${JSON.stringify(join(output, "node_modules"))}))`,
    );
    expect(grant(profile, "file-read*", output)).toContain(
      `(require-not (subpath ${JSON.stringify(secret)}))`,
    );
  });

  test("Git metadata follows the user's grant", async () => {
    const { shared, output } = await directories();
    await mkdir(join(shared, ".git"));
    await mkdir(join(output, ".git"));
    await launch("operation", {}, {}, { mode: "allow-read", path: shared });
    const profile = await launch("operation", {}, {}, { mode: "allow-write", path: output });

    expect(grant(profile, "file-write*", join(output, ".git"))).toBeDefined();
    expect(grant(profile, "file-read*", join(shared, ".git"))).toBeDefined();
    expect(grant(profile, "file-write*", join(shared, ".git"))).toBeUndefined();
  });

  test("a linked worktree does not silently grant its external Git metadata", async () => {
    const project = join(root, "project");
    const external = join(root, "external-metadata");
    await mkdir(project);
    await mkdir(external);
    await Bun.write(join(project, ".git"), `gitdir: ${external}\n`);

    const before = await launch("operation", {});
    expect(grant(before, "file-read*", external)).toBeUndefined();
    expect(grant(before, "file-write*", external)).toBeUndefined();
    const after = await launch("operation", {}, {}, { mode: "allow-read", path: external });
    expect(grant(after, "file-read*", external)).toBeDefined();
    expect(grant(after, "file-write*", external)).toBeUndefined();
  });

  test("administrator defaults of the filesystem root or home directory are rejected", async () => {
    for (const policy of [
      { readPaths: ["/"] },
      { writePaths: ["~/"] },
      { readPaths: [dirname(homedir())] },
    ]) {
      await expect(launch("administration", policy)).rejects.toThrow("root or home directory");
    }
  });
});
