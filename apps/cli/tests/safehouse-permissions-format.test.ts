import { expect, test } from "bun:test";

import type { FilesystemPreferences } from "../src/axon-safehouse/filesystem.ts";
import { formatFilesystemPermissions } from "../src/cli/commands/axon-safehouse.ts";

const preferences = (blockedHosts: string[]): FilesystemPreferences => ({
  schemaVersion: 1,
  projectMode: "read-write",
  readPaths: [],
  writePaths: [],
  denyPaths: [],
  blockedHosts,
});

test("omits the network blocklist and Git notes when no hosts are blocked", () => {
  const output = formatFilesystemPermissions("/tmp/project", preferences([]));
  expect(output).not.toContain("Network host blocklist");
  expect(output).not.toContain("networking allowed");
  expect(output).not.toContain("Git");
  expect(output).toContain("Rules and safeguards");
});

test("shows the network blocklist and its proxy caveats once a host is blocked", () => {
  const output = formatFilesystemPermissions("/tmp/project", preferences(["example.com"]));
  expect(output).toContain("Network host blocklist");
  expect(output).toContain("example.com");
  expect(output).toContain("can bypass this list");
  expect(output).not.toContain("credential helpers");
});
