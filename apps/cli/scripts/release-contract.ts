import {
  isReleaseTarget,
  LEGACY_CHECKSUMS_TARGET,
  RELEASE_TARGETS,
  type ReleaseTarget,
  releaseAssetNames,
} from "../src/product/release-targets.ts";

const NUMERIC_IDENTIFIER = "(?:0|[1-9][0-9]*)";
const NON_NUMERIC_IDENTIFIER = "(?:[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)";
const PRERELEASE_IDENTIFIER = `(?:${NUMERIC_IDENTIFIER}|${NON_NUMERIC_IDENTIFIER})`;
const BUILD_IDENTIFIER = "(?:[0-9A-Za-z-]+)";

const CANONICAL_SEMVER = new RegExp(
  `^${NUMERIC_IDENTIFIER}\\.${NUMERIC_IDENTIFIER}\\.${NUMERIC_IDENTIFIER}` +
    `(?:-${PRERELEASE_IDENTIFIER}(?:\\.${PRERELEASE_IDENTIFIER})*)?` +
    `(?:\\+${BUILD_IDENTIFIER}(?:\\.${BUILD_IDENTIFIER})*)?$`,
);

export function isCanonicalSemVer(value: string): boolean {
  return CANONICAL_SEMVER.test(value);
}

export function assertCanonicalSemVer(value: string, label: string): void {
  if (!isCanonicalSemVer(value)) {
    throw new Error(`${label} must be a canonical semantic version without a v prefix: ${value}`);
  }
}

export function optionalEnvironmentVariable(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value === "" ? undefined : value;
}

export function requireEnvironmentVariable(name: string): string {
  const value = optionalEnvironmentVariable(name);
  if (value === undefined) {
    throw new Error(`${name} must be set`);
  }
  return value;
}

/** S3 releases default to all targets; arm64 is required by the backend and legacy clients. */
export function resolveS3ReleaseTargets(value: string | undefined): readonly ReleaseTarget[] {
  if (value === undefined) return RELEASE_TARGETS;
  const requested = value.split(",").map((target) => target.trim());
  if (requested.some((target) => !isReleaseTarget(target))) {
    throw new Error(
      `RELEASE_TARGETS must be a comma-separated list of ${RELEASE_TARGETS.join(", ")}`,
    );
  }
  if (new Set(requested).size !== requested.length) {
    throw new Error("RELEASE_TARGETS must not contain duplicates");
  }
  if (!requested.includes(LEGACY_CHECKSUMS_TARGET)) {
    throw new Error(`RELEASE_TARGETS must include ${LEGACY_CHECKSUMS_TARGET}`);
  }
  return RELEASE_TARGETS.filter((target) => requested.includes(target));
}

/** Must equal the backend's `CLI_RELEASES.KEY_PREFIX`, which validates every S3 key against it. */
export const DEFAULT_RELEASE_KEY_PREFIX = "cli/releases/";

export function resolveReleaseKeyPrefix(value: string | undefined): string {
  const prefix = value ?? DEFAULT_RELEASE_KEY_PREFIX;
  if (
    !/^[A-Za-z0-9_/-]+\/$/.test(prefix) ||
    prefix.startsWith("/") ||
    prefix.includes("//") ||
    prefix.split("/").includes("..")
  ) {
    throw new Error("RELEASE_KEY_PREFIX must be a safe relative S3 prefix ending in /");
  }
  return prefix;
}

export interface CliReleaseConfigTarget {
  readonly target: ReleaseTarget;
  readonly archiveSha256: string;
  readonly binarySha256: string;
}

/**
 * The entry an operator adds under the backend's `CLI_RELEASES.VERSIONS`. The S3
 * publisher reads it back and refuses to upload unless the backend serves the same hashes.
 */
export function formatCliReleaseConfig(
  version: string,
  keyPrefix: string,
  targets: readonly CliReleaseConfigTarget[],
): string {
  const entry = Object.fromEntries(
    targets.map(({ target, archiveSha256, binarySha256 }) => [
      target,
      {
        s3_key: `${keyPrefix}${version}/${releaseAssetNames(target).archive}`,
        archive_sha256: archiveSha256,
        binary_sha256: binarySha256,
      },
    ]),
  );
  return `${JSON.stringify({ [version]: entry }, null, 2)}\n`;
}

export async function readPackageVersion(packageJsonPath: string): Promise<string> {
  const contents: unknown = await Bun.file(packageJsonPath).json();
  if (typeof contents !== "object" || contents === null || !("version" in contents)) {
    throw new Error(`${packageJsonPath} does not contain a version`);
  }

  const version = contents.version;
  if (typeof version !== "string") {
    throw new Error(`${packageJsonPath} version must be a string`);
  }

  assertCanonicalSemVer(version, "package.json version");
  return version;
}

export function assertReleaseCommit(value: string): void {
  if (!/^[0-9a-f]{40}$/.test(value)) {
    throw new Error(`BUILD_COMMIT must be a full lowercase Git commit SHA: ${value}`);
  }
}

export function assertGitHubRepository(value: string): void {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
    throw new Error(`GITHUB_REPOSITORY must have the owner/repository form: ${value}`);
  }
}

/**
 * GitHub Release tags are repository-wide. In the monorepo every component
 * namespaces its tags so the CLI, backend, and frontend never collide and the
 * release workflow can route on the prefix. CLI tags look like `cli-0.2.0`.
 */
export const CLI_RELEASE_TAG_PREFIX = "cli-";

export function formatCliReleaseTag(version: string): string {
  assertCanonicalSemVer(version, "CLI release version");
  return `${CLI_RELEASE_TAG_PREFIX}${version}`;
}

export function isCliReleaseTag(tag: string): boolean {
  return (
    tag.startsWith(CLI_RELEASE_TAG_PREFIX) &&
    isCanonicalSemVer(tag.slice(CLI_RELEASE_TAG_PREFIX.length))
  );
}

/** Returns the canonical version carried by a `cli-<version>` tag. */
export function parseCliReleaseTag(tag: string): string {
  if (!tag.startsWith(CLI_RELEASE_TAG_PREFIX)) {
    throw new Error(`release tag must start with ${CLI_RELEASE_TAG_PREFIX}: ${tag}`);
  }
  const version = tag.slice(CLI_RELEASE_TAG_PREFIX.length);
  assertCanonicalSemVer(version, `release tag ${tag} version`);
  return version;
}
