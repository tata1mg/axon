import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildSafehouseBaselineTemplate,
  generateSafehouseBaseline,
} from "../scripts/safehouse-baseline.ts";
import { checkVendoredSafehouse, updateVendoredSafehouse } from "../scripts/update-safehouse.ts";
import {
  createSafehouseBaseline,
  SAFEHOUSE_HOME_TOKEN,
  SAFEHOUSE_MAX_BYTES,
  SAFEHOUSE_SHA256,
  SAFEHOUSE_VERSION,
} from "../src/axon-safehouse/runtime.ts";
import { sha256 } from "../src/hash.ts";

const projectRoot = resolve(import.meta.dir, "..");
const vendoredScript = join(projectRoot, "src", "axon-safehouse", "vendor", "safehouse.sh");
const macOnly = test.skipIf(process.platform !== "darwin");

let root: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "axon-safehouse-runtime-")));
});

afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

/** Rules without comment lines, which quote the home path unescaped upstream. */
function rules(policy: string): string {
  return policy
    .split("\n")
    .filter((line) => !line.startsWith(";;"))
    .join("\n");
}

describe("prebuilt Safehouse baseline", () => {
  test("the vendored script matches the pinned version and digest", async () => {
    const content = await Bun.file(vendoredScript).bytes();
    expect(content.byteLength).toBeLessThanOrEqual(SAFEHOUSE_MAX_BYTES);
    expect(sha256(content)).toBe(SAFEHOUSE_SHA256);
    expect(new TextDecoder().decode(content)).toContain(
      `safehouse_project_version_embedded="${SAFEHOUSE_VERSION}"`,
    );
  });

  // Special characters must be escaped exactly as upstream does; `$&` is a replacement pattern.
  macOnly.each(["plain", 'q"uote \\ back $& slash'])(
    "equals the vendored script's own output for home %j",
    async (name) => {
      const home = join(root, name);
      await mkdir(home);
      expect(rules(createSafehouseBaseline(home))).toBe(
        rules(await generateSafehouseBaseline(vendoredScript, home)),
      );
    },
  );

  // Upstream resolves symlinks such as /etc/localtime on the machine that builds the baseline.
  macOnly.each([
    ["another timezone", "printf '/private/var/db/timezone/zoneinfo/UTC\\n'; return 0"],
    ["no resolvable symlinks", "return 1"],
  ])("does not depend on the building machine: %s", async (_name, resolution) => {
    const signature = 'policy_render_resolve_builtin_absolute_path() {\n  local path="$1"\n';
    const source = await Bun.file(vendoredScript).text();
    expect(source).toContain(signature);
    const script = join(root, "safehouse.sh");
    await writeFile(
      script,
      source.replace(signature, () => `${signature}  ${resolution}\n`),
    );
    expect(await buildSafehouseBaselineTemplate(script)).toBe(
      await Bun.file(join(vendoredScript, "..", "baseline.sb")).text(),
    );
  });

  macOnly("compiles as a Seatbelt policy", async () => {
    const profile = join(root, "profile.sb");
    await writeFile(
      profile,
      `${createSafehouseBaseline(root)}\n(allow file-read* (subpath "/"))\n`,
    );
    const result = Bun.spawnSync(["/usr/bin/sandbox-exec", "-f", profile, "/bin/pwd"]);
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test("denies by default, grants no files or network, and leaves no placeholder", () => {
    const baseline = createSafehouseBaseline("/Users/someone");
    expect(baseline).toContain("(version 1)");
    expect(baseline).toContain("(deny default )");
    expect(baseline).toContain('(define HOME_DIR "/Users/someone")');
    expect(baseline).not.toContain(SAFEHOUSE_HOME_TOKEN);
    expect(rules(baseline)).not.toMatch(/\(allow[^()]*\b(?:file-read|file-write|network|default)/);
  });

  test.each(["", "relative", "/Users/a\n(allow default)", "/Users/a\u0000"])(
    "rejects unsafe home %j",
    (home) => {
      expect(() => createSafehouseBaseline(home)).toThrow("absolute home path");
    },
  );
});

describe("safehouse vendoring script", () => {
  async function fixtureRepository(): Promise<string> {
    const repository = join(root, "repository");
    await mkdir(join(repository, "src", "axon-safehouse"), { recursive: true });
    await cp(
      join(projectRoot, "src", "axon-safehouse", "runtime.ts"),
      join(repository, "src", "axon-safehouse", "runtime.ts"),
    );
    await cp(
      join(projectRoot, "src", "axon-safehouse", "vendor"),
      join(repository, "src", "axon-safehouse", "vendor"),
      { recursive: true },
    );
    return repository;
  }

  test("check accepts the committed vendored files", async () => {
    await expect(checkVendoredSafehouse({ repositoryRoot: projectRoot })).resolves.toBeUndefined();
  });

  test("check rejects a vendored script that does not match the pinned digest", async () => {
    const repository = await fixtureRepository();
    const script = join(repository, "src", "axon-safehouse", "vendor", "safehouse.sh");
    await writeFile(script, `${await Bun.file(script).text()}\n# edited\n`);

    await expect(checkVendoredSafehouse({ repositoryRoot: repository })).rejects.toThrow(
      "does not match SAFEHOUSE_SHA256",
    );
  });

  test("check rejects a missing baseline", async () => {
    const repository = await fixtureRepository();
    await rm(join(repository, "src", "axon-safehouse", "vendor", "baseline.sb"));

    await expect(checkVendoredSafehouse({ repositoryRoot: repository })).rejects.toThrow(
      "baseline.sb does not match",
    );
  });

  macOnly("check rejects an edited baseline and update rebuilds it", async () => {
    const repository = await fixtureRepository();
    const path = join(repository, "src", "axon-safehouse", "vendor", "baseline.sb");
    const committed = await Bun.file(path).text();
    await writeFile(path, `${committed}(allow file-read*)\n`);
    await expect(checkVendoredSafehouse({ repositoryRoot: repository })).rejects.toThrow(
      "baseline.sb does not match",
    );

    const asset = `https://github.com/eugene1g/agent-safehouse/releases/download/v${SAFEHOUSE_VERSION}/safehouse.sh`;
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("api.github.com")) {
        return Response.json({
          assets: [
            {
              name: "safehouse.sh",
              digest: `sha256:${SAFEHOUSE_SHA256}`,
              browser_download_url: asset,
            },
          ],
        });
      }
      return url === asset
        ? new Response(await Bun.file(vendoredScript).bytes())
        : new Response("Apache License");
    }) as unknown as typeof fetch;
    await updateVendoredSafehouse(SAFEHOUSE_VERSION, {
      repositoryRoot: repository,
      fetch: fakeFetch,
    });
    expect(await Bun.file(path).text()).toBe(committed);
  });

  test("update refuses an asset that does not match the GitHub release digest", async () => {
    const repository = await fixtureRepository();
    const runtimeSource = join(repository, "src", "axon-safehouse", "runtime.ts");
    const before = await Bun.file(runtimeSource).text();
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("api.github.com")) {
        return Response.json({
          assets: [
            {
              name: "safehouse.sh",
              digest: `sha256:${"0".repeat(64)}`,
              browser_download_url:
                "https://github.com/eugene1g/agent-safehouse/releases/download/v9.9.9/safehouse.sh",
            },
          ],
        });
      }
      return new Response('#!/usr/bin/env bash\nsafehouse_project_version_embedded="9.9.9"\n');
    }) as unknown as typeof fetch;

    await expect(
      updateVendoredSafehouse("9.9.9", { repositoryRoot: repository, fetch: fakeFetch }),
    ).rejects.toThrow("does not match the GitHub release digest");
    expect(await Bun.file(runtimeSource).text()).toBe(before);
  });
});
