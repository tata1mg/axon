import { expect, test } from "bun:test";

import type { FilesystemPreferences } from "../src/axon-safehouse/filesystem.ts";
import { formatFilesystemPermissions } from "../src/cli/commands/axon-safehouse.ts";

const preferences = (blockedHosts: string[]): FilesystemPreferences => ({
  schemaVersion: 1,
  projectMode: "read-write",
  readPaths: [],
  writePaths: [],
  deletePaths: [],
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

test("explains approvals outside the project and lists read/write/delete rules", () => {
  const output = formatFilesystemPermissions("/tmp/project", {
    ...preferences([]),
    writePaths: ["/tmp/shared"],
    deletePaths: ["/tmp/scratch"],
  });
  expect(output).toContain("Agent tools ask before using paths outside the project.");
  expect(output).toContain("Read/write/delete directories/files");
  expect(output).toContain("/tmp/scratch");
  expect(output).toContain("deleting outside the project asks");
  expect(output).toContain("Safehouse cannot grant more than that");
});

test("shows the network blocklist and its proxy caveats once a host is blocked", () => {
  const output = formatFilesystemPermissions("/tmp/project", preferences(["example.com"]));
  expect(output).toContain("Network host blocklist");
  expect(output).toContain("example.com");
  expect(output).toContain("can bypass this list");
  expect(output).not.toContain("credential helpers");
});
