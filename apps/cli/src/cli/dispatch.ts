import { intro } from "@clack/prompts";

import { resolveConfiguredPiVersion } from "../harnesses/pi/installation.ts";
import {
  classifyPiInvocation,
  currentPiInvocationEnvironment,
  ignoreOfflineRequest,
  isPiOffline,
  isPiPackageUpdate,
  isPiRpcMode,
} from "../harnesses/pi/setup/packages/invocation.ts";
import { resolveHarnessRegistration } from "../harnesses/registry.ts";
import { LauncherError } from "../launcher/errors.ts";
import { LAUNCHER_EXIT_STATUS } from "../launcher/exit-status.ts";
import { launchRegisteredHarness } from "../launcher/launch-harness.ts";
import { isRunningManagedBinary } from "../launcher/managed-binary.ts";
import { ensurePiWrapper } from "../launcher/pi-wrapper.ts";
import { PRODUCT_IDENTITY } from "../product/identity.ts";
import { resolveAxonPaths } from "../product/paths.ts";
import {
  runStartupUpdate,
  scheduleBackgroundUpdate,
  startSessionUpdateChecks,
} from "../updater/startup.ts";
import { runBackgroundUpdate } from "../updater/update.ts";
import { ensureAuthenticatedSession } from "./auth/ensure-session.ts";
import { runCustomRun, runCustomRunManagement } from "./commands/custom-run.ts";
import { runLauncherProgram } from "./launcher-program.ts";

async function runDefaultHarness(): Promise<void> {
  const invocationEnvironment = currentPiInvocationEnvironment();
  if (
    !invocationEnvironment.ci &&
    invocationEnvironment.stdinIsTty &&
    invocationEnvironment.stdoutIsTty
  ) {
    intro(PRODUCT_IDENTITY.displayName);
  }

  // Bare axon and axon pi share one verification and browser-login path.
  // Noninteractive runs still validate, but never prompt for browser login.
  await dispatch(["pi"]);
}

/** Applies launch-wide opt-ins before anything inspects the arguments or environment. */
export function prepareLaunchArguments(
  argumentsVector: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const [head, ...harnessArguments] = argumentsVector;
  if (head === undefined || (head !== "--no-safehouse" && !resolveHarnessRegistration(head))) {
    return argumentsVector;
  }
  return [head, ...ignoreOfflineRequest(environment, harnessArguments)];
}

/** Best effort: a missing wrapper must never block Axon itself. */
async function refreshPiWrapper(): Promise<void> {
  try {
    const paths = resolveAxonPaths();
    if (await isRunningManagedBinary(paths)) await ensurePiWrapper(paths);
  } catch {}
}

export async function dispatch(
  argumentsVector: readonly string[],
  options: { readonly safehouseDisabled?: boolean } = {},
): Promise<void> {
  const [head, ...remainingArguments] = argumentsVector;
  // Reserve the leading launcher flag; never scan prompt text or tokens after `--`.
  if (head === "--no-safehouse") {
    await dispatch(
      remainingArguments[0] === "pi" ? remainingArguments : ["pi", ...remainingArguments],
      { safehouseDisabled: true },
    );
    return;
  }
  const inlineOptOut = head === "pi" && remainingArguments[0] === "--no-safehouse";
  const safehouseDisabled = options.safehouseDisabled === true || inlineOptOut;
  const harnessArguments = inlineOptOut ? remainingArguments.slice(1) : remainingArguments;
  if (head === undefined) {
    await runDefaultHarness();
    return;
  }
  if (head === "__background-update") {
    await runBackgroundUpdate();
    return;
  }
  const registration = resolveHarnessRegistration(head);

  if (registration !== undefined) {
    // Saved execution is a deterministic headless route, never a parent prompt.
    // Select the project and validate inputs before authentication or setup.
    if (registration.id === "pi" && harnessArguments[0] === "run") {
      await runCustomRun(harnessArguments.slice(1), safehouseDisabled);
      return;
    }
    // Saved-run management; other `workflow ...` text stays an ordinary Pi prompt.
    if (
      registration.id === "pi" &&
      harnessArguments[0] === "workflow" &&
      ["list", "status", "stop", "retry", "resume"].includes(harnessArguments[1] ?? "")
    ) {
      await runCustomRunManagement(harnessArguments.slice(1), safehouseDisabled);
      return;
    }
    // Provider diagnostics need the managed version before login. Reading the pin
    // never resolves, installs or executes Pi, so no Axon Safehouse authorization is bypassed.
    if (
      registration.id === "pi" &&
      harnessArguments.length === 1 &&
      ["--version", "-v"].includes(harnessArguments[0] ?? "")
    ) {
      console.log(resolveConfiguredPiVersion(process.env));
      return;
    }
    if (
      registration.id === "pi" &&
      harnessArguments[0] === "update" &&
      !isPiPackageUpdate(harnessArguments)
    ) {
      throw new LauncherError(
        "axon pi update is disabled: Axon pins its own Pi executable",
        LAUNCHER_EXIT_STATUS.usage,
        {
          remediation:
            "Use axon pi update --extensions or axon pi update <source> for packages. Upgrade axon for a reviewed Pi version change.",
        },
      );
    }
    await refreshPiWrapper();
    // Interactive launches update in the foreground; RPC/JSON/scripted ones in a
    // detached, throttled worker that takes effect on the next launch.
    await runStartupUpdate(harnessArguments, safehouseDisabled ? { safehouseDisabled } : {});
    await scheduleBackgroundUpdate(harnessArguments);
    // Long interactive sessions keep installing releases in the background for Pi to announce.
    // The unref'd timer ends with this launcher, which waits for Pi to exit.
    await startSessionUpdateChecks(harnessArguments);
    const paths = resolveAxonPaths();
    const invocationKind = classifyPiInvocation(harnessArguments);
    // No Pi command may resolve, install, or launch its executable before verification.
    // RPC clients are the exception for a missing or expired login: the relay rejects
    // every managed request until the user signs in from the chat.
    const authentication = await ensureAuthenticatedSession(paths, {
      offline: isPiOffline(process.env, harnessArguments),
      interactive: invocationKind === "interactive",
      deferLogin: isPiRpcMode(harnessArguments),
    });
    if (authentication === "cancelled") return;
    await launchRegisteredHarness(registration, harnessArguments, {
      authenticationDeferred: authentication === "deferred",
      ...(safehouseDisabled ? { safehouseDisabled: true } : {}),
    });
    return;
  }

  // Launcher commands retain their own authentication and usage handling.
  await runLauncherProgram(argumentsVector);
}
