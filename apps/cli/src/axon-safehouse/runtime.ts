import { axonSafehouseFailure } from "./policy.ts";
// Generated from vendor/safehouse.sh by `bun run safehouse:update`; never edit it by hand.
// Embedded as text, so a launch neither runs the upstream script nor reads a mutable copy.
import baselineTemplate from "./vendor/baseline.sb" with { type: "text" };

export const SAFEHOUSE_VERSION = "0.14.0";
// GitHub release asset digest of vendor/safehouse.sh; `bun run safehouse:check` enforces it.
export const SAFEHOUSE_SHA256 = "523df1f541b880c09a5464d01462f120516a593165528ded839f7dcfeee913c9";
export const SAFEHOUSE_MAX_BYTES = 1024 * 1024;
/** Stands for the user's home directory, the only machine-specific value in the baseline. */
export const SAFEHOUSE_HOME_TOKEN = "__AXON_SAFEHOUSE_HOME_DIR__";

/** Fill the prebuilt baseline for one canonical home, escaping it as a Seatbelt string. */
export function createSafehouseBaseline(home: string): string {
  // As upstream: a control character could end the string or comment that contains the path.
  if (!home.startsWith("/") || /\p{Cc}/u.test(home))
    throw axonSafehouseFailure("Safehouse needs an absolute home path without control characters");
  const escaped = home.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  // A replacer function keeps `$` sequences in the path literal.
  return baselineTemplate.replaceAll(SAFEHOUSE_HOME_TOKEN, () => escaped);
}
