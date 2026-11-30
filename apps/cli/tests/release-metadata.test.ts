import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = new URL("../scripts/generate-release-metadata.ts", import.meta.url).pathname;
const TARGETS = ["darwin-arm64", "darwin-x64"] as const;

function sha256(bytes: string): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

// The release workflow builds each target on its own runner and only then hashes
// them together, so the backend VERSIONS entry must come from this script.
test("release metadata includes the backend entry that S3 publication verifies", async () => {
  const root = await mkdtemp(join(tmpdir(), "axon-release-metadata-"));
  try {
    const manifest = await Bun.file(new URL("../package.json", import.meta.url)).json();
    await Bun.write(join(root, "package.json"), JSON.stringify({ ...manifest, version: "0.2.0" }));
    await mkdir(join(root, "dist"));
    await mkdir(join(root, "release"));
    for (const target of TARGETS) {
      await Bun.write(join(root, "dist", `axon-${target}`), `binary ${target}`);
      await Bun.write(join(root, "release", `axon-${target}.gz`), `archive ${target}`);
    }

    const child = Bun.spawn([process.execPath, "--no-env-file", script], {
      cwd: root,
      env: {
        ...process.env,
        RELEASE_VERSION: "0.2.0",
        BUILD_COMMIT: "a".repeat(40),
        GITHUB_REPOSITORY: "example/axon",
        RELEASE_KEY_PREFIX: "axon-prod/cli/releases/",
        RELEASE_BINARY_DIR: "",
        RELEASE_OUTPUT_DIR: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });

    const config = await Bun.file(join(root, "release", "cli-release-config.json")).json();
    expect(Object.keys(config)).toEqual(["0.2.0"]);
    for (const target of TARGETS) {
      expect(config["0.2.0"][target]).toEqual({
        s3_key: `axon-prod/cli/releases/0.2.0/axon-${target}.gz`,
        archive_sha256: sha256(`archive ${target}`),
        binary_sha256: sha256(`binary ${target}`),
      });
      // The publisher compares the backend's checksum file with this one before uploading.
      expect(await Bun.file(join(root, "release", `checksums-${target}.txt`)).text()).toBe(
        `${sha256(`archive ${target}`)}  axon-${target}.gz\n${sha256(`binary ${target}`)}  axon-${target}\n`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release metadata rejects an unsafe key prefix before writing anything", async () => {
  const root = await mkdtemp(join(tmpdir(), "axon-release-metadata-"));
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", script], {
      cwd: root,
      env: {
        ...process.env,
        RELEASE_VERSION: "0.2.0",
        BUILD_COMMIT: "a".repeat(40),
        GITHUB_REPOSITORY: "example/axon",
        RELEASE_KEY_PREFIX: "/cli/releases/",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(status).toBe(1);
    expect(stderr).toContain("RELEASE_KEY_PREFIX");
    expect(await Bun.file(join(root, "release", "cli-release-config.json")).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
