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

import { shellQuote } from "../launcher/pi-wrapper.ts";
import { setupError } from "./json-config.ts";

const APP_NAME = "Orca (Axon).app";
const RESOURCE = "launch-orca.sh";
const LAUNCHER_ICON = "Orca.icns";
const APPLET = `set launcherPath to POSIX path of (path to resource "${RESOURCE}")
do shell script ("/bin/sh " & quoted form of launcherPath)`;
const run = promisify(execFile);

function isFsError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function isCurrent(bundle: string, script: string): Promise<boolean> {
  try {
    if (!(await lstat(bundle)).isDirectory()) return false;
    const resource = join(bundle, "Contents", "Resources", RESOURCE);
    return (await lstat(resource)).isFile() && (await readFile(resource, "utf8")) === script;
  } catch (error) {
    if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR")) return false;
    throw error;
  }
}

async function installOrcaIcon(applications: string, contents: string): Promise<void> {
  for (const dir of [applications, "/Applications"]) {
    const icon = join(dir, "Orca.app", "Contents", "Resources", "icon.icns");
    try {
      await copyFile(icon, join(contents, "Resources", LAUNCHER_ICON));
    } catch (error) {
      if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR")) continue;
      throw error;
    }

    const info = join(contents, "Info.plist");
    await run("/usr/bin/plutil", ["-replace", "CFBundleIconFile", "-string", LAUNCHER_ICON, info]);
    // When present, the asset-catalog name can take precedence over the .icns file.
    const hasIconName = await run("/usr/bin/plutil", [
      "-extract",
      "CFBundleIconName",
      "raw",
      info,
    ]).then(
      () => true,
      () => false,
    );
    if (hasIconName) await run("/usr/bin/plutil", ["-remove", "CFBundleIconName", info]);
    return;
  }
  // Orca may have been detected via the CLI only; keep the applet icon in that case.
}

async function installApplet(applications: string, bundle: string, script: string): Promise<void> {
  const staging = await mkdtemp(join(applications, ".axon-orca-"));
  try {
    const app = join(staging, APP_NAME);
    const contents = join(app, "Contents");
    const info = join(contents, "Info.plist");
    // Compile a native applet that Finder can launch, then seal our changes to the bundle.
    await run("/usr/bin/osacompile", ["-o", app, "-e", APPLET]);
    await run("/usr/bin/plutil", [
      "-replace",
      "CFBundleIdentifier",
      "-string",
      "com.tata1mg.axon.orca-launcher",
      info,
    ]);
    await run("/usr/bin/plutil", ["-replace", "LSUIElement", "-bool", "YES", info]);
    await writeFile(join(contents, "Resources", RESOURCE), script, { flag: "wx" });
    await installOrcaIcon(applications, contents);
    await run("/usr/bin/codesign", ["--force", "--sign", "-", app]);
    await rename(contents, join(bundle, "Contents"));
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

function orcaLaunchScript(piSessions: string): string {
  // Launch Services needs explicit --env arguments; setting them on open itself is not enough.
  // Do not force a new instance: users must quit Orca first for the environment to take effect.
  const launch = [
    "exec /usr/bin/open -b com.stablyai.orca",
    `--env ${shellQuote(`PI_CODING_AGENT_DIR=${piSessions}`)}`,
    "--env ORCA_TELEMETRY_DISABLED=1",
    "--env ORCA_DIAGNOSTICS_DISABLED=1",
  ].join(" ");
  return [
    "#!/bin/sh",
    "# Managed by Axon. Starts Orca with Axon history and privacy flags.",
    launch,
    "",
  ].join("\n");
}

/** Create a clickable launcher, not a second copy of Orca. Never replace an existing bundle. */
export async function ensureOrcaLauncher(userHome: string, piSessions: string): Promise<string> {
  const applications = join(userHome, "Applications");
  const bundle = join(applications, APP_NAME);
  const script = orcaLaunchScript(piSessions);

  await mkdir(applications, { recursive: true });
  try {
    // Claim the name before writing; even an empty user-created bundle is a conflict.
    await mkdir(bundle);
  } catch (error) {
    if (!isFsError(error, "EEXIST")) throw error;
    if (await isCurrent(bundle, script)) return bundle;
    throw setupError(
      `an existing Orca launcher was left unchanged: ${bundle}`,
      "Move the existing launcher aside and rerun setup to create a new one.",
    );
  }

  try {
    await installApplet(applications, bundle, script);
  } catch (error) {
    await rmdir(bundle).catch(() => {});
    throw error;
  }
  return bundle;
}
