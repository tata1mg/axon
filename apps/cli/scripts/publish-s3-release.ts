import { join } from "node:path";

import { resolveServiceUrl, SERVICE_ENDPOINTS } from "../src/product/endpoints.ts";
import {
  LEGACY_CHECKSUMS_NAME,
  type ReleaseTarget,
  releaseAssetNames,
} from "../src/product/release-targets.ts";
import { parseServiceOrigin } from "../src/product/service-origin.ts";
import {
  assertCanonicalSemVer,
  requireEnvironmentVariable,
  resolveS3ReleaseTargets,
} from "./release-contract.ts";

interface PreparedArchive {
  readonly target: ReleaseTarget;
  readonly archive: Bun.BunFile;
  readonly expected: string;
}

// Only errors constructed here are safe to print. Fetch and filesystem errors may
// contain credentials, signed URLs, or other private values; never print them.
class PublishError extends Error {}

async function publishStep<Value>(label: string, action: () => Promise<Value>): Promise<Value> {
  console.log(label);
  try {
    return await action();
  } catch (error) {
    if (error instanceof PublishError) throw error;
    throw new PublishError(
      `${label} failed; check local files or network connectivity (details withheld)`,
    );
  }
}

async function hashStream(response: Response): Promise<string> {
  if (!response.body) throw new PublishError("release download verification has no body");
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of response.body) hasher.update(chunk);
  return hasher.digest("hex");
}

async function fetchDownload(label: string, url: string, options: RequestInit): Promise<Response> {
  try {
    return await fetch(url, options);
  } catch (error) {
    // Match only known metadata and emit fixed descriptions, never arbitrary values.
    const name = error instanceof Error ? error.name : undefined;
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    let reason = "network request failed (details withheld)";
    if (name === "TimeoutError" || code === "ETIMEDOUT") {
      reason = "request timed out after 30 seconds";
    } else if (name === "AbortError") {
      reason = "request was aborted";
    } else if (name === "DNSException" || code === "ENOTFOUND" || code === "EAI_AGAIN") {
      reason = "DNS lookup failed; check the configured hostname and local DNS/VPN";
    } else if (code === "ConnectionRefused" || code === "ECONNREFUSED") {
      reason = "connection refused; check network/proxy/firewall settings";
    } else if (code === "ConnectionReset" || code === "ECONNRESET" || code === "EPIPE") {
      reason = "connection reset; check network/proxy/firewall settings";
    } else if (
      name === "TlsError" ||
      (typeof code === "string" &&
        /^(ERR_TLS_|CERT_|UNABLE_TO_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT)/.test(code))
    ) {
      reason =
        "TLS certificate verification failed; check the hostname, certificate, and proxy trust";
    }
    throw new PublishError(`${label}: ${reason}`);
  }
}

async function fetchCloudFrontArchive(url: string, token: string): Promise<Response> {
  const redirect = await fetchDownload("Backend download endpoint", url, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  const location = redirect.headers.get("location");
  await redirect.body?.cancel();
  if (redirect.status !== 302) {
    throw new PublishError(
      `Backend download endpoint returned HTTP ${redirect.status}; expected 302`,
    );
  }
  if (!location?.startsWith("https://")) throw new PublishError("invalid CloudFront redirect");
  return fetchDownload("CloudFront archive request (backend returned 302)", location, {
    cache: "no-store",
    // Surface unexpected redirects as HTTP statuses without following their location.
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
}

async function verifyCloudFrontArchive(
  url: string,
  expected: string,
  token: string,
): Promise<void> {
  // A guessed exact-version URL could have cached a 404 before publication.
  // Retry that error briefly, without repeating the non-overwriting S3 PUT.
  let lastFailure = "no HTTP response";
  for (let attempt = 0; attempt < 12; attempt++) {
    let download: Response | undefined;
    try {
      download = await fetchCloudFrontArchive(url, token);
      lastFailure = `CloudFront archive returned HTTP ${download.status} (backend returned 302)`;
    } catch (error) {
      lastFailure = error instanceof PublishError ? error.message : "download request failed";
    }
    if (download?.ok) {
      if ((await hashStream(download)) !== expected) {
        throw new PublishError("CloudFront download hash does not match local release");
      }
      return;
    }
    await download?.body?.cancel();
    if (attempt < 11) {
      console.warn(`Download verification attempt ${attempt + 1}/12: ${lastFailure}; retrying`);
      await Bun.sleep(5_000);
    }
  }
  throw new PublishError(
    `CloudFront download could not be verified (${lastFailure}); check beta availability, CDN signing/access, and cached errors; do not promote latest`,
  );
}

async function assertBackendChecksums(
  url: string,
  localPath: string,
  token: string,
): Promise<void> {
  const configured = await fetch(url, {
    cache: "no-store",
    redirect: "error",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!configured.ok) {
    await configured.body?.cancel();
    throw new PublishError(
      `backend checksum request failed (HTTP ${configured.status}); 404: stage this version in CLI_RELEASES.VERSIONS and check the service base path; 503: check CLI_RELEASES.ENABLED and beta pause/upload-key settings; restart the deployed backend after config changes`,
    );
  }
  const localChecksums = await Bun.file(localPath).text();
  if ((await configured.text()) !== localChecksums) {
    throw new PublishError(
      "backend checksums do not match local files; copy the prepared version entry from release/cli-release-config.json into deployed CLI_RELEASES.VERSIONS, then restart the backend",
    );
  }
}

async function uploadArchive(
  root: string,
  token: string,
  version: string,
  { target, archive }: PreparedArchive,
): Promise<void> {
  const signed = await fetch(`${root}/uploads/presign`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ version, target }),
    cache: "no-store",
  });
  if (!signed.ok)
    throw new PublishError(
      `could not request an upload URL (HTTP ${signed.status}); 401: check CLI_UPLOAD_AUTH_KEY; 404: check the staged version/target; 5xx: check backend release and AWS configuration`,
    );
  const payload: unknown = await signed.json();
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("url" in payload) ||
    typeof payload.url !== "string" ||
    !payload.url.startsWith("https://") ||
    !("headers" in payload) ||
    typeof payload.headers !== "object" ||
    payload.headers === null
  ) {
    throw new PublishError("backend returned an invalid presigned upload");
  }
  const headers = payload.headers as Record<string, string>;
  if (headers["If-None-Match"] !== "*" || headers["Content-Type"] !== "application/gzip") {
    throw new PublishError("backend did not protect the immutable release upload");
  }
  const uploadUrl = payload.url;
  const uploaded = await publishStep(`Uploading ${target} archive to S3`, () =>
    fetch(uploadUrl, {
      method: "PUT",
      headers,
      body: archive,
      redirect: "error",
    }),
  );
  // 412 means an earlier run already stored this key. The CloudFront hash check that
  // follows proves it holds these exact bytes, so a partially published release can resume.
  if (!uploaded.ok && uploaded.status !== 412)
    throw new PublishError(
      `S3 upload failed (HTTP ${uploaded.status}); check signer permissions and bucket policy; existing release keys must not be overwritten`,
    );
}

export async function publishS3Release(): Promise<void> {
  const targets = resolveS3ReleaseTargets(process.env["RELEASE_TARGETS"]);
  const version = requireEnvironmentVariable("RELEASE_VERSION");
  const token = requireEnvironmentVariable("CLI_UPLOAD_AUTH_KEY");
  const origin = parseServiceOrigin(requireEnvironmentVariable("AXON_SERVICE_ORIGIN"), {
    allowLoopbackHttp: false,
  });
  assertCanonicalSemVer(version, "release version");
  const root = resolveServiceUrl(origin, SERVICE_ENDPOINTS.release.base);
  const releaseDirectory = join(process.cwd(), "release");
  const versionRoot = `${root}/${encodeURIComponent(version)}`;
  const configuration: unknown = await publishStep("Reading prepared release configuration", () =>
    Bun.file(join(releaseDirectory, "cli-release-config.json")).json(),
  );
  if (typeof configuration !== "object" || configuration === null || !(version in configuration)) {
    throw new PublishError("release configuration does not contain the requested version");
  }
  const entry: unknown = configuration[version as keyof typeof configuration];
  if (
    typeof entry !== "object" ||
    entry === null ||
    Array.isArray(entry) ||
    Object.keys(entry).length !== targets.length ||
    targets.some((target) => !(target in entry))
  ) {
    throw new PublishError(
      "prepared release targets do not match RELEASE_TARGETS; use the same selection for preparation and publishing",
    );
  }

  // Verify every selected target locally and against the backend before uploading any of them.
  const prepared: PreparedArchive[] = [];
  for (const target of targets) {
    const names = releaseAssetNames(target);
    const asset = Reflect.get(entry, target);
    const expected =
      typeof asset === "object" && asset !== null
        ? Reflect.get(asset, "archive_sha256")
        : undefined;
    const archive = Bun.file(join(releaseDirectory, names.archive));
    if (
      typeof expected !== "string" ||
      !/^[0-9a-f]{64}$/.test(expected) ||
      !(await archive.exists())
    ) {
      throw new PublishError(`${target} release archive or SHA-256 is missing`);
    }
    const localHash = await publishStep(`Verifying local ${target} archive`, async () =>
      new Bun.CryptoHasher("sha256").update(await archive.arrayBuffer()).digest("hex"),
    );
    if (localHash !== expected)
      throw new PublishError(`local ${target} archive does not match the prepared release`);
    await publishStep(`Checking backend ${names.checksums}`, () =>
      assertBackendChecksums(
        `${versionRoot}/${names.checksums}`,
        join(releaseDirectory, names.checksums),
        token,
      ),
    );
    prepared.push({ target, archive, expected });
  }
  await publishStep(`Checking backend ${LEGACY_CHECKSUMS_NAME}`, () =>
    assertBackendChecksums(
      `${versionRoot}/${LEGACY_CHECKSUMS_NAME}`,
      join(releaseDirectory, LEGACY_CHECKSUMS_NAME),
      token,
    ),
  );

  for (const upload of prepared) {
    await publishStep(`Requesting ${upload.target} upload URL`, () =>
      uploadArchive(root, token, version, upload),
    );
    // Download through the same public CloudFront path as users, not an S3 HEAD/ETag.
    await publishStep(`Verifying ${upload.target} CloudFront download`, () =>
      verifyCloudFrontArchive(
        `${versionRoot}/${releaseAssetNames(upload.target).archive}`,
        upload.expected,
        token,
      ),
    );
  }
  console.log(
    `Published and verified axon ${version} for ${targets.join(" and ")}. After approval, set CLI_RELEASES.CHANNELS.${version.split("+", 1)[0]?.includes("-") ? "beta" : "stable"}.VERSION in backend config.json and restart it. Stable is never advanced by publishing a beta.`,
  );
}

if (import.meta.main) {
  try {
    await publishS3Release();
  } catch (error) {
    // Never print raw errors, response bodies, stacks, or signed URLs.
    console.error(
      error instanceof PublishError
        ? `Publishing failed: ${error.message}`
        : "Publishing failed during preflight. Check RELEASE_VERSION, RELEASE_TARGETS, AXON_SERVICE_ORIGIN, CLI_UPLOAD_AUTH_KEY, and release assets (details withheld).",
    );
    process.exitCode = 1;
  }
}
