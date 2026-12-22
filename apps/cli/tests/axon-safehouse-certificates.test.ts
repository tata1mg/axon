import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  test("points git and every other client at the sandbox copy of the CA bundle", async () => {
    // Mirrors a CA path that the sandbox cannot read, e.g. ~/certs/combined_certs.pem.
    const outside = join(root, "outside.pem");
    await writeFile(outside, companyCA);
    const temporary = join(root, "tmp");
    await Bun.$`mkdir -p ${temporary}`;

    const environment = await createSandboxCertificateEnvironment(
      { NODE_EXTRA_CA_CERTS: outside, SSL_CERT_FILE: outside },
      temporary,
    );

    const copy = join(temporary, "ca-certificates.pem");
    expect(environment).toEqual({
      NODE_EXTRA_CA_CERTS: copy,
      SSL_CERT_FILE: copy,
      CURL_CA_BUNDLE: copy,
      REQUESTS_CA_BUNDLE: copy,
      // Git ignores the variables above and would otherwise follow http.sslCAInfo.
      GIT_SSL_CAINFO: copy,
    });
    expect((await stat(copy)).mode & 0o777).toBe(0o400);
  });

  test("the sandbox copy keeps public roots so replacing a default trust store is safe", async () => {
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
