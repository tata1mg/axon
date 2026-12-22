import { createAxonSafehouseOperations } from "../../axon-safehouse/operations.ts";
import { axonSafehouseFailure } from "../../axon-safehouse/policy.ts";
import { skipWithoutAxonSafehouse } from "../../axon-safehouse/tooling.ts";
import { BUILD_INFO } from "../../build-info.ts";
import { logDroppedRotation } from "../../cli/auth/auth-log.ts";
import {
  type AuthenticatedRequestRelay,
  startAuthenticatedRequestRelay,
} from "../../cli/auth/request-relay.ts";
import { loadEncryptedSession, refreshEncryptedSession } from "../../cli/auth/session.ts";
import { type ClientConfig, fetchClientConfig } from "../../cli/client-config.ts";
import { createPiHub } from "../../hub/pi-hub.ts";
import type { HarnessAdapter } from "../../launcher/contracts.ts";
import type { EnvironmentOverrides } from "../../launcher/environment.ts";
import { LauncherError } from "../../launcher/errors.ts";
import { LAUNCHER_EXIT_STATUS } from "../../launcher/exit-status.ts";
import { isRunningManagedBinary } from "../../launcher/managed-binary.ts";
import { createPiLoggingOverrides } from "../../logging/logger.ts";
import { PRODUCT_IDENTITY } from "../../product/identity.ts";
import type { AxonPaths } from "../../product/paths.ts";
import { closeProductTelemetry, initializeProductTelemetry } from "../../telemetry/client.ts";
import { createPiEnvironment } from "./environment.ts";
import {
  inspectPiRuntime,
  resolveConfiguredPiVersion,
  resolvePiExecutable,
} from "./installation.ts";
import {
  createCompactionOverrides,
  createLiteLLMClientOverrides,
  createModelRecommenderOverrides,
  createSessionNamingOverrides,
} from "./launch-preferences-environment.ts";
import { createLiteLLMFeatureOverrides } from "./litellm-features.ts";
import { invalidateStalePiRelayModels } from "./model-cache.ts";
import { createProgramResumeOverrides } from "./program-resume-environment.ts";
import {
  applyPiChangelogDefaults,
  applyPiDefaults,
  axonThemeArguments,
} from "./settings-defaults.ts";
import { type PiSetupResult, preparePiSetup } from "./setup/index.ts";
import { inspectPiPackages } from "./setup/packages/doctor.ts";
import { piOptionTokens } from "./setup/packages/invocation.ts";
import { createTelemetryOverrides } from "./telemetry-environment.ts";
import { createTerminalPermissionsOverrides } from "./terminal-permissions-environment.ts";
import { createTuiDefaultModelOverrides } from "./tui-default-model.ts";
import { createUpdateNoticeOverrides } from "./update-notice-environment.ts";
import { resolvePiVersion } from "./version.ts";
import { createWebSearchOverrides } from "./web-search-environment.ts";

/**
 * The binary a terminal should run to resume this session. The managed path survives updates, so
 * it is preferred whenever it is the running binary; other compiled copies (package managers)
 * resume themselves. Source runs have no binary to name.
 */
async function resumeProgram(paths: AxonPaths): Promise<string | undefined> {
  if (BUILD_INFO.isSourceRun) return undefined;
  return (await isRunningManagedBinary(paths)) ? paths.managedBinary : process.execPath;
}

export function createPiAdapter(): HarnessAdapter {
  let setup: PiSetupResult | undefined;

  const adapter: HarnessAdapter = {
    id: "pi",
    exactVersion: (context) => resolveConfiguredPiVersion(context.environment),
    resolveExecutable: (context, registration, options) =>
      resolvePiExecutable(context, registration, options),
    probeVersion: (context, executable) => resolvePiVersion(executable, context),
    prepare: async (context, userArguments) => {
      setup = await preparePiSetup(context, userArguments);
    },
    buildLaunchSpec: async (context, userArguments) => {
      if (setup === undefined) {
        throw new LauncherError(
          "pi launch was built before setup ran",
          LAUNCHER_EXIT_STATUS.materializationFailure,
          { remediation: `Run ${PRODUCT_IDENTITY.command} doctor pi.` },
        );
      }
      // Ordinary sessions reference the immutable, verified runtime directory
      // that setup materialized. Administration is forwarded untouched.
      const resourceArguments = setup.materialization?.arguments ?? [];
      const safehouseMcpEnabled =
        setup.invocationKind !== "administrative" &&
        context.axonSafehouse?.disabled !== true &&
        resourceArguments.some((argument) => argument.endsWith("/safehouse-mcp.ts")) &&
        !piOptionTokens(userArguments).includes("--no-mcp");
      // Select one connector explicitly instead of making Pi omit its built-in
      // after a /mcp collision, which produces a startup extension warning.
      const mcpArguments = safehouseMcpEnabled ? ["--no-mcp"] : [];
      let relay: AuthenticatedRequestRelay | undefined;
      let litellmOverrides: EnvironmentOverrides = {
        PI_AXON_AUTH_RELAY_URL: undefined,
        PI_AXON_AUTH_RELAY_KEY: undefined,
        PI_AXON_CONFIG_REFRESH_ENABLED: undefined,
      };
      let telemetryOverrides: EnvironmentOverrides = {};
      let webSearchOverrides: EnvironmentOverrides = {};
      let terminalPermissionsOverrides = createTerminalPermissionsOverrides();
      let featureOverrides: EnvironmentOverrides = {};
      if (setup.invocationKind !== "administrative") {
        try {
          await applyPiChangelogDefaults(
            context.paths,
            resolveConfiguredPiVersion(context.environment),
          );
        } catch (error) {
          // Lock timeouts in `cause` are rendered with owner details by the top-level handler.
          throw new LauncherError(
            "Could not prepare Axon's Pi startup settings safely",
            LAUNCHER_EXIT_STATUS.profileFailure,
            { cause: error, remediation: `Run ${PRODUCT_IDENTITY.command} doctor pi.` },
          );
        }
        let encryptedSession: string | undefined;
        try {
          encryptedSession = await loadEncryptedSession(context.paths);
        } catch {
          throw new LauncherError(
            "Saved Axon session could not be read safely",
            LAUNCHER_EXIT_STATUS.profileFailure,
            { remediation: `Run ${PRODUCT_IDENTITY.command} auth login --browser.` },
          );
        }
        let config: ClientConfig | undefined;
        // The mandatory Axon Safehouse fetch already contains these preferences. Reuse it only
        // for the same verified credential; identity changes require fresh authorization.
        if (encryptedSession && !setup.offline && !context.authenticationDeferred) {
          const authorizedConfig = context.axonSafehouse?.clientConfig(encryptedSession);
          const result = authorizedConfig
            ? { config: authorizedConfig, sessionRefreshToken: undefined }
            : await fetchClientConfig(encryptedSession, {
                // Startup precedes the TUI, so stderr diagnostics are safe here.
                onInvalidSection: (section) =>
                  console.error(
                    `${PRODUCT_IDENTITY.command}: ignored invalid client config section: ${section}`,
                  ),
              });
          // Persist rotation before passing the credential to the child. Config is
          // optional, so a failed local rotation must not prevent Pi launch.
          config = result.config;
          try {
            const usedSession = encryptedSession;
            if (
              result.sessionRefreshToken &&
              (await refreshEncryptedSession(
                context.paths,
                usedSession,
                result.sessionRefreshToken,
                {
                  source: "pi_startup",
                },
              ).catch(async (error: unknown) => {
                await logDroppedRotation(context.paths, "pi_startup", usedSession, {
                  outcome: "save_failed",
                });
                throw error;
              }))
            ) {
              encryptedSession = result.sessionRefreshToken;
            }
            const currentSession = await loadEncryptedSession(context.paths);
            // Another CLI/VS Code login may have switched users during the fetch.
            // Discard preferences obtained under the old credential in that case.
            if (currentSession !== encryptedSession) {
              config = undefined;
            }
            encryptedSession = currentSession;
          } catch {
            // An unverifiable account invalidates every fetched preference, not just disk defaults.
            config = undefined;
            /* Preserve the previous credential; no token diagnostics. */
          }
          if (config?.pi !== undefined) {
            try {
              const expectedSession = encryptedSession;
              await applyPiDefaults(context.paths, config.pi, {
                // Recheck the account after waiting for the shared settings lock, as on reload.
                beforeWrite: async () => {
                  if ((await loadEncryptedSession(context.paths)) !== expectedSession) {
                    throw new Error("Pi defaults account changed during startup");
                  }
                },
              });
            } catch {
              // Optional defaults must not overwrite unsafe settings or block Pi launch.
              console.error(`${PRODUCT_IDENTITY.command}: could not apply managed Pi defaults`);
            }
            // Optional disk-write failure must not erase valid environment preferences,
            // but an account switch/read failure while waiting for that write must.
            try {
              const currentSession = await loadEncryptedSession(context.paths);
              if (currentSession !== encryptedSession) config = undefined;
              encryptedSession = currentSession;
            } catch {
              config = undefined;
            }
          }
        }
        const axonSafehouse = context.axonSafehouse;
        if (!axonSafehouse) throw axonSafehouseFailure("Axon Safehouse is required");
        // One parent relay owns Hub, Safehouse operations, and authenticated backend traffic.
        relay = startAuthenticatedRequestRelay(context.paths, {
          ...(axonSafehouse.disabled
            ? {}
            : {
                axonSafehouseOperation: createAxonSafehouseOperations(
                  axonSafehouse,
                  {
                    executable: context.executable,
                    arguments: [],
                    // Workers must see the same provisioned fd/rg helpers as Pi.
                    environment: createPiEnvironment(context.environment, context.paths),
                    cwd: context.cwd,
                  },
                  context.paths,
                ),
              }),
          allowPiConfigRefresh: !setup.offline,
          // RPC clients run on this machine, so /axon-hub can open the local browser.
          ...(setup.invocationKind === "interactive" || setup.rpc
            ? { piHub: createPiHub(context.paths, { offline: setup.offline }) }
            : {}),
          ...(context.authenticationDeferred ? { signedOut: { session: encryptedSession } } : {}),
          allowTelemetry: config?.telemetry?.enabled === true,
          ...(!axonSafehouse.disabled && !context.catalogOnly
            ? setup.rpc
              ? { axonSafehouseUi: "rpc" }
              : setup.invocationKind === "interactive"
                ? { axonSafehouseUi: "tui" }
                : {}
            : {}),
          axonSafehouseConfigurationPolicy: () => axonSafehouse.configurationPolicy(),
          ...(axonSafehouse.startupPolicy
            ? { axonSafehouseStartupPolicy: axonSafehouse.startupPolicy }
            : {}),
          ...(context.prepareAxonSafehouseRestart
            ? { prepareAxonSafehouseRestart: context.prepareAxonSafehouseRestart }
            : {}),
          cwd: context.cwd,
        });
        telemetryOverrides = createTelemetryOverrides(
          context.environment,
          config?.telemetry,
          setup.offline,
          { home: context.paths.home, serviceOrigin: relay.origin },
        );
        await initializeProductTelemetry(context.paths, undefined, {
          decision: { offline: setup.offline, policy: config?.telemetry },
        });
        featureOverrides = {
          ...createCompactionOverrides(config?.compaction),
          ...createSessionNamingOverrides(config?.sessionNaming),
          ...createModelRecommenderOverrides(config?.modelRecommender),
          ...createLiteLLMClientOverrides(config?.litellmClient),
          ...createLiteLLMFeatureOverrides(context.environment, config?.litellmFeatures),
          ...createTuiDefaultModelOverrides(
            context.environment,
            setup.invocationKind === "interactive",
            userArguments,
            config?.tuiDefaultModel,
          ),
        };
        const effectiveProviderEnvironment = { ...context.environment, ...featureOverrides };
        // Startup discovery seeds fresh models, but Pi restores its cached catalog over
        // them. Old per-launch relay URLs would then hide otherwise available models.
        // Keep the cache intact whenever the provider will not discover replacements.
        if (
          encryptedSession &&
          !context.authenticationDeferred &&
          !setup.offline &&
          effectiveProviderEnvironment["PI_OFFLINE"] === undefined &&
          effectiveProviderEnvironment["LITELLM_OFFLINE"] !== "1" &&
          Number.parseInt(
            effectiveProviderEnvironment["LITELLM_DISCOVERY_TIMEOUT_MS"] ?? "",
            10,
          ) !== 0
        ) {
          try {
            await invalidateStalePiRelayModels(context.paths, relay.origin);
          } catch {
            console.error(
              `${PRODUCT_IDENTITY.command}: could not clean the managed Pi model cache; run /litellm-refresh if models are unavailable`,
            );
          }
        }
        webSearchOverrides = createWebSearchOverrides(
          context.environment,
          relay,
          config?.webSearch,
          setup.offline,
        );
        terminalPermissionsOverrides = createTerminalPermissionsOverrides(
          config?.terminalPermissions,
        );
        litellmOverrides = {
          LITELLM_API_KEY: relay.capability,
          LITELLM_BASE_URL: new URL("/litellm", relay.origin).toString(),
          PI_MODEL_RECOMMENDER_API_KEY: relay.capability,
          PI_MODEL_RECOMMENDER_URL: new URL(
            "/api/v1/model-recommendations",
            relay.origin,
          ).toString(),
          PI_AXON_AUTH_RELAY_URL: relay.origin,
          PI_AXON_AUTH_RELAY_KEY: relay.capability,
          // Display label only: Pi persists error text in session history.
          PI_AXON_RELAY_LOG_FILE: relay.diagnosticsLogLabel,
          PI_AXON_CONFIG_REFRESH_ENABLED: String(!setup.offline),
          PI_AXON_SAFEHOUSE_OPERATIONS: axonSafehouse.disabled ? undefined : "1",
        };
      } else {
        // Administration is exempt even if spawning it produces startup observations.
        // Remember resolved absence so command teardown cannot initiate a config fetch.
        await initializeProductTelemetry(context.paths, undefined, {
          decision: { offline: setup.offline },
        });
      }
      // Administrative invocations never receive a relay capability: package install
      // scripts and other third-party code must not reach LiteLLM or backend APIs.
      if (relay === undefined) {
        litellmOverrides = {
          ...litellmOverrides,
          LITELLM_API_KEY: undefined,
          LITELLM_BASE_URL: undefined,
          PI_MODEL_RECOMMENDER_API_KEY: undefined,
          PI_MODEL_RECOMMENDER_URL: undefined,
          PI_WEB_SEARCH_API_KEY: undefined,
          PI_WEB_SEARCH_URL: undefined,
          PI_WEB_SEARCH_ENABLED: "false",
          PI_ORG_OTEL_ENABLED: "false",
          PI_ORG_OTEL_MANAGED_ENDPOINT: undefined,
          PI_ORG_OTEL_MANAGED_HOME: undefined,
        };
        // Non-package administration (mcp, config, list, --help) uses the session
        // profile and needs a relay origin. Explicit package commands run as setup
        // with normal user permissions and no relay or application credentials.
        const packageAdministration = ["install", "remove", "uninstall", "update"].includes(
          userArguments[0] ?? "",
        );
        if (context.axonSafehouse?.disabled !== true && !packageAdministration) {
          relay = startAuthenticatedRequestRelay(context.paths, { cwd: context.cwd });
          litellmOverrides = { ...litellmOverrides, PI_AXON_AUTH_RELAY_URL: relay.origin };
        }
      }
      const themeArguments =
        setup.invocationKind === "interactive"
          ? await axonThemeArguments(context.paths, context.cwd, userArguments)
          : [];
      return Object.freeze({
        executable: context.executable,
        arguments: [...resourceArguments, ...themeArguments, ...mcpArguments, ...userArguments],
        environment: createPiEnvironment(
          context.environment,
          context.paths,
          litellmOverrides,
          telemetryOverrides,
          webSearchOverrides,
          terminalPermissionsOverrides,
          featureOverrides,
          // Distinguish the launcher's built-in selection flag from a user's
          // --no-mcp. Always replace inherited state, including nested Axon runs.
          {
            PI_AXON_SAFEHOUSE_MCP: safehouseMcpEnabled ? "enabled" : "disabled",
            // Pi's native MCP commands also keep OAuth refresh locks in the agent dir.
            ...(userArguments[0] === "mcp"
              ? { PI_CODING_AGENT_DIR: context.paths.piMcpDirectory }
              : {}),
          },
          await createPiLoggingOverrides(context.paths, context.environment),
          createProgramResumeOverrides(context.environment, {
            interactive: setup.invocationKind === "interactive",
            userArguments,
            program: await resumeProgram(context.paths),
          }),
          await createUpdateNoticeOverrides(context.paths, {
            interactive: setup.invocationKind === "interactive",
          }),
        ),
        cwd: context.cwd,
        offline: setup.offline,
        ...(relay === undefined
          ? {}
          : {
              dispose: () => {
                relay.dispose();
                void closeProductTelemetry();
              },
            }),
      });
    },
    doctor: async (context) => [
      ...(await skipWithoutAxonSafehouse("pi: managed runtime check", () =>
        inspectPiRuntime(context),
      )),
      ...(await skipWithoutAxonSafehouse("pi: package check", () => inspectPiPackages(context))),
    ],
  };

  return Object.freeze(adapter);
}
