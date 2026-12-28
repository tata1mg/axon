import { execFile } from "node:child_process";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { isExecutableFile } from "../launcher/executable.ts";
import { shellQuote } from "../launcher/pi-wrapper.ts";
import { setupError } from "./json-config.ts";

const APP_NAME = "Orca (Axon).app";
const RESOURCE = "launch-orca.sh";
const LAUNCHER_ICON = "Orca.icns";
const LAUNCHER_ID = "com.tata1mg.axon.orca-launcher";
const ORCA_ID = "com.stablyai.orca";
const APPLET = `set launcherPath to POSIX path of (path to resource "${RESOURCE}")
do shell script ("/bin/sh " & quoted form of launcherPath)`;
const run = promisify(execFile);

function isFsError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Reads one string from a property list; undefined when the file or key is missing. */
async function plistValue(info: string, key: string): Promise<string | undefined> {
  return run("/usr/bin/plutil", ["-extract", key, "raw", info]).then(
    ({ stdout }) => stdout.trim(),
    () => undefined,
  );
}

/**
 * Finds the Orca app the launcher opens by bundle ID. Setup also accepts an `orca` CLI on
 * PATH, which does not prove the app is installed.
 */
export async function findOrcaApp(
  userHome: string,
  directories: readonly string[] = [join(userHome, "Applications"), "/Applications"],
): Promise<string | undefined> {
  for (const directory of directories) {
    const app = join(directory, "Orca.app");
    if ((await plistValue(join(app, "Contents", "Info.plist"), "CFBundleIdentifier")) === ORCA_ID)
      return app;
  }
  return undefined;
}

async function isCurrent(bundle: string, script: string): Promise<boolean> {
  const contents = join(bundle, "Contents");
  try {
    const resource = join(contents, "Resources", RESOURCE);
    if (!(await lstat(resource)).isFile() || (await readFile(resource, "utf8")) !== script)
      return false;
  } catch (error) {
    if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR")) return false;
    throw error;
  }
  // A matching script is not enough: Finder also needs the metadata, applet, and signature.
  const info = join(contents, "Info.plist");
  if ((await plistValue(info, "CFBundleIdentifier")) !== LAUNCHER_ID) return false;
  const executable = await plistValue(info, "CFBundleExecutable");
  if (!executable || !(await isExecutableFile(join(contents, "MacOS", executable)))) return false;
  return run("/usr/bin/codesign", ["--verify", "--strict", bundle]).then(
    () => true,
    () => false,
  );
}

async function installOrcaIcon(orcaApp: string, contents: string): Promise<void> {
  const icon = join(orcaApp, "Contents", "Resources", "icon.icns");
  try {
    await copyFile(icon, join(contents, "Resources", LAUNCHER_ICON));
  } catch (error) {
    // Keep the applet icon if this Orca build has no icon at the usual path.
    if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR")) return;
    throw error;
  }

  const info = join(contents, "Info.plist");
  await run("/usr/bin/plutil", ["-replace", "CFBundleIconFile", "-string", LAUNCHER_ICON, info]);
  // When present, the asset-catalog name can take precedence over the .icns file.
  if ((await plistValue(info, "CFBundleIconName")) !== undefined)
    await run("/usr/bin/plutil", ["-remove", "CFBundleIconName", info]);
}

async function installApplet(
  applications: string,
  bundle: string,
  script: string,
  orcaApp: string,
): Promise<void> {
  const staging = await mkdtemp(join(applications, ".axon-orca-"));
  try {
    const app = join(staging, APP_NAME);
    const contents = join(app, "Contents");
    const info = join(contents, "Info.plist");
    // Compile a native applet that Finder can launch, then seal our changes to the bundle.
    await run("/usr/bin/osacompile", ["-o", app, "-e", APPLET]);
    await run("/usr/bin/plutil", ["-replace", "CFBundleIdentifier", "-string", LAUNCHER_ID, info]);
    await run("/usr/bin/plutil", ["-replace", "LSUIElement", "-bool", "YES", info]);
    await writeFile(join(contents, "Resources", RESOURCE), script, { flag: "wx" });
    await installOrcaIcon(orcaApp, contents);
    await run("/usr/bin/codesign", ["--force", "--sign", "-", app]);
    await rename(contents, join(bundle, "Contents"));
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

function orcaLaunchScript(piAgentDir: string): string {
  // Orca reads mcp.json at the agent root and discovers transcripts in sessions/ below it.
  // Launch Services needs explicit --env arguments; setting them on open itself is not enough.
  // Do not force a new instance: users must quit Orca first for the environment to take effect.
  const launch = [
    `exec /usr/bin/open -b ${ORCA_ID}`,
    `--env ${shellQuote(`PI_CODING_AGENT_DIR=${piAgentDir}`)}`,
    "--env ORCA_TELEMETRY_DISABLED=1",
    "--env ORCA_DIAGNOSTICS_DISABLED=1",
  ].join(" ");
  return [
    "#!/bin/sh",
    "# Managed by Axon. Starts Orca with Axon Pi config, history, and privacy flags.",
    launch,
    "",
  ].join("\n");
}

/** Create a clickable launcher, not a second copy of Orca. Never replace an existing bundle. */
export async function ensureOrcaLauncher(
  userHome: string,
  piAgentDir: string,
  orcaApp: string,
): Promise<string> {
  const applications = join(userHome, "Applications");
  const bundle = join(applications, APP_NAME);
  const script = orcaLaunchScript(piAgentDir);

  await mkdir(applications, { recursive: true });
  try {
    // Claim the name before writing; even an empty user-created bundle is a conflict.
    await mkdir(bundle);
  } catch (error) {
    if (!isFsError(error, "EEXIST")) throw error;
    if (await isCurrent(bundle, script)) return bundle;
    throw setupError(
      `an existing or incomplete Orca launcher was left unchanged: ${bundle}`,
      "Move the existing launcher aside and rerun setup to create a new one.",
    );
  }

  try {
    await installApplet(applications, bundle, script, orcaApp);
  } catch (error) {
    await rmdir(bundle).catch(() => {});
    throw error;
  }
  return bundle;
}
