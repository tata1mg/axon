import type { EnvironmentOverrides } from "../../launcher/environment.ts";
import { piOptionTokens } from "./setup/packages/invocation.ts";

/** The terminal's Program Resume Protocol (OSC 7577) token. */
export const TERMINAL_RESUME_TOKEN_VARIABLE = "OSC7577_TOKEN";

/** Read by the axon extension (resources/extensions/axon.ts); keep the names in sync. */
export const PROGRAM_RESUME_VARIABLES = Object.freeze({
  token: "PI_AXON_RESUME_TOKEN",
  program: "PI_AXON_RESUME_PROGRAM",
  pid: "PI_AXON_RESUME_PID",
});

/**
 * Pi 1.7+ reports `pi [--agent-dir …] --session <id>` to OSC 7577 terminals, which would resume the
 * user's PATH Pi against Axon's agent directory without Axon's launcher, auth, or relay. Pi never
 * sees the terminal's token; the axon extension reports `axon pi --session <id>` in its place.
 */
export const PROGRAM_RESUME_REMOVALS: EnvironmentOverrides = Object.freeze({
  [TERMINAL_RESUME_TOKEN_VARIABLE]: undefined,
  ...Object.fromEntries(Object.values(PROGRAM_RESUME_VARIABLES).map((name) => [name, undefined])),
});

/**
 * Pi's restriction and resource flags (Pi 1.7 cli/args.ts RESUME_FLAGS), which Pi repeats in its
 * resume command so a session cannot come back with other tools or instructions. Axon does not
 * repeat them yet, so a launch that uses any of them is not offered to the terminal at all.
 */
const RESTRICTION_FLAGS: ReadonlySet<string> = new Set([
  "--tools",
  "-t",
  "--exclude-tools",
  "-xt",
  "--no-tools",
  "-nt",
  "--no-builtin-tools",
  "-nbt",
  "--extension",
  "-e",
  "--no-extensions",
  "-ne",
  "--no-mcp",
  "--skill",
  "--no-skills",
  "-ns",
  "--prompt-template",
  "--no-prompt-templates",
  "-np",
  "--theme",
  "--no-themes",
  "--no-context-files",
  "-nc",
  "--system-prompt",
  "--append-system-prompt",
  "--approve",
  "-a",
  "--no-approve",
  "-na",
  "--models",
]);

function usesRestrictionFlags(userArguments: readonly string[]): boolean {
  return piOptionTokens(userArguments).some((argument) => {
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    return RESTRICTION_FLAGS.has(equals === -1 ? argument : argument.slice(0, equals));
  });
}

/**
 * Hand the terminal's token to the axon extension for interactive launches. `program` is the
 * absolute path of the Axon binary to resume (undefined when there is none, as in source runs) and
 * `pid` the launcher's: the program the terminal brings back is `axon pi`, not the Pi process.
 */
export function createProgramResumeOverrides(
  inheritedEnvironment: NodeJS.ProcessEnv,
  options: {
    readonly interactive: boolean;
    readonly userArguments: readonly string[];
    readonly program: string | undefined;
    readonly pid?: number;
  },
): EnvironmentOverrides {
  const token = inheritedEnvironment[TERMINAL_RESUME_TOKEN_VARIABLE];
  if (
    !token ||
    !options.program ||
    !options.interactive ||
    usesRestrictionFlags(options.userArguments)
  ) {
    return PROGRAM_RESUME_REMOVALS;
  }
  return {
    ...PROGRAM_RESUME_REMOVALS,
    [PROGRAM_RESUME_VARIABLES.token]: token,
    [PROGRAM_RESUME_VARIABLES.program]: options.program,
    [PROGRAM_RESUME_VARIABLES.pid]: String(options.pid ?? process.pid),
  };
}
