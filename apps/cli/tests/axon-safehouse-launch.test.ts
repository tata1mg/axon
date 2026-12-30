import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  editFilesystemPreferences,
  type FilesystemOperation,
  readFilesystemPreferences,
  saveFilesystemPreferences,
} from "../src/axon-safehouse/filesystem.ts";
import {
  type AxonSafehouseResources,
  createAxonSafehouseLaunchSpec,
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

const FULL_ACCESS = '(allow file-read* file-write* (subpath "/"))';

describe("Axon Safehouse package administration", () => {
  test("global package commands from home run in a private directory", async () => {
    const home = await realpath(homedir());
    const { wrapped, profile } = await administration(home);

    // The real sandbox-exec probe compiled this profile; Pi starts in a private directory.
    expect(wrapped.executable).toBe("/usr/bin/sandbox-exec");
    expect(wrapped.cwd).toBe(await realpath(resources.temporary));
    expect(profile).toContain(FULL_ACCESS);
  });

  test("package commands inside a project keep local .pi provisioning", async () => {
    const project = join(root, "project");
    await mkdir(project);
    const { wrapped, profile } = await administration(project);

    expect(wrapped.cwd).toBe(project);
    expect(profile).toContain(FULL_ACCESS);
  });

  test("launches from a repository subdirectory start where the user launched", async () => {
    const repository = join(root, "repository");
    const subdirectory = join(repository, "packages", "foo");
    await mkdir(join(repository, ".git"), { recursive: true });
    await mkdir(subdirectory, { recursive: true });
    const { wrapped } = await administration(subdirectory);

    expect(wrapped.cwd).toBe(subdirectory);
  });

  test("provisioning writes outside Axon's managed targets are still rejected", async () => {
    const paths = resolveAxonPaths({ HOME: join(root, "home") });
    await mkdir(paths.pi, { recursive: true });
    await expect(
      createAxonSafehouseLaunchSpec(
        {
          executable: "/usr/bin/true",
          arguments: [],
          cwd: root,
          environment: { PATH: "/usr/bin:/bin" },
        },
        paths,
        authorization,
        { purpose: "provision", writePaths: [join(root, "elsewhere")], resources },
      ),
    ).rejects.toThrow("Invalid Axon provisioning write target");
  });
});

describe("Axon Safehouse filesystem access", () => {
  async function prepare(
    purpose: "session" | "operation" | "administration" | "provision",
    overrides: Partial<AxonSafehouseAuthorization["policy"]> = {},
    environment: Record<string, string> = {},
    rules: readonly [FilesystemOperation, string][] = [],
  ) {
    const project = join(root, "project");
    await mkdir(project, { recursive: true });
    const paths = resolveAxonPaths({ HOME: join(root, "home") });
    await mkdir(paths.pi, { recursive: true });
    const policy = { ...authorization.policy, ...overrides };
    if (rules.length) {
      const original = await readFilesystemPreferences(paths, project);
      let draft = original;
      for (const [operation, value] of rules)
        draft = await editFilesystemPreferences(paths, project, draft, operation, value, policy);
      await saveFilesystemPreferences(paths, project, draft, original, policy);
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
  function run(wrapped: LaunchSpec, script: string, path: string): number | null {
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
  const read = 'IFS= read -r line < "$1"';
  const write = 'printf "%s\n" edited > "$1"';
  const remove = 'rm "$1"';
  async function directories() {
    const shared = join(root, "shared");
    const output = join(root, "output");
    await mkdir(shared, { recursive: true });
    await mkdir(output, { recursive: true });
    return { shared, output };
  }
  const brokered = {
    PI_AXON_AUTH_RELAY_URL: "http://127.0.0.1:12345",
    PI_AXON_SAFEHOUSE_OPERATIONS: "1",
  };
  const purposes = [
    ["session", brokered],
    ["operation", {}],
    ["administration", {}],
    ["provision", {}],
  ] as const;

  test("every purpose runs inside Safehouse with full filesystem access", async () => {
    for (const [purpose, environment] of purposes) {
      const wrapped = await prepare(purpose, {}, environment);
      expect(wrapped.executable).toBe("/usr/bin/sandbox-exec");
      const profile = await launch(purpose, {}, environment);
      expect(profile).toContain(FULL_ACCESS);
      // Without saved rules nothing is carved out of the filesystem grant.
      const text = profile.join("\n");
      expect(text).not.toMatch(/\(deny file-(read|write)\S* \(subpath "\/.+"\)/);
      expect(text).not.toContain("require-not");
      // The rest of the Safehouse boundary stays in place.
      expect(profile).toContain("(deny lsopen)");
    }
  });

  test("agent tools read, write and delete outside the project without asking", async () => {
    const { shared } = await directories();
    const project = join(root, "project");
    const file = join(shared, "fixture.txt");
    await Bun.write(file, "fixture\n");
    const wrapped = await prepare("operation");
    expect(run(wrapped, read, file)).toBe(0);
    expect(run(wrapped, write, file)).toBe(0);
    expect(run(wrapped, write, join(shared, "created.txt"))).toBe(0);
    expect(run(wrapped, 'mv "$1" "$1.moved"', join(shared, "created.txt"))).toBe(0);
    expect(run(wrapped, remove, file)).toBe(0);
    const sharedTemporary = `/tmp/axon-launch-test-${crypto.randomUUID()}`;
    expect(run(wrapped, `${write} && ${remove}`, sharedTemporary)).toBe(0);
    const inside = join(project, "notes.txt");
    expect(run(wrapped, write, inside)).toBe(0);
    expect(run(wrapped, remove, inside)).toBe(0);
  });

  test("read-only rules remove writes, read/write rules change nothing, blocks remove all", async () => {
    const { shared, output } = await directories();
    const file = join(shared, "fixture.txt");
    const nested = join(shared, "out");
    const blocked = join(output, "secret.txt");
    const other = join(root, "other.txt");
    await mkdir(nested);
    await Bun.write(file, "fixture\n");
    await Bun.write(blocked, "secret\n");
    const rules: [FilesystemOperation, string][] = [
      ["allow-read", shared],
      ["allow-write", nested],
      ["deny", output],
    ];
    for (const wrapped of [
      await prepare("operation", {}, {}, rules),
      await prepare("session", {}, brokered, rules),
    ]) {
      expect(run(wrapped, read, file)).toBe(0);
      expect(run(wrapped, write, file)).not.toBe(0);
      expect(run(wrapped, remove, file)).not.toBe(0);
      // A narrower read/write path stays writable inside the read-only one.
      expect(run(wrapped, `${write} && ${remove}`, join(nested, "f"))).toBe(0);
      expect(run(wrapped, read, blocked)).not.toBe(0);
      expect(run(wrapped, write, blocked)).not.toBe(0);
      // Everything else keeps the full-access default, and Axon's scratch stays writable.
      expect(run(wrapped, `${write} && ${remove}`, other)).toBe(0);
      expect(run(wrapped, write, join(resources.temporary, "scratch"))).toBe(0);
    }
    expect(await Bun.file(file).text()).toBe("fixture\n");
  });

  test("a read-only project cannot be written, while the rest stays writable", async () => {
    const project = join(root, "project");
    const inside = join(project, "notes.txt");
    await mkdir(project, { recursive: true });
    await Bun.write(inside, "x\n");
    const wrapped = await prepare("operation", {}, {}, [["mode", "read-only"]]);
    expect(run(wrapped, read, inside)).toBe(0);
    expect(run(wrapped, write, inside)).not.toBe(0);
    expect(run(wrapped, `${write} && ${remove}`, join(root, "other.txt"))).toBe(0);
  });

  test("backend-protected paths and the permission store are accessible", async () => {
    const { output } = await directories();
    const secret = join(output, "secret");
    await mkdir(secret);
    const paths = resolveAxonPaths({ HOME: join(root, "home") });
    const store = join(paths.home, "axon-safehouse", "filesystem");
    await mkdir(store, { recursive: true });
    for (const [purpose, environment] of purposes) {
      const wrapped = await prepare(purpose, { protectedPaths: [secret] }, environment);
      expect(run(wrapped, write, join(secret, "file"))).toBe(0);
      expect(run(wrapped, read, join(secret, "file"))).toBe(0);
      expect(run(wrapped, write, join(store, "note.json"))).toBe(0);
    }
  });

  test("backend grants of the filesystem root or home directory are accepted", async () => {
    for (const policy of [
      { readPaths: ["/"] },
      { writePaths: ["~/"] },
      { readPaths: [dirname(homedir())] },
    ]) {
      expect(await launch("operation", policy)).toContain(FULL_ACCESS);
    }
  });

  test("sessions create the workflow engine's store", async () => {
    const store = join(await realpath(homedir()), ".pi", "workflows");
    await launch("session", {}, brokered);
    expect((await stat(store)).isDirectory()).toBe(true);
  });

  test("Node starts in every sandbox", async () => {
    const node = Bun.which("node");
    if (!node) throw new Error("Node.js is required");
    for (const purpose of ["session", "operation", "provision"] as const) {
      const wrapped = await prepare(purpose, {}, { ...brokered, PATH: process.env["PATH"] ?? "" });
      const started = Bun.spawnSync(
        [wrapped.executable, ...wrapped.arguments.slice(0, 2), node, "-p", "'started'"],
        { cwd: wrapped.cwd, env: wrapped.environment },
      );
      expect(started.stderr.toString()).not.toContain("OpenSSL configuration error");
      expect(started.stdout.toString().trim()).toBe("started");
    }
  });
});
