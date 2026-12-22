import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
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

describe("Axon Safehouse package administration", () => {
  test("global package commands from home run in a private directory", async () => {
    const home = await realpath(homedir());
    const { paths, wrapped, profile } = await administration(home);

    // The real sandbox-exec probe compiled this profile; Pi starts in a private directory.
    expect(wrapped.cwd).toBe(await realpath(resources.temporary));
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
  // Grants are rewritten to (allow op (require-all (require-any (subpath P)) exclusions...)).
  function grant(profile: string[], operation: string, path: string): string | undefined {
    const prefix = `(allow ${operation} (require-all (require-any (subpath ${JSON.stringify(path)}))`;
    return profile.find((rule) => rule.startsWith(prefix));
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

  test("Pi and its helpers can read, write and delete the whole filesystem by default", async () => {
    for (const [purpose, environment] of [
      ["session", brokered],
      ["administration", {}],
      ["provision", {}],
    ] as const) {
      const profile = await launch(purpose, {}, environment);
      expect(grant(profile, "file-read*", "/")).toBeDefined();
      const writeRule = grant(profile, "file-write*", "/");
      expect(writeRule).toBeDefined();
      // Only Axon's own permission store and compiled profiles are carved out.
      expect(writeRule).toContain('/axon-safehouse/filesystem"');
      expect(writeRule).toContain('/axon-safehouse/profiles"');
      expect(writeRule).not.toContain(JSON.stringify(join(await realpath(homedir()), ".aws")));
      expect(profile.join("\n")).not.toContain("file-write-unlink");
    }
  });

  test("agent tools get no default access outside the project, and deleting is reviewed", async () => {
    const profile = await launch("operation");
    expect(grant(profile, "file-read*", "/")).toBeUndefined();
    expect(grant(profile, "file-write*", "/")).toBeUndefined();
    const unlink = profile.find((rule) => rule.startsWith("(deny file-write-unlink"));
    expect(unlink).toContain(`(subpath ${JSON.stringify(join(root, "project"))})`);
    expect(unlink).toContain(`(subpath ${JSON.stringify(resources.temporary)})`);
  });

  test("a real worker has full access inside the project and asks outside it", async () => {
    const { shared } = await directories();
    const project = join(root, "project");
    const file = join(shared, "fixture.txt");
    await Bun.write(file, "fixture\n");
    const wrapped = await prepare("operation");
    expect(run(wrapped, read, file)).not.toBe(0);
    expect(run(wrapped, write, file)).not.toBe(0);
    expect(run(wrapped, write, join(shared, "created.txt"))).not.toBe(0);
    expect(run(wrapped, 'rm "$1"', file)).not.toBe(0);
    // Shared /tmp is outside the project too; the private TMPDIR is not.
    expect(run(wrapped, write, `/tmp/axon-launch-test-${crypto.randomUUID()}`)).not.toBe(0);
    expect(run(wrapped, 'printf x > "$1" && rm "$1"', join(resources.temporary, "t"))).toBe(0);
    const inside = join(project, "notes.txt");
    expect(run(wrapped, write, inside)).toBe(0);
    expect(run(wrapped, read, inside)).toBe(0);
    expect(run(wrapped, 'mkdir -p "$1/a/b" && mv "$1/a" "$1/c" && rm -r "$1/c"', project)).toBe(0);
    expect(run(wrapped, 'rm "$1"', inside)).toBe(0);
    expect(await Bun.file(file).text()).toBe("fixture\n");
  });

  test("saved read, read/write and read/write/delete rules apply without asking", async () => {
    const { shared, output } = await directories();
    const scratch = join(root, "scratch");
    const keep = join(scratch, "keep");
    await mkdir(keep, { recursive: true });
    for (const directory of [shared, output, scratch, keep])
      await Bun.write(join(directory, "f"), "x\n");
    const wrapped = await prepare("operation", {}, {}, [
      ["allow-read", shared],
      ["allow-write", output],
      ["allow-delete", scratch],
      ["allow-write", keep],
    ]);
    expect(run(wrapped, read, join(shared, "f"))).toBe(0);
    expect(run(wrapped, write, join(shared, "f"))).not.toBe(0);
    expect(run(wrapped, read, join(output, "f"))).toBe(0);
    expect(run(wrapped, write, join(output, "f"))).toBe(0);
    expect(run(wrapped, write, join(output, "new"))).toBe(0);
    // Read/write never includes deleting (or moving away) outside the project.
    expect(run(wrapped, 'rm "$1"', join(output, "f"))).not.toBe(0);
    expect(run(wrapped, 'mv "$1" "$1.moved"', join(output, "new"))).not.toBe(0);
    expect(run(wrapped, 'rm "$1"', join(scratch, "f"))).toBe(0);
    // A more specific read/write path inside a deletable one stays undeletable.
    expect(run(wrapped, write, join(keep, "f"))).toBe(0);
    expect(run(wrapped, 'rm "$1"', join(keep, "f"))).not.toBe(0);
  });

  test("Pi itself keeps full access outside the project, even beside read-only rules", async () => {
    const { shared } = await directories();
    const file = join(shared, "fixture.txt");
    await Bun.write(file, "fixture\n");
    const wrapped = await prepare("session", {}, brokered, [["allow-read", shared]]);
    expect(run(wrapped, read, file)).toBe(0);
    expect(run(wrapped, write, file)).toBe(0);
    expect(run(wrapped, 'rm "$1"', file)).toBe(0);
  });

  test("a brokered chat writes the project and other paths like its tools", async () => {
    const { output } = await directories();
    const profile = await launch("session", {}, brokered);
    const project = join(root, "project");
    expect(grant(profile, "file-write*", project)).toBeDefined();
    expect(grant(profile, "file-write*", project)).not.toContain(
      `(require-not (subpath ${JSON.stringify(project)}))`,
    );
    expect(grant(profile, "file-write*", "/")).not.toContain(JSON.stringify(output));
  });

  test("user restrictions apply, and an approved narrower write grant takes effect", async () => {
    const { shared, output } = await directories();
    const file = join(shared, "fixture.txt");
    const blocked = join(output, "secret.txt");
    await Bun.write(file, "fixture\n");
    await Bun.write(blocked, "secret\n");

    const restricted = await prepare("operation", {}, {}, [
      ["allow-read", shared],
      ["deny", output],
    ]);
    expect(run(restricted, read, file)).toBe(0);
    expect(run(restricted, write, file)).not.toBe(0);
    expect(run(restricted, read, blocked)).not.toBe(0);
    expect(run(restricted, write, blocked)).not.toBe(0);
    // A block applies to Pi itself too.
    const session = await prepare("session", {}, brokered);
    expect(run(session, read, blocked)).not.toBe(0);

    // The access prompt saves a narrower write grant; the next worker must honour it.
    const approved = await prepare("operation", {}, {}, [["allow-write", file]]);
    expect(run(approved, write, file)).toBe(0);
    expect(run(approved, write, join(shared, "not-approved.txt"))).not.toBe(0);
    expect(await Bun.file(file).text()).toBe("edited\n");
  });

  test("a read-only / lets agent tools read anywhere and still write only where allowed", async () => {
    const { shared } = await directories();
    const project = join(root, "project");
    const file = join(shared, "fixture.txt");
    await Bun.write(file, "fixture\n");
    const profile = await launch("operation", {}, {}, [["allow-read", "/"]]);
    expect(grant(profile, "file-read*", "/")).toBeDefined();
    expect(grant(profile, "file-write*", "/")).toBeUndefined();
    expect(grant(profile, "file-write*", project)).toBeDefined();
    const wrapped = await prepare("operation");
    expect(run(wrapped, read, file)).toBe(0);
    expect(run(wrapped, write, file)).not.toBe(0);
    expect(run(wrapped, write, join(project, "notes.txt"))).toBe(0);
    expect(run(wrapped, write, join(resources.temporary, "scratch"))).toBe(0);
  });

  test("a read-only project still lets Pi write outside it; agent tools need a rule", async () => {
    const { shared } = await directories();
    const project = join(root, "project");
    const inside = join(project, "notes.txt");
    const outside = join(shared, "notes.txt");
    await Bun.write(inside, "x\n");
    await Bun.write(outside, "x\n");
    const wrapped = await prepare("operation", {}, {}, [["mode", "read-only"]]);
    expect(run(wrapped, read, inside)).toBe(0);
    expect(run(wrapped, write, inside)).not.toBe(0);
    expect(run(wrapped, 'rm "$1"', inside)).not.toBe(0);
    expect(run(wrapped, write, outside)).not.toBe(0);
    expect(run(wrapped, write, join(resources.temporary, "scratch"))).toBe(0);
    const granted = await prepare("operation", {}, {}, [["allow-write", shared]]);
    expect(run(granted, write, outside)).toBe(0);
    const session = await prepare("session", {}, brokered);
    expect(run(session, write, inside)).not.toBe(0);
    expect(run(session, write, outside)).toBe(0);
  });

  test("the permission store stays out of reach even with full access", async () => {
    const paths = resolveAxonPaths({ HOME: join(root, "home") });
    const store = join(paths.home, "axon-safehouse", "filesystem");
    await mkdir(store, { recursive: true });
    for (const wrapped of [await prepare("operation"), await prepare("session", {}, brokered)]) {
      expect(run(wrapped, write, join(store, "forged.json"))).not.toBe(0);
      expect(run(wrapped, 'mv "$1" "$1.moved"', dirname(store))).not.toBe(0);
      // The rest of Axon's home stays writable.
      expect(run(wrapped, write, join(paths.home, "note.txt"))).toBe(0);
    }
  });

  test("sessions may write the workflow engine's store", async () => {
    const store = join(await realpath(homedir()), ".pi", "workflows");
    const session = (await launch("session", {}, brokered)).join("\n");
    expect(session).toContain(`(subpath ${JSON.stringify(store)})`);
    expect((await launch("operation")).join("\n")).not.toContain(
      `(subpath ${JSON.stringify(store)})`,
    );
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

  test("a real worker can read and update bundled and installed skills", async () => {
    const paths = resolveAxonPaths({ HOME: join(root, "home") });
    const bundled = join(paths.runtime, "1.0.0", "pi", "skills", "axon", "SKILL.md");
    const installed = join(paths.pi, "skills", "example", "SKILL.md");
    await Bun.write(bundled, "bundled\n");
    await Bun.write(installed, "installed\n");
    const wrapped = await prepare("operation");
    expect(run(wrapped, read, bundled)).toBe(0);
    expect(run(wrapped, read, installed)).toBe(0);
    expect(run(wrapped, write, bundled)).toBe(0);
  });

  test("backend-protected paths are excluded from every grant", async () => {
    const { output } = await directories();
    const secret = join(output, "secret");
    await mkdir(secret);
    const profile = await launch("session", { protectedPaths: [secret] }, brokered);
    for (const operation of ["file-read*", "file-write*"])
      expect(grant(profile, operation, "/")).toContain(
        `(require-not (subpath ${JSON.stringify(secret)}))`,
      );
    // Even a broad saved grant for agent tools excludes it.
    const tools = await launch("operation", { protectedPaths: [secret] }, {}, [
      ["allow-delete", output],
    ]);
    for (const operation of ["file-read*", "file-write*"])
      expect(grant(tools, operation, output)).toContain(
        `(require-not (subpath ${JSON.stringify(secret)}))`,
      );
  });

  test("installed packages are writable like any other path", async () => {
    const { output } = await directories();
    const manifest = join(output, "node_modules", "left-pad", "package.json");
    await Bun.write(manifest, "{}");
    const profile = await launch("session", {}, brokered);
    expect(profile.join("\n")).not.toContain("node_modules");
    expect(run(await prepare("session", {}, brokered), write, manifest)).toBe(0);
    // Agent tools treat them as any other path outside the project.
    expect(run(await prepare("operation"), write, manifest)).not.toBe(0);
    expect(
      run(await prepare("operation", {}, {}, [["allow-write", output]]), write, manifest),
    ).toBe(0);
  });

  test("Git metadata follows the user's read-only rule", async () => {
    const { shared, output } = await directories();
    await mkdir(join(shared, ".git"));
    await mkdir(join(output, ".git"));
    const profile = await launch("operation", {}, {}, [
      ["allow-read", shared],
      ["allow-write", output],
    ]);

    expect(grant(profile, "file-write*", join(output, ".git"))).toBeDefined();
    expect(grant(profile, "file-read*", join(shared, ".git"))).toBeDefined();
    expect(grant(profile, "file-write*", join(shared, ".git"))).toBeUndefined();
  });

  test("backend grants of the filesystem root or home directory are rejected", async () => {
    for (const policy of [
      { readPaths: ["/"] },
      { writePaths: ["~/"] },
      { readPaths: [dirname(homedir())] },
    ]) {
      await expect(launch("operation", policy)).rejects.toThrow("root or home directory");
    }
  });
});
