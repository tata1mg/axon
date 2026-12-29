import axonExtensionAsset from "../harnesses/pi/resources/extensions/axon.ts" with { type: "file" };
import axonAuthExtensionAsset from "../harnesses/pi/resources/extensions/axon-auth.ts" with {
  type: "file",
};
import axonChangelogExtensionAsset from "../harnesses/pi/resources/extensions/axon-changelog.ts" with {
  type: "file",
};
import axonLiteLLMOnboardingExtensionAsset from "../harnesses/pi/resources/extensions/axon-litellm-onboarding.ts" with {
  type: "file",
};
import axonUpdateNoticeExtensionAsset from "../harnesses/pi/resources/extensions/axon-update-notice.ts" with {
  type: "file",
};
import compactionExtensionAsset from "../harnesses/pi/resources/extensions/compaction.ts" with {
  type: "file",
};
import customAgentsExtensionAsset from "../harnesses/pi/resources/extensions/custom-agents.ts" with {
  type: "file",
};
import customRunExtensionAsset from "../harnesses/pi/resources/extensions/custom-run.mjs" with {
  type: "file",
};
import customWorkflowsExtensionAsset from "../harnesses/pi/resources/extensions/custom-workflows.ts" with {
  type: "file",
};
import managedConfigExtensionAsset from "../harnesses/pi/resources/extensions/managed-config.ts" with {
  type: "file",
};
import modelRecommenderExtensionAsset from "../harnesses/pi/resources/extensions/model-recommender.ts" with {
  type: "file",
};
import piOrgTelemetryExtensionAsset from "../harnesses/pi/resources/extensions/pi-org-telemetry.mjs" with {
  type: "file",
};
import requestContextExtensionAsset from "../harnesses/pi/resources/extensions/request-context.mjs" with {
  type: "file",
};
import safehouseMcpExtensionAsset from "../harnesses/pi/resources/extensions/safehouse-mcp.ts" with {
  type: "file",
};
import sessionBackupExtensionAsset from "../harnesses/pi/resources/extensions/session-backup.mjs" with {
  type: "file",
};
import sessionNamingExtensionAsset from "../harnesses/pi/resources/extensions/session-naming.ts" with {
  type: "file",
};
import subagentProviderExtensionAsset from "../harnesses/pi/resources/extensions/subagent-provider.ts" with {
  type: "file",
};
import t3CodemodeExposureExtensionAsset from "../harnesses/pi/resources/extensions/t3-codemode-exposure.ts" with {
  type: "file",
};
// Keep the embedded asset distinct from the TypeScript module imported as code.
import terminalPermissionsExtensionAsset from "../harnesses/pi/resources/extensions/terminal-permissions.mjs" with {
  type: "file",
};
import tuiDefaultModelExtensionAsset from "../harnesses/pi/resources/extensions/tui-default-model.ts" with {
  type: "file",
};
import webSearchExtensionAsset from "../harnesses/pi/resources/extensions/web-search.ts" with {
  type: "file",
};
import axonSkillAsset from "../harnesses/pi/resources/skills/axon/SKILL.md" with { type: "file" };
import axonDarkThemeAsset from "../harnesses/pi/resources/themes/axon-dark.json" with {
  type: "file",
};
import axonLightThemeAsset from "../harnesses/pi/resources/themes/axon-light.json" with {
  type: "file",
};

import {
  type PiResourceManifestEntry,
  parseAxonManifest,
} from "../harnesses/pi/setup/packages/manifest.ts";

const SAFEHOUSE_MCP_RESOURCE = Object.freeze({
  id: "safehouse-mcp",
  type: "extension",
  destination: "pi/extensions/safehouse-mcp.ts",
}) satisfies PiResourceManifestEntry;

const SESSION_BACKUP_RESOURCE = Object.freeze({
  id: "session-backup",
  type: "extension",
  destination: "pi/extensions/session-backup.mjs",
}) satisfies PiResourceManifestEntry;

const SESSION_NAMING_RESOURCE = Object.freeze({
  id: "session-naming",
  type: "extension",
  destination: "pi/extensions/session-naming.ts",
}) satisfies PiResourceManifestEntry;

const MANAGED_CONFIG_RESOURCE = Object.freeze({
  id: "managed-config",
  type: "extension",
  destination: "pi/extensions/managed-config.ts",
}) satisfies PiResourceManifestEntry;

const TUI_DEFAULT_MODEL_RESOURCE = Object.freeze({
  id: "tui-default-model",
  type: "extension",
  destination: "pi/extensions/tui-default-model.ts",
}) satisfies PiResourceManifestEntry;

const AXON_CORE_RESOURCE = Object.freeze({
  id: "axon-core",
  type: "extension",
  destination: "pi/extensions/axon.ts",
}) satisfies PiResourceManifestEntry;

const AXON_CHANGELOG_RESOURCE = Object.freeze({
  id: "axon-changelog",
  type: "extension",
  destination: "pi/extensions/axon-changelog.ts",
}) satisfies PiResourceManifestEntry;

const AXON_UPDATE_NOTICE_RESOURCE = Object.freeze({
  id: "axon-update-notice",
  type: "extension",
  destination: "pi/extensions/axon-update-notice.ts",
}) satisfies PiResourceManifestEntry;

const AXON_AUTH_RESOURCE = Object.freeze({
  id: "axon-auth",
  type: "extension",
  destination: "pi/extensions/axon-auth.ts",
}) satisfies PiResourceManifestEntry;

const AXON_LITELLM_ONBOARDING_RESOURCE = Object.freeze({
  id: "axon-litellm-onboarding",
  type: "extension",
  destination: "pi/extensions/axon-litellm-onboarding.ts",
}) satisfies PiResourceManifestEntry;

const PI_ORG_TELEMETRY_RESOURCE = Object.freeze({
  id: "pi-org-telemetry",
  type: "extension",
  destination: "pi/extensions/pi-org-telemetry.mjs",
}) satisfies PiResourceManifestEntry;

const MODEL_RECOMMENDER_RESOURCE = Object.freeze({
  id: "model-recommender",
  type: "extension",
  destination: "pi/extensions/model-recommender.ts",
}) satisfies PiResourceManifestEntry;

const COMPACTION_RESOURCE = Object.freeze({
  id: "compaction",
  type: "extension",
  destination: "pi/extensions/compaction.ts",
}) satisfies PiResourceManifestEntry;

const CUSTOM_AGENTS_RESOURCE = Object.freeze({
  id: "custom-agents",
  type: "extension",
  destination: "pi/extensions/custom-agents.ts",
}) satisfies PiResourceManifestEntry;

const CUSTOM_WORKFLOWS_RESOURCE = Object.freeze({
  id: "custom-workflows",
  type: "extension",
  destination: "pi/extensions/custom-workflows.ts",
}) satisfies PiResourceManifestEntry;

const CUSTOM_RUN_RESOURCE = Object.freeze({
  id: "custom-run",
  type: "extension",
  destination: "pi/extensions/custom-run.mjs",
}) satisfies PiResourceManifestEntry;

const SUBAGENT_PROVIDER_RESOURCE = Object.freeze({
  id: "subagent-provider",
  type: "extension",
  destination: "pi/extensions/subagent-provider.ts",
}) satisfies PiResourceManifestEntry;

const REQUEST_CONTEXT_RESOURCE = Object.freeze({
  id: "request-context",
  type: "extension",
  destination: "pi/extensions/request-context.mjs",
}) satisfies PiResourceManifestEntry;

const WEB_SEARCH_RESOURCE = Object.freeze({
  id: "web-search",
  type: "extension",
  destination: "pi/extensions/web-search.ts",
}) satisfies PiResourceManifestEntry;

const TERMINAL_PERMISSIONS_RESOURCE = Object.freeze({
  id: "terminal-permissions",
  type: "extension",
  destination: "pi/extensions/terminal-permissions.mjs",
}) satisfies PiResourceManifestEntry;

const T3_CODEMODE_EXPOSURE_RESOURCE = Object.freeze({
  id: "t3-codemode-exposure",
  type: "extension",
  destination: "pi/extensions/t3-codemode-exposure.ts",
}) satisfies PiResourceManifestEntry;

// A single-file skill: every resource gets its own `--skill` flag, so bundled
// reference files would each load as a separate standalone skill.
const AXON_SKILL_RESOURCE = Object.freeze({
  id: "axon-skill",
  type: "skill",
  destination: "pi/skills/axon/SKILL.md",
}) satisfies PiResourceManifestEntry;

const AXON_DARK_THEME_RESOURCE = Object.freeze({
  id: "axon-dark-theme",
  type: "theme",
  destination: "pi/themes/axon-dark.json",
}) satisfies PiResourceManifestEntry;

const AXON_LIGHT_THEME_RESOURCE = Object.freeze({
  id: "axon-light-theme",
  type: "theme",
  destination: "pi/themes/axon-light.json",
}) satisfies PiResourceManifestEntry;

export const AXON_MANIFEST = parseAxonManifest({
  schemaVersion: 1,
  revision: "40",
  pi: {
    packages: [
      {
        id: "rpiv-ask-user-question",
        source: "npm:@juicesharp/rpiv-ask-user-question",
        required: true,
        versionPolicy: { kind: "exact", version: "2.15.0" },
        install: { action: "pi.install" },
      },
      {
        id: "pi-provider-litellm",
        source: "npm:pi-provider-litellm",
        required: true,
        versionPolicy: { kind: "exact", version: "5.1.0" },
        install: { action: "pi.install" },
      },
      {
        id: "pi-extensible-workflows",
        source: "npm:pi-extensible-workflows",
        required: true,
        versionPolicy: { kind: "exact", version: "6.4.0" },
        install: { action: "pi.install" },
      },
      {
        id: "pi-review",
        source: "git:github.com/earendil-works/pi-review",
        required: true,
        versionPolicy: {
          kind: "exact",
          commit: "f1de050504936046c0f85b21fec0e0a93ef394eb",
        },
        install: { action: "pi.install" },
      },
    ],
    resources: [
      MANAGED_CONFIG_RESOURCE,
      // Switch the model before the other extensions observe the new session.
      TUI_DEFAULT_MODEL_RESOURCE,
      AXON_CORE_RESOURCE,
      AXON_CHANGELOG_RESOURCE,
      AXON_UPDATE_NOTICE_RESOURCE,
      AXON_AUTH_RESOURCE,
      AXON_LITELLM_ONBOARDING_RESOURCE,
      SAFEHOUSE_MCP_RESOURCE,
      CUSTOM_AGENTS_RESOURCE,
      CUSTOM_WORKFLOWS_RESOURCE,
      CUSTOM_RUN_RESOURCE,
      SUBAGENT_PROVIDER_RESOURCE,
      MODEL_RECOMMENDER_RESOURCE,
      SESSION_NAMING_RESOURCE,
      SESSION_BACKUP_RESOURCE,
      // Close telemetry after backup shutdown has emitted its final outcomes.
      PI_ORG_TELEMETRY_RESOURCE,
      WEB_SEARCH_RESOURCE,
      COMPACTION_RESOURCE,
      REQUEST_CONTEXT_RESOURCE,
      T3_CODEMODE_EXPOSURE_RESOURCE,
      // Run permission checks after the other managed tool-call handlers.
      TERMINAL_PERMISSIONS_RESOURCE,
      AXON_SKILL_RESOURCE,
      AXON_DARK_THEME_RESOURCE,
      AXON_LIGHT_THEME_RESOURCE,
    ],
  },
});

export interface EmbeddedPiResource extends PiResourceManifestEntry {
  readonly sourcePath: string;
}

export const EMBEDDED_PI_RESOURCES = Object.freeze([
  Object.freeze({
    ...SAFEHOUSE_MCP_RESOURCE,
    sourcePath: safehouseMcpExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...MANAGED_CONFIG_RESOURCE,
    sourcePath: managedConfigExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...TUI_DEFAULT_MODEL_RESOURCE,
    sourcePath: tuiDefaultModelExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...AXON_CORE_RESOURCE,
    // TypeScript resolves the source module while Bun's `file` loader returns its asset path.
    sourcePath: axonExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...AXON_CHANGELOG_RESOURCE,
    sourcePath: axonChangelogExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...AXON_UPDATE_NOTICE_RESOURCE,
    sourcePath: axonUpdateNoticeExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...AXON_AUTH_RESOURCE,
    sourcePath: axonAuthExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...AXON_LITELLM_ONBOARDING_RESOURCE,
    sourcePath: axonLiteLLMOnboardingExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...PI_ORG_TELEMETRY_RESOURCE,
    sourcePath: piOrgTelemetryExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...CUSTOM_AGENTS_RESOURCE,
    sourcePath: customAgentsExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...CUSTOM_WORKFLOWS_RESOURCE,
    sourcePath: customWorkflowsExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...CUSTOM_RUN_RESOURCE,
    sourcePath: customRunExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...SUBAGENT_PROVIDER_RESOURCE,
    sourcePath: subagentProviderExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...MODEL_RECOMMENDER_RESOURCE,
    sourcePath: modelRecommenderExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...SESSION_NAMING_RESOURCE,
    sourcePath: sessionNamingExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...SESSION_BACKUP_RESOURCE,
    sourcePath: sessionBackupExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...WEB_SEARCH_RESOURCE,
    sourcePath: webSearchExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...COMPACTION_RESOURCE,
    sourcePath: compactionExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...REQUEST_CONTEXT_RESOURCE,
    sourcePath: requestContextExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...T3_CODEMODE_EXPOSURE_RESOURCE,
    sourcePath: t3CodemodeExposureExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...TERMINAL_PERMISSIONS_RESOURCE,
    sourcePath: terminalPermissionsExtensionAsset as unknown as string,
  }),
  Object.freeze({
    ...AXON_SKILL_RESOURCE,
    sourcePath: axonSkillAsset,
  }),
  Object.freeze({
    ...AXON_DARK_THEME_RESOURCE,
    sourcePath: axonDarkThemeAsset as unknown as string,
  }),
  Object.freeze({
    ...AXON_LIGHT_THEME_RESOURCE,
    sourcePath: axonLightThemeAsset as unknown as string,
  }),
] as const satisfies readonly EmbeddedPiResource[]);
