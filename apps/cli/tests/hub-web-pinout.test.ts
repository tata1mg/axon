// biome-ignore-all lint/suspicious/noTemplateCurlyInString: catalog templates use literal ${input:<id>} references.
import { expect, test } from "bun:test";

import type { McpItem } from "../src/hub/web/catalog/model.ts";
import { packageOf, pinout, pinsSummary, shortLabel } from "../src/hub/web/catalog/pinout.ts";

function item(
  overrides: Partial<McpItem["spec"]> = {},
  prerequisiteStatus: McpItem["prerequisiteStatus"] = [],
): McpItem {
  return {
    kind: "mcp",
    slug: "redash",
    revision: 1,
    tier: "guided",
    featured: false,
    publishedAt: "2026-11-18T10:00:00Z",
    metadata: { name: "Redash", summary: "", tags: [] },
    local: { state: "not_installed" },
    prerequisiteStatus,
    spec: {
      server: {
        command: "npx",
        args: ["-y", "@suthio/redash-mcp"],
        env: { REDASH_URL: "https://redash.example/", REDASH_API_KEY: "${input:api_key}" },
        exposure: "codemode",
      },
      inputs: [
        { id: "api_key", label: "Redash API key", type: "secret", required: true, help: [] },
        { id: "workspace", label: "Workspace", type: "text", required: false, help: [] },
      ],
      prerequisites: [{ id: "node", label: "Node.js", detect: { executable: "npx" }, help: [] }],
      steps: [],
      afterInstall: [],
      ...overrides,
    },
  };
}

test("env keys fed by an input are pins the user provides; literal ones are preset", () => {
  const { left } = pinout(item());
  expect(left.map((pin) => [pin.label, pin.kind])).toEqual([
    ["REDASH_URL", "preset"],
    ["REDASH_API_KEY", "input"],
    ["WORKSPACE", "input"],
  ]);
  expect(left[1]?.detail).toContain("(secret)");
  expect(left[2]?.detail).toContain("optional");
});

test("the right side shows transport, tool exposure, and detected prerequisites", () => {
  const found = pinout(item({}, [{ id: "node", found: true, path: "/usr/bin/npx" }]));
  expect(found.right.map((pin) => [pin.label, pin.kind])).toEqual([
    ["STDIO", "info"],
    ["CODE MODE", "info"],
    ["NODE.JS", "found"],
  ]);
  const missing = pinout(item({}, [{ id: "node", found: false }]));
  expect(missing.right.at(-1)?.kind).toBe("missing");
});

test("remote servers connect over HTTP and never leak the URL path", () => {
  const remote = item({
    server: { url: "https://mcp.example.com/v1/mcp?token=x", exposure: "deferred" },
    inputs: [],
    prerequisites: [],
  });
  expect(pinout(remote).right[0]?.detail).toBe("Connects to mcp.example.com");
  expect(packageOf(remote)).toEqual({ label: "Remote", target: "mcp.example.com" });
  expect(pinsSummary(remote)).toBe("None");
});

test("pins summary and labels stay short", () => {
  expect(pinsSummary(item())).toBe("2 inputs");
  expect(pinsSummary(item({ inputs: item().spec.inputs.slice(0, 1) }))).toBe("1 secret");
  expect(shortLabel("GITHUB_PERSONAL_ACCESS_TOKEN", 14)).toHaveLength(14);
  expect(shortLabel("GITHUB_PERSONAL_ACCESS_TOKEN", 14)).toBe("GITHUB_…_TOKEN");
  expect(shortLabel("SHORT", 14)).toBe("SHORT");
});
