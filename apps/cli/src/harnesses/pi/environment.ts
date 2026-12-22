import { delimiter, dirname, join } from "node:path";

import { BUILD_INFO } from "../../build-info.ts";
import { createHarnessEnvironment, type EnvironmentOverrides } from "../../launcher/environment.ts";
import { resolveServiceUrl, SERVICE_ENDPOINTS } from "../../product/endpoints.ts";
import { PRODUCT_IDENTITY } from "../../product/identity.ts";
import type { AxonPaths } from "../../product/paths.ts";
import { randomStartupTip } from "../../product/tips.ts";
import { PROGRAM_RESUME_REMOVALS } from "./program-resume-environment.ts";
import { TUI_DEFAULT_MODEL_REMOVALS } from "./tui-default-model.ts";
import { UPDATE_NOTICE_REMOVALS } from "./update-notice-environment.ts";

const PI_PROCESS_OVERRIDES = Object.freeze({
  PI_SKIP_VERSION_CHECK: "1",
  PI_AXON_CLI_VERSION: BUILD_INFO.version,
  // Only a live managed relay can supply a diagnostic destination.
  PI_AXON_RELAY_LOG_FILE: undefined,
  // Backup storage is parent-owned; discard obsolete inherited locations too.
  PI_AXON_BACKUP_SERVICE_ORIGIN: undefined,
  PI_AXON_BACKUP_HOME: undefined,
  // Set again per launch for interactive launches only; see program-resume-environment.ts.
  ...PROGRAM_RESUME_REMOVALS,
  // Set again per launch from the backend and the user's exported values, for TUI launches only.
  ...TUI_DEFAULT_MODEL_REMOVALS,
  // Set again per launch for interactive managed-binary launches; see update-notice-environment.ts.
  ...UPDATE_NOTICE_REMOVALS,
  PI_MODEL_RECOMMENDER_URL: resolveServiceUrl(
    BUILD_INFO.serviceOrigin,
    SERVICE_ENDPOINTS.models.recommendations,
  ),
}) satisfies EnvironmentOverrides;

/**
 * Provider credentials documented by Pi (docs/providers.md) that are removed
 * from every Axon-launched Pi process, so ambient personal keys never
 * select a provider implicitly. LiteLLM variables are intentionally kept: the
 * pinned `pi-provider-litellm` package is the organization's provider path.
 * Cloud SDK configuration (AWS_*, GOOGLE_APPLICATION_CREDENTIALS, Cloudflare
 * account identifiers) and proxy variables are general-purpose and also kept.
 * The managed Axon extension hides the direct Bedrock catalog regardless of
 * ambient AWS credentials or saved Pi authentication.
 */
export const PI_STRIPPED_PROVIDER_VARIABLES: readonly string[] = Object.freeze([
  "AI_GATEWAY_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANT_LING_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AZURE_OPENAI_API_KEY",
  "BASETEN_API_KEY",
  "CEREBRAS_API_KEY",
  "CLOUDFLARE_API_KEY",
  "DEEPSEEK_API_KEY",
  "FIREWORKS_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "HF_TOKEN",
  "KIMI_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
  "MISTRAL_API_KEY",
  "NVIDIA_API_KEY",
  "OPENAI_API_KEY",
  // Pi recognizes this provider key; keep stripping it even without an OpenCode harness.
  "OPENCODE_API_KEY",
  "OPENROUTER_API_KEY",
  "QWEN_TOKEN_PLAN_API_KEY",
  "QWEN_TOKEN_PLAN_CN_API_KEY",
  "RADIUS_API_KEY",
  "TOGETHER_API_KEY",
  "XAI_API_KEY",
  "XIAOMI_API_KEY",
  "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
]);

const PI_PROVIDER_CREDENTIAL_REMOVALS: EnvironmentOverrides = Object.freeze(
  Object.fromEntries(PI_STRIPPED_PROVIDER_VARIABLES.map((name) => [name, undefined])),
);

function createPiDirectoryOverrides(paths: AxonPaths): EnvironmentOverrides {
  return Object.freeze({
    PI_CODING_AGENT_DIR: paths.pi,
    PI_CODING_AGENT_SESSION_DIR: paths.piSessions,
    PI_AXON_MCP_DIR: paths.piMcpDirectory,
  });
}

export function createPiEnvironment(
  inheritedEnvironment: NodeJS.ProcessEnv,
  paths: AxonPaths,
  ...additionalOverrides: readonly EnvironmentOverrides[]
): NodeJS.ProcessEnv {
  // Project Pi roots share the runtime's global helper binaries, including fd.
  // Derive the selected release's Pi root without using the project-scoped paths.pi.
  const sharedBin = join(dirname(paths.piRuntime), "pi", "bin");
  const inheritedPath = inheritedEnvironment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin";
  return createHarnessEnvironment(
    inheritedEnvironment,
    createPiDirectoryOverrides(paths),
    PI_PROCESS_OVERRIDES,
    {
      PATH: [...new Set([sharedBin, ...inheritedPath.split(delimiter).filter(Boolean)])].join(
        delimiter,
      ),
      // Select once per launch; header renders and status updates keep the same tip.
      PI_AXON_STARTUP_TIP: randomStartupTip(),
      // The provider extension gives settings.json displayName precedence.
      // Preserve explicit env values; brand only an otherwise unconfigured label.
      LITELLM_DISPLAY_NAME:
        inheritedEnvironment["LITELLM_DISPLAY_NAME"] ??
        `${PRODUCT_IDENTITY.displayName} AI Gateway`,
    },
    PI_PROVIDER_CREDENTIAL_REMOVALS,
    ...additionalOverrides,
  );
}
