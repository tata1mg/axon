import { lstat, readFile, stat } from "node:fs/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Tells a long-running TUI session that Axon was updated underneath it.
 *
 * The launcher (src/harnesses/pi/update-notice-environment.ts) passes the managed binary's path
 * and identity at launch, plus the updater's status file (src/updater/status.ts). An updated
 * binary is a new file, so a changed identity means "installed, restart to use it"; the status
 * file supplies its version. A release the updater found but could not install is "available".
 * The running process keeps its old binary either way; only a restart switches.
 */

const STATUS_KEY = "axon-update";
const CHECK_INTERVAL_MS = 60_000;
const MAX_STATUS_BYTES = 4096;

const VARIABLES = {
  running: "PI_AXON_CLI_VERSION",
  status: "PI_AXON_UPDATE_STATUS_FILE",
  binary: "PI_AXON_MANAGED_BINARY",
  binaryId: "PI_AXON_MANAGED_BINARY_ID",
} as const;

export type UpdateNotice =
  /** `version` is undefined when the binary was replaced by something other than the updater. */
  | { readonly kind: "installed"; readonly version: string | undefined }
  | { readonly kind: "available"; readonly version: string };

const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function isVersion(value: unknown): value is string {
  return typeof value === "string" && value.length <= 160 && VERSION_PATTERN.test(value);
}

/** SemVer precedence; Pi extensions cannot depend on Bun.semver. */
export function compareVersions(left: string, right: string): number {
  const a = VERSION_PATTERN.exec(left);
  const b = VERSION_PATTERN.exec(right);
  if (!a || !b) throw new Error("Invalid Axon version");
  const numeric = (x: string, y: string) => x.length - y.length || (x < y ? -1 : x > y ? 1 : 0);
  for (let index = 1; index <= 3; index++) {
    const result = numeric(a[index] ?? "0", b[index] ?? "0");
    if (result) return result;
  }
  if (a[4] === undefined || b[4] === undefined) {
    return a[4] === b[4] ? 0 : a[4] === undefined ? 1 : -1;
  }
  const ap = a[4].split(".");
  const bp = b[4].split(".");
  for (let index = 0; index < Math.max(ap.length, bp.length); index++) {
    const x = ap[index];
    const y = bp[index];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return numeric(x, y);
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

interface UpdateStatus {
  readonly installedVersion: string;
  readonly latestVersion: string;
  readonly binary: string;
}

async function identity(path: string): Promise<string | undefined> {
  try {
    const status = await stat(path);
    return `${status.dev}:${status.ino}`;
  } catch {
    // Uninstalled or mid-replacement; check again later.
    return undefined;
  }
}

async function readStatus(path: string): Promise<UpdateStatus | undefined> {
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.size > MAX_STATUS_BYTES) return undefined;
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (
      typeof value !== "object" ||
      value === null ||
      !("schemaVersion" in value) ||
      value.schemaVersion !== 1 ||
      !("installedVersion" in value) ||
      !isVersion(value.installedVersion) ||
      !("latestVersion" in value) ||
      !isVersion(value.latestVersion) ||
      !("binary" in value) ||
      typeof value.binary !== "string"
    ) {
      return undefined;
    }
    return {
      installedVersion: value.installedVersion,
      latestVersion: value.latestVersion,
      binary: value.binary,
    };
  } catch {
    return undefined;
  }
}

/** What this session should announce, if anything. Never throws. */
export async function readUpdateNotice(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<UpdateNotice | undefined> {
  const running = environment[VARIABLES.running];
  const statusFile = environment[VARIABLES.status];
  const binary = environment[VARIABLES.binary];
  const launched = environment[VARIABLES.binaryId];
  if (!isVersion(running) || !statusFile || !binary || !launched) return undefined;

  const current = await identity(binary);
  if (current === undefined) return undefined;
  const status = await readStatus(statusFile);
  // The status describes a binary only while it is still that file.
  const described = status?.binary === current ? status : undefined;

  if (current !== launched) {
    if (described === undefined) return { kind: "installed", version: undefined };
    // A rollback or reinstall of this same version needs no restart.
    return compareVersions(described.installedVersion, running) > 0
      ? { kind: "installed", version: described.installedVersion }
      : undefined;
  }
  if (described !== undefined && compareVersions(described.latestVersion, running) > 0) {
    return { kind: "available", version: described.latestVersion };
  }
  return undefined;
}

function noticeKey(notice: UpdateNotice): string {
  return `${notice.kind}:${notice.version ?? "unknown"}`;
}

function statusText(notice: UpdateNotice, ctx: ExtensionContext): string {
  const { theme } = ctx.ui;
  if (notice.kind === "available") {
    return theme.fg("dim", `Axon ${notice.version} available · run axon update`);
  }
  const what = notice.version === undefined ? "New Axon build" : `Axon ${notice.version}`;
  return theme.fg("accent", `↑ ${what} installed · restart to use`);
}

function notification(notice: UpdateNotice): string {
  if (notice.kind === "available") {
    return `Axon ${notice.version} is available but was not installed automatically. Run axon update in a terminal, then restart Axon.`;
  }
  const what =
    notice.version === undefined ? "A different Axon build is" : `Axon ${notice.version} is`;
  return `${what} installed. To use it, quit and resume this session with the command Axon prints.`;
}

export interface UpdateNoticeOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly intervalMs?: number;
}

export default function axonUpdateNotice(
  pi: ExtensionAPI,
  options: UpdateNoticeOptions = {},
): void {
  const environment = options.environment ?? process.env;
  // Per process: /new and /resume keep the footer but do not repeat the toast.
  let announced: string | undefined;
  let shown: string | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let checking = false;

  const refresh = async (ctx: ExtensionContext): Promise<void> => {
    if (checking) return;
    checking = true;
    try {
      const notice = await readUpdateNotice(environment);
      const key = notice && noticeKey(notice);
      if (key !== shown) {
        ctx.ui.setStatus(STATUS_KEY, notice && statusText(notice, ctx));
        shown = key;
      }
      // Announce once, between turns, never over a streaming response.
      if (notice && key !== announced && ctx.isIdle()) {
        announced = key;
        ctx.ui.notify(notification(notice), notice.kind === "available" ? "warning" : "info");
      }
    } catch {
      // The notice is optional and must never disturb the session.
    } finally {
      checking = false;
    }
  };

  const stop = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };

  pi.on("session_start", async (_event, ctx) => {
    stop();
    if (ctx.mode !== "tui" || !environment[VARIABLES.binaryId]) return;
    shown = undefined;
    await refresh(ctx);
    timer = setInterval(() => void refresh(ctx), options.intervalMs ?? CHECK_INTERVAL_MS);
    timer.unref?.();
  });

  // A notice that arrived mid-turn is announced as soon as the run settles.
  pi.on("agent_settled", async (_event, ctx) => {
    if (timer !== undefined) await refresh(ctx);
  });

  pi.on("session_shutdown", () => stop());
}
