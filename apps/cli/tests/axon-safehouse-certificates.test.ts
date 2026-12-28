import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { rootCertificates } from "node:tls";

import { createSandboxCertificateEnvironment } from "../src/axon-safehouse/launch.ts";

const companyCA = rootCertificates[0] ?? "";
if (!companyCA) throw new Error("No bundled CA certificates");

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "axon-safehouse-certificates-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("Axon Safehouse CA environment", () => {
  test("without NODE_EXTRA_CA_CERTS no CA variables are set", async () => {
    expect(await createSandboxCertificateEnvironment({}, root)).toEqual({});
  });

  test("points git and every other client at Axon's shared CA bundle", async () => {
    const configured = join(root, "company.pem");
    await writeFile(configured, companyCA);
    const environment = await createSandboxCertificateEnvironment(
      { NODE_EXTRA_CA_CERTS: configured, SSL_CERT_FILE: configured },
      root,
    );

    const bundle = environment["NODE_EXTRA_CA_CERTS"] ?? "";
    expect(dirname(bundle)).toBe(join(root, "certs"));
    expect(environment).toEqual({
      NODE_EXTRA_CA_CERTS: bundle,
      SSL_CERT_FILE: bundle,
      CURL_CA_BUNDLE: bundle,
      REQUESTS_CA_BUNDLE: bundle,
      // Git ignores the variables above and would otherwise follow http.sslCAInfo.
      GIT_SSL_CAINFO: bundle,
    });
    // The launcher's own bundle is already combined, so it is reused, not duplicated.
    expect(
      await createSandboxCertificateEnvironment({ NODE_EXTRA_CA_CERTS: bundle }, root),
    ).toEqual(environment);
    expect(await readdir(join(root, "certs"))).toHaveLength(1);
  });

  test("the bundle keeps public roots so replacing a default trust store is safe", async () => {
    const outside = join(root, "outside.pem");
    await writeFile(outside, companyCA);
    const environment = await createSandboxCertificateEnvironment(
      { NODE_EXTRA_CA_CERTS: outside },
      root,
    );
    const pem = await readFile(environment["GIT_SSL_CAINFO"] ?? "", "utf8");
    const blocks = pem.match(/-----BEGIN CERTIFICATE-----/g) ?? [];
    expect(blocks.length).toBe(rootCertificates.length);
  });
});
