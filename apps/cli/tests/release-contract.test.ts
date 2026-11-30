import { describe, expect, test } from "bun:test";

import {
  formatCliReleaseConfig,
  formatCliReleaseTag,
  isCanonicalSemVer,
  isCliReleaseTag,
  parseCliReleaseTag,
  resolveReleaseKeyPrefix,
  resolveS3ReleaseTargets,
} from "../scripts/release-contract.ts";
import { PRODUCT_IDENTITY } from "../src/product/identity.ts";
import { resolveAxonPaths } from "../src/product/paths.ts";
import { parseServiceOrigin } from "../src/product/service-origin.ts";

describe("release version contract", () => {
  test("accepts canonical stable and prerelease versions", () => {
    expect(isCanonicalSemVer("0.1.0")).toBe(true);
    expect(isCanonicalSemVer("0.1.0-rc.1")).toBe(true);
    expect(isCanonicalSemVer("1.2.3-alpha.1+build.5")).toBe(true);
  });

  test("rejects prefixes and non-canonical numeric identifiers", () => {
    expect(isCanonicalSemVer("v0.1.0")).toBe(false);
    expect(isCanonicalSemVer("01.1.0")).toBe(false);
    expect(isCanonicalSemVer("1.0.0-01")).toBe(false);
    expect(isCanonicalSemVer("1.0")).toBe(false);
  });
});

describe("CLI release tag contract", () => {
  test("namespaces CLI tags so other monorepo components cannot collide", () => {
    expect(formatCliReleaseTag("0.2.0")).toBe("cli-0.2.0");
    expect(parseCliReleaseTag("cli-0.2.0")).toBe("0.2.0");
    expect(parseCliReleaseTag("cli-0.2.0-rc.1")).toBe("0.2.0-rc.1");
    expect(isCliReleaseTag("cli-0.2.0")).toBe(true);
  });

  test("rejects bare, v-prefixed, and foreign component tags", () => {
    expect(isCliReleaseTag("0.2.0")).toBe(false);
    expect(isCliReleaseTag("cli-v0.2.0")).toBe(false);
    expect(isCliReleaseTag("backend-0.2.0")).toBe(false);
    expect(() => parseCliReleaseTag("backend-0.2.0")).toThrow(/must start with cli-/);
    expect(() => parseCliReleaseTag("cli-01.0.0")).toThrow(/canonical semantic version/);
    expect(() => formatCliReleaseTag("v0.2.0")).toThrow(/canonical semantic version/);
  });
});

describe("S3 release target selection", () => {
  test("defaults to both architectures and accepts an arm64-only release", () => {
    expect(resolveS3ReleaseTargets(undefined)).toEqual(["darwin-arm64", "darwin-x64"]);
    expect(resolveS3ReleaseTargets("darwin-arm64")).toEqual(["darwin-arm64"]);
  });

  test("normalizes whitespace and uses canonical target order", () => {
    expect(resolveS3ReleaseTargets(" darwin-x64, darwin-arm64 ")).toEqual([
      "darwin-arm64",
      "darwin-x64",
    ]);
  });

  test.each(["", " ", "darwin-arm64,", "linux-arm64", "darwin-arm64,linux-x64"])(
    "rejects empty or unsupported target selections: %j",
    (selection) => {
      expect(() => resolveS3ReleaseTargets(selection)).toThrow("RELEASE_TARGETS");
    },
  );

  test("rejects duplicates and x64-only releases", () => {
    expect(() => resolveS3ReleaseTargets("darwin-arm64,darwin-arm64")).toThrow("duplicates");
    expect(() => resolveS3ReleaseTargets("darwin-x64")).toThrow("must include darwin-arm64");
  });
});

describe("backend release configuration entry", () => {
  test("defaults to the backend's default key prefix and accepts a nested one", () => {
    expect(resolveReleaseKeyPrefix(undefined)).toBe("cli/releases/");
    expect(resolveReleaseKeyPrefix("axon-prod/cli/releases/")).toBe("axon-prod/cli/releases/");
  });

  test.each([
    "cli/releases",
    "/cli/releases/",
    "cli//releases/",
    "cli/../releases/",
    "cli/re leases/",
  ])("rejects unsafe key prefixes: %j", (prefix) => {
    expect(() => resolveReleaseKeyPrefix(prefix)).toThrow("RELEASE_KEY_PREFIX");
  });

  test("keys each target under the prefixed version in the backend's VERSIONS shape", () => {
    const archive = "a".repeat(64);
    const binary = "b".repeat(64);
    const config = JSON.parse(
      formatCliReleaseConfig("0.2.0", "axon-prod/cli/releases/", [
        { target: "darwin-arm64", archiveSha256: archive, binarySha256: binary },
        { target: "darwin-x64", archiveSha256: binary, binarySha256: archive },
      ]),
    );
    expect(config).toEqual({
      "0.2.0": {
        "darwin-arm64": {
          s3_key: "axon-prod/cli/releases/0.2.0/axon-darwin-arm64.gz",
          archive_sha256: archive,
          binary_sha256: binary,
        },
        "darwin-x64": {
          s3_key: "axon-prod/cli/releases/0.2.0/axon-darwin-x64.gz",
          archive_sha256: binary,
          binary_sha256: archive,
        },
      },
    });
  });
});

describe("production service base URL contract", () => {
  test("accepts an HTTPS origin", () => {
    expect(parseServiceOrigin("https://cli.example.test:8443", { allowLoopbackHttp: false })).toBe(
      "https://cli.example.test:8443",
    );
  });

  test.each([
    "https://deputydev.ai/axon",
    "https://cli.example.test:8443/services/axon-prod_v1.0~beta",
  ])("preserves the deployment base path in %s", (base) => {
    expect(parseServiceOrigin(base, { allowLoopbackHttp: false })).toBe(base);
  });

  test("normalizes the origin without discarding its base path", () => {
    expect(
      parseServiceOrigin("https://CLI.EXAMPLE.TEST:443/axon", { allowLoopbackHttp: false }),
    ).toBe("https://cli.example.test/axon");
  });

  test.each(["http://localhost:3000/axon", "http://127.0.0.1:3000/axon", "http://[::1]:3000/axon"])(
    "allows loopback HTTP base paths only in development: %s",
    (base) => {
      expect(parseServiceOrigin(base, { allowLoopbackHttp: true })).toBe(base);
      expect(() => parseServiceOrigin(base, { allowLoopbackHttp: false })).toThrow(
        "must use HTTPS",
      );
    },
  );

  test.each([
    "http://cli.example.test/axon",
    "https://cli.example.test/",
    "https://cli.example.test/axon/",
    "https://user:password@cli.example.test/axon",
    "https://cli.example.test/axon?",
    "https://cli.example.test/axon#",
    "https://cli.example.test/axon?url=https://evil.test",
    "https://cli.example.test/axon#other",
    "https://cli.example.test/axon//nested",
    "https://cli.example.test/axon/../other",
    "https://cli.example.test/axon/./nested",
    "https://cli.example.test/axon/%2e%2e/other",
    "https://cli.example.test/axon%2fother",
    "https://cli.example.test/axon%5cother",
    "https://cli.example.test/axon\\\\other",
    " https://cli.example.test/axon",
    "https://cli.example.test/axon\n",
    "https://cli.example.test/axon\u0000",
    "https://cli.example.test/axon path",
    "https:cli.example.test/axon",
    "/axon",
  ])("rejects unsafe or ambiguous service base URL %j", (base) => {
    expect(() => parseServiceOrigin(base, { allowLoopbackHttp: false })).toThrow();
  });
});

describe("axon command identity", () => {
  test("uses the Axon product, command, and managed home consistently", () => {
    const paths = resolveAxonPaths({}, "/Users/example");

    expect(PRODUCT_IDENTITY.applicationId).toBe("axon");
    expect(PRODUCT_IDENTITY.displayName).toBe("Axon");
    expect(PRODUCT_IDENTITY.command).toBe("axon");
    expect(PRODUCT_IDENTITY.homeEnvironmentVariable).toBe("AXON_HOME");
    expect(PRODUCT_IDENTITY.defaultHomeDirectoryName).toBe(".axon");
    expect(paths.home).toBe("/Users/example/.axon");
    expect(paths.managedBinary).toBe("/Users/example/.axon/bin/axon");
    expect(paths.previousBinary).toBe("/Users/example/.axon/bin/axon.prev");
    expect(paths.stagedBinary).toBe("/Users/example/.axon/staged/axon");
    expect(paths.piSessions).toBe("/Users/example/.axon/pi/sessions");
  });

  test("derives managed paths from AXON_HOME", () => {
    const paths = resolveAxonPaths({ AXON_HOME: " /tmp/axon-custom " }, "/Users/example");

    expect(paths.home).toBe("/tmp/axon-custom");
    expect(paths.managedBinary).toBe("/tmp/axon-custom/bin/axon");
    expect(paths.previousBinary).toBe("/tmp/axon-custom/bin/axon.prev");
    expect(paths.stagedBinary).toBe("/tmp/axon-custom/staged/axon");
    expect(paths.piSessions).toBe("/tmp/axon-custom/pi/sessions");
  });
});
