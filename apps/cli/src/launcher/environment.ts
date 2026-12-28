export type EnvironmentVariableOwner =
  | "public"
  | "public-launcher"
  | "build-tooling"
  | "internal-updater";

export interface EnvironmentVariableDefinition {
  readonly owner: EnvironmentVariableOwner;
  readonly consumers: readonly string[];
  readonly mayReachHarness: boolean;
  readonly safeToPrint: boolean;
}

export type EnvironmentOverrides = Readonly<Record<string, string | undefined>>;

export const AXON_ENVIRONMENT_REGISTRY = Object.freeze({
  AXON_HOME: {
    owner: "public",
    consumers: ["launcher", "updater"],
    mayReachHarness: false,
    safeToPrint: true,
  },
  AXON_NO_UPDATE: {
    owner: "public",
    consumers: ["updater"],
    mayReachHarness: false,
    safeToPrint: true,
  },
  AXON_PIN: {
    owner: "public",
    consumers: ["updater"],
    mayReachHarness: false,
    safeToPrint: true,
  },
  AXON_ALLOW_CI_UPDATE: {
    owner: "public",
    consumers: ["updater"],
    mayReachHarness: false,
    safeToPrint: true,
  },
  AXON_DISABLE_SAFEHOUSE: {
    owner: "public-launcher",
    consumers: ["launcher"],
    mayReachHarness: false,
    safeToPrint: true,
  },
  AXON_WORKFLOW: {
    owner: "public",
    consumers: ["launcher product telemetry", "Pi org telemetry (workflow label)"],
    mayReachHarness: true,
    safeToPrint: true,
  },
  // A running Pi tool sets these so a subagent continues its trace; `axon` subagents need them too.
  AXON_LANGFUSE_TRACE_ID: {
    owner: "public",
    consumers: ["Pi request context (subagent Langfuse trace)"],
    mayReachHarness: true,
    safeToPrint: true,
  },
  // W3C traceparent of the running Pi tool's span, so a subagent's telemetry continues the trace.
  AXON_TRACEPARENT: {
    owner: "public",
    consumers: ["Pi organization telemetry (subagent trace parent)"],
    mayReachHarness: true,
    safeToPrint: true,
  },
  AXON_LANGFUSE_PARENT_OBSERVATION_ID: {
    owner: "public",
    consumers: ["Pi request context (subagent Langfuse parent)"],
    mayReachHarness: true,
    safeToPrint: true,
  },
  AXON_DEBUG: {
    owner: "public-launcher",
    consumers: ["launcher"],
    mayReachHarness: false,
    safeToPrint: true,
  },
  AXON_INTERNAL_NO_UPDATE: {
    owner: "internal-updater",
    consumers: ["updater"],
    mayReachHarness: false,
    safeToPrint: false,
  },
  AXON_SWAPPED: {
    owner: "internal-updater",
    consumers: ["updater"],
    mayReachHarness: false,
    safeToPrint: false,
  },
  AXON_SERVICE_ORIGIN: {
    owner: "build-tooling",
    consumers: ["local build tooling"],
    mayReachHarness: false,
    safeToPrint: true,
  },
  AXON_PI_BIN: {
    owner: "public-launcher",
    consumers: ["Pi pin validation (rejected)"],
    mayReachHarness: false,
    safeToPrint: true,
  },
  AXON_PI_VERSION: {
    owner: "public-launcher",
    consumers: ["Pi source development override; built CLI pin validation"],
    mayReachHarness: false,
    safeToPrint: true,
  },
} satisfies Readonly<Record<string, EnvironmentVariableDefinition>>);

export function createHarnessEnvironment(
  inheritedEnvironment: NodeJS.ProcessEnv = process.env,
  ...overrides: readonly EnvironmentOverrides[]
): NodeJS.ProcessEnv {
  const harnessEnvironment: NodeJS.ProcessEnv = {};

  for (const [name, value] of Object.entries(inheritedEnvironment)) {
    if (value === undefined) {
      continue;
    }

    if (!name.startsWith("AXON_")) {
      harnessEnvironment[name] = value;
      continue;
    }

    const definition = AXON_ENVIRONMENT_REGISTRY[name as keyof typeof AXON_ENVIRONMENT_REGISTRY] as
      | EnvironmentVariableDefinition
      | undefined;

    if (definition?.mayReachHarness) {
      harnessEnvironment[name] = value;
    }
  }

  for (const layer of overrides) {
    for (const [name, value] of Object.entries(layer)) {
      if (value === undefined) {
        delete harnessEnvironment[name];
      } else {
        harnessEnvironment[name] = value;
      }
    }
  }

  return harnessEnvironment;
}
