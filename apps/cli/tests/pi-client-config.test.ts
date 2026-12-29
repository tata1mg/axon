import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadEncryptedSession, saveEncryptedSession } from "../src/cli/auth/session.ts";
import { normalizeManifestPackages } from "../src/harnesses/pi/setup/packages/manifest.ts";
import { AXON_MANIFEST } from "../src/product/manifest.ts";
import { resolveAxonPaths } from "../src/product/paths.ts";
import { requestBody } from "./fixtures/otlp-body.ts";
import { writePiPackageFixture } from "./fixtures/pi-packages.ts";

let root: string;
let server: ReturnType<typeof Bun.serve>;
let requests: string[] = [];
let authorization: string | null;
let mode: "valid" | "failed" | "switched" | "unreadable" | "writeFailed" = "valid";
let launchPreferences: Record<string, unknown> = {
  compaction: {
    enabled: true,
    model: "litellm/team/summary",
    thresholdTokens: 80000,
    maxOutputTokens: 8192,
    timeoutMs: 120000,
  },
  modelRecommender: { enabled: true, timeoutMs: 15000, autoSelectMs: 10000 },
  litellmClient: { defaultContextWindow: 128000 },
};
let productBodies: Buffer[] = [];
let codemodeEnabled: boolean | undefined = true;
let litellmMcpEnabled = true;
let showCacheMissNotices: boolean | undefined;
const projectRoot = resolve(import.meta.dir, "..");
const terminalPolicy = {
  yoloMode: false,
  requireApprovalCommands: ["git push"],
  blockedCommands: ["rm"],
  approvalTimeoutMs: 60_000,
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "axon-pi-config-"));
  const paths = resolveAxonPaths({ AXON_HOME: root, HOME: root });
  await saveEncryptedSession(paths, "initial-token");
  const packages = normalizeManifestPackages(AXON_MANIFEST);
  for (const entry of packages) {
    await writePiPackageFixture(entry, paths.pi);
  }
  await Bun.write(
    join(paths.pi, "settings.json"),
    JSON.stringify({ packages: packages.map((entry) => entry.configuredSource) }),
  );
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (path === "/api/v1/cli/config") {
        authorization = request.headers.get("authorization");
        if (mode === "failed") return new Response("unavailable", { status: 503 });
        if (mode === "switched") await saveEncryptedSession(paths, "different-account-token");
        if (mode === "unreadable") await Bun.write(paths.sharedAuthFile, "{invalid");
        if (mode === "writeFailed") await Bun.write(join(paths.pi, "settings.json"), "{invalid");
        return Response.json(
          {
            schemaVersion: 1,
            ...(codemodeEnabled === undefined
              ? {}
              : {
                  // Like the backend: pi.litellmMcpEnabled for CLI 1.0.x, litellmFeatures for newer.
                  pi: { codemodeEnabled, litellmMcpEnabled, showCacheMissNotices },
                  litellmFeatures: { mcp: litellmMcpEnabled, skills: false, budget: false },
                }),
            ...launchPreferences,
            terminalPermissions: terminalPolicy,
            webSearch: {
              enabled: true,
              model: "gemini-3.8-flash",
              allowedModels: ["gemini-3.8-flash"],
              timeoutMs: 60000,
              maxQueryCharacters: 20000,
              maxResultCharacters: 30000,
              maxOutputTokens: 8192,
              maxSources: 20,
              temperature: 1,
              useUrlContext: false,
              requireGrounding: true,
            },
            telemetry: {
              enabled: true,
              endpoint: "/api/v1/otel",
              protocol: "http/protobuf",
              traceSampleRatio: 0.5,
              metricExportIntervalMs: 15000,
              batchScheduleDelayMs: 30000,
              maxExportBatchSize: 1024,
              maxQueueSize: 8192,
            },
          },
          {
            headers: { "x-session-refresh-token": "rotated-token" },
          },
        );
      }
      if (path.startsWith("/api/v1/otel/")) {
        productBodies.push(await requestBody(request));
        return new Response(null, { headers: { "content-type": "application/x-protobuf" } });
      }
      return Response.json({ mcpServers: {} });
    },
  });
});
afterAll(async () => {
  server.stop(true);
  await rm(root, { recursive: true, force: true });
});

async function launchSpec(
  options: {
    interactive?: boolean;
    offline?: boolean;
    disabled?: boolean;
    searchDisabled?: boolean;
    admin?: boolean;
    safehouseDisabled?: boolean;
    providerOffline?: boolean;
    discoveryDisabled?: boolean;
    piOfflineEnvironment?: string;
    userArguments?: readonly string[];
    environment?: NodeJS.ProcessEnv;
    lifecycle?: boolean;
    catalogOnly?: boolean;
    relayStatuses?: {
      hub: number;
      safehouse: number;
      access: number;
      configure: number;
      telemetry: number;
    };
  } = {},
) {
  const script = [
    'import { createPiAdapter } from "./src/harnesses/pi/adapter.ts";',
    'import { resolveHarnessRegistration } from "./src/harnesses/registry.ts";',
    'import { resolveAxonPaths } from "./src/product/paths.ts";',
    'Object.defineProperty(process.stdin, "isTTY", { value: ' +
      (options.interactive !== false) +
      " });",
    'Object.defineProperty(process.stdout, "isTTY", { value: ' +
      (options.interactive !== false) +
      " });",
    // These adapter-only tests inspect launch specs; no process may run through this stub.
    `const axonSafehouse = { disabled: ${options.safehouseDisabled === true}, clientConfig() {}, async configurationPolicy() { throw new Error("Unexpected fixture policy review"); }, async wrap() { throw new Error("Unexpected fixture wrap"); }, async run() { throw new Error("Unexpected fixture process"); }, dispose() {} };`,
    `const context = { cwd: process.env.HOME, environment: process.env, paths: resolveAxonPaths(), registration: resolveHarnessRegistration("pi"), executable: "/unused", axonSafehouse, catalogOnly: ${options.catalogOnly === true}, prepareAxonSafehouseRestart() { throw new Error("Unexpected fixture restart"); } };`,
    'import { flushProductTelemetry } from "./src/telemetry/client.ts";',
    'import { emitProductEvent } from "./src/telemetry/product-events.ts";',
    ...(options.lifecycle
      ? ['emitProductEvent({ category: "startup", stage: "prepare", outcome: "success" });']
      : []),
    "const adapter = createPiAdapter();",
    "const args = " +
      JSON.stringify(
        options.userArguments ??
          (options.admin ? ["--help"] : options.offline ? ["--offline"] : ["hello"]),
      ) +
      ";",
    "await adapter.prepare(context, args);",
    "const spec = await adapter.buildLaunchSpec(context, args);",
    ...(options.relayStatuses === undefined
      ? []
      : [
          'const headers = { Authorization: "Bearer " + spec.environment.PI_AXON_AUTH_RELAY_KEY };',
          "const request = async (path, options) => {",
          "  const response = await fetch(new URL(path, spec.environment.PI_AXON_AUTH_RELAY_URL), options);",
          "  await response.body?.cancel();",
          "  return response.status;",
          "};",
          'const hub = await request("/_axon/hub/open", { method: "POST", headers: { ...headers, Origin: "null" } });',
          'const safehouseRequest = (route, body) => request("/_axon/axon-safehouse/" + route, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });',
          'const safehouse = await safehouseRequest("execute", {});',
          'const access = await safehouseRequest("access", { accessRequest: crypto.randomUUID() });',
          'const configure = await safehouseRequest("configure", {});',
          'const telemetry = await request("/api/v1/otel/v1/traces", { method: "POST", headers });',
        ]),
    "console.log(JSON.stringify({ environment: spec.environment, arguments: spec.arguments" +
      (options.relayStatuses === undefined
        ? ""
        : ", relayStatuses: { hub, safehouse, access, configure, telemetry }") +
      " }));",
    ...(options.lifecycle
      ? [
          'emitProductEvent({ category: "startup", stage: "spawn", outcome: "success" });',
          "await flushProductTelemetry(context.paths, spec.offline);",
        ]
      : []),
    "spec.dispose?.();",
  ].join("\n");
  const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", script], {
    cwd: projectRoot,
    env: {
      ...process.env,
      HOME: root,
      CI: "false",
      AXON_HOME: root,
      AXON_SERVICE_ORIGIN: server.url.origin,
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://env.example.test",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://env.example.test/v1/traces",
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=env-secret",
      OTEL_BSP_SCHEDULE_DELAY: "100",
      OTEL_BLRP_SCHEDULE_DELAY: "200",
      OTEL_BSP_MAX_EXPORT_BATCH_SIZE: "1",
      OTEL_BLRP_MAX_EXPORT_BATCH_SIZE: "2",
      OTEL_BSP_MAX_QUEUE_SIZE: "64",
      OTEL_BLRP_MAX_QUEUE_SIZE: "128",
      PI_ORG_OTEL_ENABLED: options.disabled ? "false" : "true",
      PI_WEB_SEARCH_ENABLED: options.searchDisabled ? "false" : "true",
      PI_WEB_SEARCH_MODEL: "local-search",
      PI_TERMINAL_MANAGED_CONFIG: "inherited-marker",
      PI_OFFLINE: options.piOfflineEnvironment,
      LITELLM_OFFLINE: options.providerOffline ? "1" : undefined,
      LITELLM_DISCOVERY_TIMEOUT_MS: options.discoveryDisabled ? "0" : undefined,
      PI_COMPACTION_ENABLED: "false",
      PI_COMPACTION_MODEL: "litellm/local",
      PI_COMPACTION_THRESHOLD_TOKENS: "100000",
      PI_COMPACTION_MAX_OUTPUT_TOKENS: "1",
      PI_COMPACTION_TIMEOUT_MS: "1",
      PI_MODEL_RECOMMENDER_DISABLED: "true",
      PI_MODEL_RECOMMENDER_TIMEOUT_MS: "1",
      PI_MODEL_RECOMMENDER_AUTO_SELECT_MS: "1",
      LITELLM_DEFAULT_CONTEXT_WINDOW: "9999",
      // Do not let an enclosing Axon session supply these startup preferences.
      LITELLM_ENABLE_MCP: undefined,
      LITELLM_ENABLE_SKILLS: undefined,
      LITELLM_ENABLE_BUDGET: undefined,
      PI_AXON_TUI_MODEL_PROVIDER: undefined,
      PI_AXON_TUI_MODEL: undefined,
      PI_AXON_TUI_THINKING_LEVEL: undefined,
      ...options.environment,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(status).toBe(0);
  expect(stderr).not.toContain("token");
  const spec = JSON.parse(stdout) as {
    environment: Record<string, string>;
    arguments: string[];
    relayStatuses?: typeof options.relayStatuses;
  };
  if (options.relayStatuses !== undefined)
    expect(spec.relayStatuses).toEqual(options.relayStatuses);
  if (options.userArguments) {
    expect(spec.arguments.slice(-options.userArguments.length)).toEqual([...options.userArguments]);
  }
  return spec.environment;
}

describe("real Pi adapter client config integration", () => {
  test("fetches once, applies remote precedence, and persists refresh without exposing it to Pi", async () => {
    requests = [];
    const environment = await launchSpec();
    expect(requests.filter((path) => path === "/api/v1/cli/config")).toHaveLength(1);
    expect(authorization).toBe("Bearer initial-token");
    expect(JSON.parse(environment["PI_TERMINAL_MANAGED_CONFIG"] ?? "null")).toEqual(terminalPolicy);
    expect(environment["OTEL_EXPORTER_OTLP_ENDPOINT"]).toBeUndefined();
    expect(environment["OTEL_EXPORTER_OTLP_PROTOCOL"]).toBe("http/protobuf");
    expect(environment["PI_ORG_OTEL_MANAGED_ENDPOINT"]).toBe(
      `${environment["PI_AXON_AUTH_RELAY_URL"]}/api/v1/otel`,
    );
    expect(environment["PI_ORG_OTEL_MANAGED_HOME"]).toBe(root);
    for (const processor of ["BSP", "BLRP"]) {
      expect(environment[`OTEL_${processor}_SCHEDULE_DELAY`]).toBe("30000");
      expect(environment[`OTEL_${processor}_MAX_EXPORT_BATCH_SIZE`]).toBe("1024");
      expect(environment[`OTEL_${processor}_MAX_QUEUE_SIZE`]).toBe("8192");
    }
    expect(environment["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"]).toBeUndefined();
    expect(environment["OTEL_EXPORTER_OTLP_HEADERS"]).toBeUndefined();
    const capability = environment["PI_AXON_AUTH_RELAY_KEY"];
    expect(capability).toBeString();
    expect(capability).not.toBe("rotated-token");
    expect(environment["LITELLM_API_KEY"]).toBe(capability);
    expect(environment["PI_AXON_CONFIG_REFRESH_ENABLED"]).toBe("true");
    expect(environment["PI_MODEL_RECOMMENDER_API_KEY"]).toBe(capability);
    const relayOrigin = environment["PI_AXON_AUTH_RELAY_URL"];
    if (relayOrigin === undefined) throw new Error("Missing local auth relay origin");
    expect(new URL(relayOrigin).hostname).toBe("127.0.0.1");
    expect(environment["LITELLM_BASE_URL"]).toBe(`${relayOrigin}/litellm`);
    expect(environment["PI_WEB_SEARCH_URL"]).toBe(`${relayOrigin}/litellm/v1/chat/completions`);
    expect(environment["PI_WEB_SEARCH_API_KEY"]).toBe(capability);
    expect(environment["PI_WEB_SEARCH_MODEL"]).toBe("gemini-3.8-flash");
    expect(environment["PI_WEB_SEARCH_TEMPERATURE"]).toBe("1");
    expect(environment["PI_WEB_SEARCH_REQUIRE_GROUNDING"]).toBe("true");
    expect(environment["PI_WEB_SEARCH_MODE"]).toBeUndefined();
    expect(environment["PI_WEB_SEARCH_THINKING_LEVEL"]).toBeUndefined();
    expect(environment["PI_WEB_SEARCH_SEARCH_CONTEXT_SIZE"]).toBeUndefined();
    expect(environment["PI_MODEL_RECOMMENDER_URL"]).toBe(
      `${relayOrigin}/api/v1/model-recommendations`,
    );
    const paths = resolveAxonPaths({ AXON_HOME: root, HOME: root });
    expect(await loadEncryptedSession(paths)).toBe("rotated-token");
    const settings = await Bun.file(join(paths.pi, "settings.json")).json();
    expect(settings.defaultTools).toEqual(["+grep", "+find", "+ls", "+codemode"]);
    expect(settings.notices.cacheMisses).toBe(true);
    // Optional LiteLLM features reach Pi as LITELLM_ENABLE_*, never as managed settings.
    expect(settings.litellm).toBeUndefined();
    expect(environment["LITELLM_ENABLE_MCP"]).toBe("1");
    expect(environment["LITELLM_ENABLE_SKILLS"]).toBe("0");
    expect(environment["LITELLM_ENABLE_BUDGET"]).toBe("0");
    expect(environment["PI_AXON_LITELLM_MANAGED_FEATURES"]).toBe("mcp,skills,budget");
    expect(settings.codemode).toBeUndefined();
    expect(settings.packages).toEqual(
      normalizeManifestPackages(AXON_MANIFEST).map((entry) => entry.configuredSource),
    );
  });

  test("one launch capability serves Hub, Safehouse and telemetry without opening a browser", async () => {
    // An unknown approval ID should reach the access relay (410), not a disabled route (404).
    await launchSpec({
      relayStatuses: { hub: 403, safehouse: 400, access: 410, configure: 503, telemetry: 200 },
    });
    await launchSpec({
      userArguments: ["--mode", "rpc"],
      environment: { PASEO_AGENT_ID: "paseo-fixture" },
      relayStatuses: { hub: 403, safehouse: 400, access: 410, configure: 404, telemetry: 200 },
    });
    await launchSpec({
      userArguments: ["--mode", "rpc"],
      catalogOnly: true,
      relayStatuses: { hub: 403, safehouse: 400, access: 404, configure: 404, telemetry: 200 },
    });
    await launchSpec({
      userArguments: ["-p", "hello"],
      relayStatuses: { hub: 404, safehouse: 400, access: 404, configure: 404, telemetry: 200 },
    });
  });

  test("config outage preserves env fallback without breaking the launch", async () => {
    mode = "failed";
    const settingsPath = join(root, "pi", "settings.json");
    const settings = await Bun.file(settingsPath).text();
    const environment = await launchSpec();
    expect(await Bun.file(settingsPath).text()).toBe(settings);
    expect(environment["OTEL_EXPORTER_OTLP_ENDPOINT"]).toBe("https://env.example.test");
    expect(environment["OTEL_EXPORTER_OTLP_HEADERS"]).toBe("authorization=env-secret");
    expect(environment["PI_ORG_OTEL_MANAGED_ENDPOINT"]).toBeUndefined();
    expect(environment["PI_ORG_OTEL_MANAGED_HOME"]).toBeUndefined();
    expect(environment["PI_TERMINAL_MANAGED_CONFIG"]).toBeUndefined();
    mode = "valid";
  });

  test("defaults are fetched even with both features disabled, but not offline or admin", async () => {
    for (const options of [
      { interactive: false },
      { offline: true },
      { disabled: true },
      { disabled: true, searchDisabled: true },
      { admin: true },
    ]) {
      requests = [];
      const environment = await launchSpec(options);
      if (options.offline || options.admin) {
        expect(requests).not.toContain("/api/v1/cli/config");
        expect(environment["PI_TERMINAL_MANAGED_CONFIG"]).toBeUndefined();
      } else {
        expect(requests.filter((path) => path === "/api/v1/cli/config")).toHaveLength(1);
      }
      expect(environment["PI_AXON_CONFIG_REFRESH_ENABLED"]).toBe(
        options.admin ? undefined : options.offline ? "false" : "true",
      );
      expect(environment["PI_ORG_OTEL_ENABLED"]).toBe(
        options.offline || options.admin ? "false" : "true",
      );
      expect(environment["PI_WEB_SEARCH_ENABLED"]).toBe(
        options.offline || options.admin ? "false" : "true",
      );
      expect(environment["PI_COMPACTION_MODEL"]).toBe(
        options.offline || options.admin ? "litellm/local" : "litellm/team/summary",
      );
    }
  });

  test("backend config edits change startup defaults without checking or blocking CLI overrides", async () => {
    const settingsPath = join(root, "pi", "settings.json");
    try {
      for (const codemode of [true, false]) {
        for (const mcp of [true, false]) {
          codemodeEnabled = codemode;
          litellmMcpEnabled = mcp;
          const environment = await launchSpec({
            disabled: true,
            searchDisabled: true,
            userArguments: ["--tools", "read,bash", "hello"],
          });
          const settings = await Bun.file(settingsPath).json();
          expect(settings.defaultTools).toEqual([
            "+grep",
            "+find",
            "+ls",
            codemode ? "+codemode" : "-codemode",
          ]);
          expect(environment["LITELLM_ENABLE_MCP"]).toBe(mcp ? "1" : "0");
        }
      }
      // A pipeline's own switch wins over the backend and is not managed on reload.
      litellmMcpEnabled = false;
      const environment = await launchSpec({
        disabled: true,
        searchDisabled: true,
        environment: { LITELLM_ENABLE_MCP: "1", LITELLM_ENABLE_BUDGET: "true" },
      });
      expect(environment["LITELLM_ENABLE_MCP"]).toBe("1");
      expect(environment["LITELLM_ENABLE_BUDGET"]).toBe("true");
      expect(environment["LITELLM_ENABLE_SKILLS"]).toBe("0");
      expect(environment["PI_AXON_LITELLM_MANAGED_FEATURES"]).toBe("skills");
    } finally {
      codemodeEnabled = true;
      litellmMcpEnabled = true;
    }
  });

  test("backend cache notice changes reach Pi settings on subsequent launches", async () => {
    const settingsPath = join(root, "pi", "settings.json");
    try {
      for (const enabled of [false, true]) {
        showCacheMissNotices = enabled;
        await launchSpec();
        const settings = await Bun.file(settingsPath).json();
        expect(settings.notices).toMatchObject({ cacheMisses: enabled, compactionCosts: enabled });
      }
    } finally {
      showCacheMissNotices = undefined;
    }
  });

  test("missing defaults, offline and administrative launches keep the last local default", async () => {
    const settingsPath = join(root, "pi", "settings.json");
    const settings = await Bun.file(settingsPath).text();
    codemodeEnabled = undefined;
    await launchSpec();
    expect(await Bun.file(settingsPath).text()).toBe(settings);
    codemodeEnabled = false;
    for (const options of [{ offline: true }, { admin: true }]) {
      await launchSpec(options);
      expect(await Bun.file(settingsPath).text()).toBe(settings);
    }
    codemodeEnabled = true;
  });

  test("administrative launches never receive a relay capability", async () => {
    const capabilities = [
      "PI_AXON_AUTH_RELAY_KEY",
      "LITELLM_API_KEY",
      "LITELLM_BASE_URL",
      "PI_MODEL_RECOMMENDER_API_KEY",
      "PI_WEB_SEARCH_API_KEY",
    ];
    const cases = [
      { userArguments: ["--help"], relay: true },
      { userArguments: ["mcp", "list"], relay: true },
      { userArguments: ["install", "npm:third-party"], relay: false },
      { userArguments: ["--help"], safehouseDisabled: true, relay: false },
      { userArguments: ["install", "npm:third-party"], safehouseDisabled: true, relay: false },
    ];
    // Ambient shell credentials must not reach administration either.
    const ambient = Object.fromEntries(capabilities.map((name) => [name, "ambient-secret"]));
    for (const { relay, ...options } of cases) {
      const environment = await launchSpec({ admin: true, environment: ambient, ...options });
      for (const name of capabilities) expect(environment[name]).toBeUndefined();
      // Safehouse's session profile needs a loopback origin for non-package administration.
      expect(environment["PI_AXON_AUTH_RELAY_URL"] !== undefined).toBe(relay);
      expect(environment["PI_WEB_SEARCH_ENABLED"]).toBe("false");
      expect(environment["PI_ORG_OTEL_ENABLED"]).toBe("false");
    }
  });

  test("does not persist defaults fetched for an account that changed during the request", async () => {
    mode = "switched";
    codemodeEnabled = false;
    const settingsPath = join(root, "pi", "settings.json");
    const settings = await Bun.file(settingsPath).text();
    try {
      const environment = await launchSpec();
      expect(await Bun.file(settingsPath).text()).toBe(settings);
      expect(environment["PI_TERMINAL_MANAGED_CONFIG"]).toBeUndefined();
      expect(environment["PI_ORG_OTEL_MANAGED_ENDPOINT"]).toBeUndefined();
      expect(environment["PI_WEB_SEARCH_MODEL"]).toBe("local-search");
      expect(environment["PI_COMPACTION_MODEL"]).toBe("litellm/local");
      expect(environment["PI_MODEL_RECOMMENDER_DISABLED"]).toBe("true");
      expect(environment["LITELLM_DEFAULT_CONTEXT_WINDOW"]).toBe("9999");
      expect(await loadEncryptedSession(resolveAxonPaths({ AXON_HOME: root, HOME: root }))).toBe(
        "different-account-token",
      );
    } finally {
      mode = "valid";
      codemodeEnabled = true;
    }
  });

  test("removes obsolete relay models before an online Pi launch", async () => {
    const oldRelay = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const cachePath = join(root, "pi", "models-store.json");
    const otherProvider = { models: [{ id: "keep" }], checkedAt: 123 };
    try {
      await Bun.write(
        cachePath,
        JSON.stringify({
          litellm: {
            models: [
              { id: "old", provider: "litellm", baseUrl: `${oldRelay.url.origin}/litellm/v1` },
            ],
          },
          openrouter: otherProvider,
        }),
      );
      const environment = await launchSpec();
      expect(environment["PI_AXON_AUTH_RELAY_URL"]).not.toBe(oldRelay.url.origin);
      expect(await Bun.file(cachePath).json()).toEqual({ openrouter: otherProvider });
    } finally {
      oldRelay.stop(true);
      await rm(cachePath, { force: true });
    }
  });

  test("offline, administrative, and discovery-disabled launches leave the model cache unchanged", async () => {
    const cachePath = join(root, "pi", "models-store.json");
    const content = JSON.stringify({
      litellm: {
        models: [{ id: "old", provider: "litellm", baseUrl: "http://127.0.0.1:54320/litellm/v1" }],
      },
    });
    try {
      for (const options of [
        { offline: true },
        { admin: true },
        { providerOffline: true },
        { discoveryDisabled: true },
        // The provider treats any PI_OFFLINE presence as disabling startup discovery.
        { piOfflineEnvironment: "false" },
      ]) {
        await Bun.write(cachePath, content);
        await launchSpec(options);
        expect(await Bun.file(cachePath).text()).toBe(content);
      }
    } finally {
      await rm(cachePath, { force: true });
    }
  });

  test("all new sections share the startup fetch and are never persisted; removal restores local fallback", async () => {
    const original = launchPreferences;
    const settingsPath = join(root, "pi", "settings.json");
    try {
      requests = [];
      const environment = await launchSpec({ interactive: false });
      expect(requests.filter((path) => path === "/api/v1/cli/config")).toHaveLength(1);
      expect(environment).toMatchObject({
        PI_COMPACTION_ENABLED: "true",
        PI_COMPACTION_MODEL: "litellm/team/summary",
        PI_COMPACTION_THRESHOLD_TOKENS: "80000",
        PI_COMPACTION_MAX_OUTPUT_TOKENS: "8192",
        PI_COMPACTION_TIMEOUT_MS: "120000",
        PI_MODEL_RECOMMENDER_DISABLED: "false",
        PI_MODEL_RECOMMENDER_TIMEOUT_MS: "15000",
        PI_MODEL_RECOMMENDER_AUTO_SELECT_MS: "10000",
        LITELLM_DEFAULT_CONTEXT_WINDOW: "128000",
      });
      const settings = await Bun.file(settingsPath).text();
      expect(settings).not.toContain("summary");
      expect(settings).not.toContain("128000");
      expect(settings).not.toContain("PI_COMPACTION");
      launchPreferences = {
        compaction: { enabled: false, model: null },
        modelRecommender: { enabled: false },
        litellmClient: {},
      };
      const partial = await launchSpec();
      expect(partial).toMatchObject({
        PI_COMPACTION_ENABLED: "false",
        PI_COMPACTION_MODEL: "litellm/local",
        PI_COMPACTION_THRESHOLD_TOKENS: "100000",
        PI_MODEL_RECOMMENDER_DISABLED: "true",
        PI_MODEL_RECOMMENDER_AUTO_SELECT_MS: "1",
        LITELLM_DEFAULT_CONTEXT_WINDOW: "9999",
      });
      launchPreferences = {};
      const removed = await launchSpec();
      expect(removed["PI_COMPACTION_MODEL"]).toBe("litellm/local");
      expect(removed["LITELLM_DEFAULT_CONTEXT_WINDOW"]).toBe("9999");
      expect(await Bun.file(settingsPath).text()).toBe(settings);
    } finally {
      launchPreferences = original;
    }
  });

  describe("TUI default model launch preferences", () => {
    // An inherited marker never makes exported values look backend-managed.
    const marker = { PI_AXON_TUI_MODEL_MANAGED: "model,thinkingLevel" };
    const exported = {
      PI_AXON_TUI_MODEL_PROVIDER: "litellm",
      PI_AXON_TUI_MODEL: "anthropic/claude-opus-5.5",
      PI_AXON_TUI_THINKING_LEVEL: "high",
    };
    const none = [undefined, undefined, undefined, undefined];
    const cases: {
      name: string;
      options: NonNullable<Parameters<typeof launchSpec>[0]>;
      expected: (string | undefined)[];
      withoutBackendDefault?: boolean;
    }[] = [
      {
        name: "applies the backend default to an interactive launch",
        options: { environment: marker },
        expected: ["model,thinkingLevel", "litellm", "z-ai/glm-5.3", "max"],
      },
      {
        name: "preserves exported model and thinking preferences",
        options: { environment: { ...marker, ...exported } },
        expected: [undefined, "litellm", "anthropic/claude-opus-5.5", "high"],
      },
      {
        name: "preserves exported thinking while managing the model",
        options: { environment: { PI_AXON_TUI_THINKING_LEVEL: "low" } },
        expected: ["model", "litellm", "z-ai/glm-5.3", "low"],
      },
      {
        name: "omits TUI defaults from noninteractive launches",
        options: { interactive: false, environment: { ...marker, ...exported } },
        expected: none,
      },
      {
        name: "omits TUI defaults from RPC launches",
        options: { userArguments: ["--mode", "rpc"], environment: { ...marker, ...exported } },
        expected: none,
      },
      {
        name: "omits TUI defaults from print launches",
        options: { userArguments: ["-p", "hello"], environment: { ...marker, ...exported } },
        expected: none,
      },
      {
        name: "omits TUI defaults with an explicit model",
        options: {
          userArguments: ["--model", "litellm/other"],
          environment: { ...marker, ...exported },
        },
        expected: none,
      },
      {
        name: "omits TUI defaults with an explicit model list",
        options: { userArguments: ["--models=litellm/*"], environment: { ...marker, ...exported } },
        expected: none,
      },
      {
        name: "omits TUI defaults with an explicit provider and model",
        options: {
          userArguments: ["--provider", "litellm", "--model", "other"],
          environment: { ...marker, ...exported },
        },
        expected: none,
      },
      {
        name: "omits TUI defaults with an explicit thinking level",
        options: { userArguments: ["--thinking", "low"], environment: { ...marker, ...exported } },
        expected: none,
      },
      {
        name: "keeps absent backend defaults managed for reload",
        options: {},
        expected: ["model,thinkingLevel", undefined, undefined, undefined],
        withoutBackendDefault: true,
      },
    ];

    // Give each existing subprocess scenario its own deadline instead of sharing one across 11 launches.
    test.each(cases)("$name", async ({ options, expected, withoutBackendDefault }) => {
      const original = launchPreferences;
      const settingsPath = join(root, "pi", "settings.json");
      try {
        if (!withoutBackendDefault) {
          launchPreferences = {
            ...original,
            tuiDefaultModel: { provider: "litellm", model: "z-ai/glm-5.3", thinkingLevel: "max" },
          };
        }
        const settings = await Bun.file(settingsPath).text();
        const environment = await launchSpec(options);
        expect([
          environment["PI_AXON_TUI_MODEL_MANAGED"],
          environment["PI_AXON_TUI_MODEL_PROVIDER"],
          environment["PI_AXON_TUI_MODEL"],
          environment["PI_AXON_TUI_THINKING_LEVEL"],
        ]).toEqual(expected);
        expect(await Bun.file(settingsPath).text()).toBe(settings);
      } finally {
        launchPreferences = original;
      }
    });
  });

  test("managed telemetry retains buffered startup events and flushes despite parent false/samplers", async () => {
    requests = [];
    productBodies = [];
    const environment = await launchSpec({
      disabled: true,
      searchDisabled: true,
      lifecycle: true,
      environment: {
        OTEL_TRACES_SAMPLER: "always_off",
        OTEL_TRACES_SAMPLER_ARG: "0",
        PI_WEB_SEARCH_MAX_SOURCES: "1",
      },
    });
    expect(environment["PI_ORG_OTEL_ENABLED"]).toBe("true");
    expect(environment["PI_WEB_SEARCH_ENABLED"]).toBe("true");
    expect(environment["PI_WEB_SEARCH_MAX_SOURCES"]).toBe("20");
    expect(requests.filter((path) => path === "/api/v1/cli/config")).toHaveLength(1);
    expect(productBodies.some((body) => body.includes(Buffer.from("prepare")))).toBe(true);
    expect(productBodies.some((body) => body.includes(Buffer.from("spawn")))).toBe(true);
  });

  test("verification read failure discards every fetched preference", async () => {
    const paths = resolveAxonPaths({ AXON_HOME: root, HOME: root });
    mode = "unreadable";
    try {
      const environment = await launchSpec({ lifecycle: true });
      expect(environment["PI_COMPACTION_MODEL"]).toBe("litellm/local");
      expect(environment["PI_MODEL_RECOMMENDER_DISABLED"]).toBe("true");
      expect(environment["LITELLM_DEFAULT_CONTEXT_WINDOW"]).toBe("9999");
      expect(environment["PI_ORG_OTEL_MANAGED_ENDPOINT"]).toBeUndefined();
      expect(environment["PI_WEB_SEARCH_MODEL"]).toBe("local-search");
      expect(environment["PI_TERMINAL_MANAGED_CONFIG"]).toBeUndefined();
    } finally {
      mode = "valid";
      await saveEncryptedSession(paths, "restored-token");
    }
  });

  test("optional Pi-defaults-write failure does not erase accepted environment preferences", async () => {
    const settingsPath = join(root, "pi", "settings.json");
    const settings = await Bun.file(settingsPath).text();
    mode = "writeFailed";
    try {
      const environment = await launchSpec();
      expect(environment["PI_COMPACTION_MODEL"]).toBe("litellm/team/summary");
      expect(environment["PI_ORG_OTEL_ENABLED"]).toBe("true");
      expect(environment["PI_MODEL_RECOMMENDER_DISABLED"]).toBe("false");
      expect(await Bun.file(settingsPath).text()).toBe("{invalid");
    } finally {
      mode = "valid";
      await Bun.write(settingsPath, settings);
    }
  });

  test("a malformed optional section is rejected alone, not partially applied", async () => {
    const original = launchPreferences;
    try {
      launchPreferences = { ...original, compaction: { enabled: true, timeoutMs: "invalid" } };
      const environment = await launchSpec({ disabled: true });
      expect(environment["PI_COMPACTION_ENABLED"]).toBe("false");
      expect(environment["PI_COMPACTION_MODEL"]).toBe("litellm/local");
      expect(environment["PI_MODEL_RECOMMENDER_DISABLED"]).toBe("false");
      expect(environment["PI_ORG_OTEL_ENABLED"]).toBe("true");
    } finally {
      launchPreferences = original;
    }
  });

  test("discovery cleanup uses final backend timeout in both conflict directions", async () => {
    const original = launchPreferences;
    const cachePath = join(root, "pi", "models-store.json");
    const content = JSON.stringify({
      litellm: {
        models: [{ id: "old", provider: "litellm", baseUrl: "http://127.0.0.1:54320/litellm/v1" }],
      },
    });
    try {
      for (const [local, remote] of [
        ["0", 5000],
        ["5000", 0],
      ] as const) {
        launchPreferences = { ...original, litellmClient: { discoveryTimeoutMs: remote } };
        await Bun.write(cachePath, content);
        const environment = await launchSpec({
          environment: { LITELLM_DISCOVERY_TIMEOUT_MS: local },
        });
        expect(environment["LITELLM_DISCOVERY_TIMEOUT_MS"]).toBe(String(remote));
        expect(await Bun.file(cachePath).text()).toBe(remote === 0 ? content : "{}\n");
      }
      for (const options of [
        { offline: true },
        { providerOffline: true },
        { piOfflineEnvironment: "false" },
      ]) {
        launchPreferences = { litellmClient: { discoveryTimeoutMs: 5000 } };
        await Bun.write(cachePath, content);
        await launchSpec(options);
        expect(await Bun.file(cachePath).text()).toBe(content);
      }
    } finally {
      launchPreferences = original;
      await rm(cachePath, { force: true });
    }
  });

  test("unsafe model cache is left untouched and does not block Pi startup", async () => {
    const cachePath = join(root, "pi", "models-store.json");
    try {
      await Bun.write(cachePath, "{malformed");
      const environment = await launchSpec();
      expect(environment["LITELLM_BASE_URL"]).toContain("/litellm");
      expect(await Bun.file(cachePath).text()).toBe("{malformed");
    } finally {
      await rm(cachePath, { force: true });
    }
  });
});
