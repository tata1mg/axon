import { confirm, isCancel } from "@clack/prompts";
import { Command, CommanderError } from "commander";
import { canonicalPath, readFilesystemPreferences } from "../axon-safehouse/filesystem.ts";
import { BUILD_INFO } from "../build-info.ts";
import { currentPiInvocationEnvironment } from "../harnesses/pi/setup/packages/invocation.ts";
import { resolveHarnessRegistration } from "../harnesses/registry.ts";
import { LauncherError } from "../launcher/errors.ts";
import { LAUNCHER_EXIT_STATUS } from "../launcher/exit-status.ts";
import { PRODUCT_IDENTITY } from "../product/identity.ts";
import { resolveAxonPaths } from "../product/paths.ts";
import {
  describeReleaseChannel,
  isReleaseChannel,
  releaseChannelForVersion,
} from "../product/release-channel.ts";
import { withUpdateProgress } from "../updater/progress.ts";
import { ReleaseAccessError } from "../updater/release.ts";
import { checkForUpdate, installUpdate, updateContext } from "../updater/update.ts";
import { ensureAxonSession } from "./auth/preflight.ts";
import {
  type AuthLoginOptions,
  runAuthLogin,
  runAuthLogout,
  runAuthStatus,
} from "./commands/auth.ts";
import { formatFilesystemPermissions, runHeadlessSafehouse } from "./commands/axon-safehouse.ts";
import { runDoctor } from "./commands/doctor.ts";
import { printHarnesses } from "./commands/harnesses.ts";
import { runHub } from "./commands/hub.ts";
import { printPaths } from "./commands/paths.ts";
import { runSessions, runSessionsInteractive } from "./commands/sessions.ts";
import { runSetup, type SetupOptions } from "./commands/setup.ts";
import { runUninstall, type UninstallOptions } from "./commands/uninstall.ts";

function setExitStatus(status: number): void {
  if (status !== 0) {
    process.exitCode = status;
  }
}

function createLauncherProgram(): Command {
  const program = new Command();
  program
    .name(PRODUCT_IDENTITY.command)
    .description(`${PRODUCT_IDENTITY.displayName} Pi launcher by DeputyDev`)
    .usage("<harness> [harness arguments...] | <command> [options]")
    .helpOption("-h, --help", "display launcher help")
    .version(
      // Stable builds print the bare version: every released stable updater compares it exactly.
      releaseChannelForVersion(BUILD_INFO.version) === "beta"
        ? `${BUILD_INFO.version} (channel: ${describeReleaseChannel(resolveAxonPaths().home)})`
        : BUILD_INFO.version,
      "-V, --version",
      "display launcher version and update channel",
    )
    .showHelpAfterError()
    .exitOverride();

  program
    .command("harnesses")
    .description("list supported harness IDs")
    .action(() => {
      printHarnesses();
    });

  program
    .command("paths")
    .description("show managed Axon paths")
    .action(async () => {
      printPaths(resolveAxonPaths());
    });

  const optionalProject = (project: string | undefined): { project?: string } =>
    project === undefined ? {} : { project };
  const configureSafehouse = (): never => {
    throw new LauncherError(
      "Axon Safehouse permissions must be reviewed and saved in the active Axon process",
      LAUNCHER_EXIT_STATUS.usage,
      {
        remediation: "Start axon pi, then use /safehouse. Changes apply immediately after saving.",
      },
    );
  };
  const safehouse = program
    .command("safehouse")
    .description("inspect saved project permissions; use /safehouse in Pi to edit them")
    .option("--project <directory>", "project whose saved permissions to inspect", process.cwd())
    .action(configureSafehouse);
  safehouse
    .command("configure")
    .alias("config")
    .description("use /safehouse inside Pi to save project filesystem rules and blocked hosts")
    .action(configureSafehouse);
  safehouse
    .command("show")
    .description(
      "show this project's saved filesystem rules and blocked hosts (defaults for a new project)",
    )
    .option("--json", "print only the local preference JSON for scripts")
    .action(async (options: { json?: boolean }) => {
      const paths = resolveAxonPaths();
      const project = await canonicalPath(safehouse.opts<{ project: string }>().project);
      const preferences = await readFilesystemPreferences(paths, project);
      if (options.json) {
        console.log(JSON.stringify(preferences, null, 2));
        return;
      }
      console.log(
        "Saved project permissions (defaults if not configured). Backend restrictions are revalidated on launch. Use /safehouse inside Pi to edit.",
      );
      console.log(formatFilesystemPermissions(project, preferences));
    });
  // Headless rule lists: no paths lists the policy; paths (colon-separated) add to it.
  const headlessProject = (command: Command): string | undefined =>
    command.opts<{ project?: string }>().project ?? safehouse.opts<{ project?: string }>().project;
  for (const [name, alias, description] of [
    ["read", "allow-read", "read-only paths: Pi and agent tools may read but not change them"],
    ["read-write", "allow-write", "read/write paths: full access, also inside a read-only path"],
    ["blocked", "deny", "blocked paths: nothing in Axon can read or change them"],
  ] as const) {
    safehouse
      .command(name)
      .alias(alias)
      .description(`list or add ${description}`)
      .argument("[paths...]", "paths, separated by colons or spaces; none lists the rule")
      .option("--project <directory>", "project whose saved permissions to use")
      .option("--json", "print the resulting list as JSON for scripts")
      .action(async (values: string[], options: { json?: boolean }, command: Command) => {
        await runHeadlessSafehouse(resolveAxonPaths(), name, values, {
          ...optionalProject(headlessProject(command)),
          ...(options.json ? { json: true } : {}),
        });
      });
  }
  safehouse
    .command("revoke")
    .description("remove the saved rule from paths, so parent rules and the defaults apply")
    .argument("<paths...>", "paths, separated by colons or spaces")
    .option("--project <directory>", "project whose saved permissions to use")
    .option("--json", "print the resulting read, read-write and blocked lists as JSON")
    .action(async (values: string[], options: { json?: boolean }, command: Command) => {
      await runHeadlessSafehouse(resolveAxonPaths(), "revoke", values, {
        ...optionalProject(headlessProject(command)),
        ...(options.json ? { json: true } : {}),
      });
    });
  for (const operation of ["allow-delete", "mode"] as const) {
    safehouse
      .command(operation)
      .description(
        operation === "mode"
          ? "set project read-only or read-write mode"
          : `${operation} a filesystem path`,
      )
      .argument(operation === "mode" ? "<read-only|read-write>" : "<paths...>")
      .action(configureSafehouse);
  }
  program
    .command("hub")
    .description("open the local browser hub to manage user-level MCP servers")
    .option("--no-open", "print the private hub link without opening a browser")
    .action((options: { open: boolean }) => runHub(resolveAxonPaths(), options));

  const auth = program.command("auth").description("manage the local Axon session");
  auth
    .command("login")
    .description("sign in to Axon from your browser")
    .option("--browser", "open the browser without a selection prompt")
    .action(async (options: AuthLoginOptions) => {
      await runAuthLogin(resolveAxonPaths(), options);
    });
  auth
    .command("status")
    .description("verify the saved Axon session with the auth service")
    .action(async () => {
      await runAuthStatus(resolveAxonPaths());
    });

  auth
    .command("logout")
    .description("clear the local sign-in credential shared with DeputyDev (no server revocation)")
    .action(async () => {
      await runAuthLogout(resolveAxonPaths());
    });

  const sessions = program
    .command("sessions")
    .description("manage session backups interactively, or use explicit subcommands for scripts")
    .action(() => runSessionsInteractive());
  sessions
    .command("list")
    .description("list latest owned remote backups")
    .action(() => runSessions("list"));
  sessions
    .command("status")
    .description("show administrator policy, confirmed and pending backup status")
    .action(() => runSessions("status"));
  sessions
    .command("retry")
    .description("explicitly retry repaired/access-restored snapshots")
    .action(() => runSessions("retry"));
  sessions
    .command("restore")
    .argument("<session-id>")
    .requiredOption("--cwd <checkout>", "existing local checkout")
    .option("--yes", "confirm this explicit download/fork without prompting")
    .action((id: string, options: { cwd: string; yes?: boolean }) =>
      runSessions("restore", id, options),
    );
  sessions
    .command("delete")
    .argument("<session-id>")
    .option("--yes", "confirm remote backup deletion")
    .action((id: string, options: { yes?: boolean }) => runSessions("delete", id, options));

  program
    .command("doctor")
    .description("diagnose the launcher and installed harnesses")
    .argument("[harness]", "stable harness ID")
    .action(async (harness: string | undefined) => {
      const environment = process.env;
      const status = await runDoctor(
        {
          cwd: process.cwd(),
          environment,
          paths: resolveAxonPaths(environment),
        },
        harness,
      );
      setExitStatus(status);
    });

  program
    .command("setup")
    .description("prepare Pi or configure the Paseo or T3 Code integration")
    .argument("<target>", "setup target: pi, paseo, or t3code")
    .option("--sync-packages", "install or repair required Pi packages")
    .option(
      "--config <path>",
      "app config path (defaults: ~/.paseo/config.json, ~/.t3/userdata/settings.json)",
    )
    .option("--yes", "accept updating an existing Axon integration without prompting")
    .action(async (target: string, options: SetupOptions) => {
      await runSetup(target, options);
    });

  program
    .command("update")
    .description("download and install the latest verified macOS release")
    .option("--check", "report whether a newer release is available without installing")
    .option("--channel <channel>", "switch the update channel to stable or beta")
    .option("--yes", "confirm returning to stable without prompting")
    .action(async (options: { check?: boolean; channel?: string; yes?: boolean }) => {
      if (options.channel !== undefined && !isReleaseChannel(options.channel)) {
        throw new LauncherError(
          "Update channel must be stable or beta",
          LAUNCHER_EXIT_STATUS.usage,
        );
      }
      const context = {
        ...updateContext(),
        ...(options.channel === undefined ? {} : { channel: options.channel }),
      };
      const channel = context.channel ?? describeReleaseChannel(context.paths.home);
      // Leaving beta may downgrade Axon; installers and scripts must opt in with --yes.
      if (
        options.channel === "stable" &&
        !options.check &&
        !options.yes &&
        (describeReleaseChannel(context.paths.home) !== "stable" ||
          releaseChannelForVersion(context.build.version) === "beta")
      ) {
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
          throw new LauncherError(
            "Returning to stable requires confirmation",
            LAUNCHER_EXIT_STATUS.usage,
            { remediation: "Run axon update --channel stable interactively, or add --yes." },
          );
        }
        const accepted = await confirm({
          message:
            "Return to stable? This may downgrade Axon. Stable settings are preserved separately from beta; chats and MCP servers are shared.",
        });
        if (isCancel(accepted) || !accepted) return;
      }
      if (options.check) {
        try {
          const available = await withUpdateProgress((onProgress) =>
            checkForUpdate({ ...context, onProgress }),
          );
          console.log(
            available
              ? `axon ${available} is available (${channel})`
              : `axon is up to date (${channel})`,
          );
        } catch (error) {
          throw new LauncherError(
            error instanceof ReleaseAccessError
              ? error.message
              : "could not check for axon updates",
            LAUNCHER_EXIT_STATUS.updateFailure,
            {
              cause: error,
              remediation: "Check network connectivity and retry axon update --check.",
            },
          );
        }
      } else {
        const installed = await withUpdateProgress((onProgress) =>
          installUpdate({ ...context, onProgress }),
        );
        console.log(installed ? `Updated axon to ${installed}` : "axon is up to date");
        console.log(
          `Update channel: ${context.channel ?? describeReleaseChannel(context.paths.home)}`,
        );
      }
    });

  program
    .command("uninstall")
    .description("remove the managed binary while preserving user data by default")
    .option("--remove-runtimes", "also remove cached immutable runtimes")
    .action(async (options: UninstallOptions) => {
      await runUninstall(resolveAxonPaths(), options);
    });

  program.hook("preAction", async (_command, actionCommand) => {
    const name = actionCommand.name();
    if (!["harnesses", "paths", "doctor", "setup"].includes(name)) return;
    // Let the action report invalid harness/operation usage without prompting.
    const harness = actionCommand.args[0];
    const setupOptions = actionCommand.opts<SetupOptions>();
    // App integration setup only edits local configuration and does not require sign-in.
    if (
      (name === "doctor" && harness !== undefined && !resolveHarnessRegistration(harness)) ||
      (name === "setup" &&
        (harness !== "pi" ||
          setupOptions.syncPackages !== true ||
          setupOptions.config !== undefined ||
          setupOptions.yes === true))
    )
      return;
    const invocation = currentPiInvocationEnvironment();
    await ensureAxonSession(resolveAxonPaths(), {
      interactive: !invocation.ci && invocation.stdinIsTty && invocation.stdoutIsTty,
    });
  });

  program.addHelpText(
    "after",
    `\nHarnesses:\n  ${PRODUCT_IDENTITY.command} pi [pi arguments...]\n  ${PRODUCT_IDENTITY.command} --no-safehouse [pi arguments...]\n  ${PRODUCT_IDENTITY.command} pi --no-safehouse [pi arguments...]\n\nSafehouse is enabled by default. When the backend allows local opt-out (AXON_SAFEHOUSE.ALLOW_LOCAL_OPT_OUT=true), disable it for an invocation with the leading --no-safehouse flag, or set AXON_DISABLE_SAFEHOUSE=1 (also accepts true or yes); otherwise both are ignored. Administrators can set AXON_SAFEHOUSE.ENABLED=false in backend config to disable it for everyone.\n\nExcept for a leading --no-safehouse, everything after a harness ID is passed to that harness without launcher parsing.`,
  );

  return program;
}

export async function runLauncherProgram(argumentsVector: readonly string[]): Promise<void> {
  const program = createLauncherProgram();

  if (argumentsVector.length === 0) {
    program.outputHelp();
    return;
  }

  try {
    await program.parseAsync([...argumentsVector], { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode !== 0) {
        process.exitCode = LAUNCHER_EXIT_STATUS.usage;
      }
      return;
    }

    throw error;
  }
}
