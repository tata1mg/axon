// What a catalog MCP server's datasheet shows: its pins and spec rows. Pure, so tests can import it.
import { EXPOSURES, isExposure } from "../mcp/model.ts";
import type { McpItem } from "./model.ts";

/**
 * - `input`: a value the user provides at install time.
 * - `preset`: a value the organization's template already sets.
 * - `found` / `missing`: a prerequisite the hub looked for on this machine.
 * - `info`: everything else (transport, tool exposure, unchecked prerequisites).
 */
export type PinKind = "input" | "preset" | "found" | "missing" | "info";

export interface Pin {
  readonly label: string;
  readonly kind: PinKind;
  /** Full description for the tooltip and screen readers. */
  readonly detail: string;
}

export interface Pinout {
  /** What goes into the server: env keys, headers, and other inputs. */
  readonly left: readonly Pin[];
  /** What it connects to: transport, tool exposure, and prerequisites. */
  readonly right: readonly Pin[];
  /** Inputs the user fills in. */
  readonly provided: number;
}

const REFERENCE = /\$\{input:([a-z][a-z0-9_]{0,39})\}/g;

function references(value: string): string[] {
  return [...value.matchAll(REFERENCE)].map((match) => match[1] ?? "");
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function exposureLabel(exposure: string): string {
  return isExposure(exposure) ? EXPOSURES[exposure].label : exposure;
}

export function pinout(item: McpItem): Pinout {
  const server = item.spec.server;
  const inputs = new Map(item.spec.inputs.map((input) => [input.id, input]));
  const used = new Set<string>();
  const left: Pin[] = [];

  const keyed = (kind: "env" | "header", values: Readonly<Record<string, string>> | undefined) => {
    for (const [key, value] of Object.entries(values ?? {})) {
      const ids = references(value);
      for (const id of ids) used.add(id);
      const input = ids.map((id) => inputs.get(id)).find((found) => found !== undefined);
      left.push(
        ids.length > 0
          ? {
              label: key,
              kind: "input",
              detail: `${kind === "env" ? "Environment variable" : "Header"} ${key}: you provide ${input?.label ?? "a value"}${input?.type === "secret" ? " (secret)" : ""}`,
            }
          : {
              label: key,
              kind: "preset",
              detail: `${kind === "env" ? "Environment variable" : "Header"} ${key}: preset by your organization`,
            },
      );
    }
  };
  keyed("env", server?.env);
  keyed("header", server?.headers);
  for (const input of item.spec.inputs) {
    if (used.has(input.id)) continue;
    left.push({
      label: input.id.toUpperCase(),
      kind: "input",
      detail: `${input.label}: you provide it${input.type === "secret" ? " (secret)" : ""}${input.required ? "" : ", optional"}`,
    });
  }

  const right: Pin[] = [];
  if (server?.command !== undefined)
    right.push({ label: `STDIO`, kind: "info", detail: `Runs locally: ${server.command}` });
  else if (server?.url !== undefined)
    right.push({ label: `HTTP`, kind: "info", detail: `Connects to ${hostOf(server.url)}` });
  if (server)
    right.push({
      label: exposureLabel(server.exposure).toUpperCase(),
      kind: "info",
      detail: `Tools: ${exposureLabel(server.exposure)}`,
    });
  const status = new Map(item.prerequisiteStatus.map((entry) => [entry.id, entry]));
  for (const prerequisite of item.spec.prerequisites) {
    const found = status.get(prerequisite.id);
    const checked = prerequisite.detect !== undefined;
    right.push({
      label: prerequisite.label.toUpperCase(),
      kind: !checked ? "info" : found?.found ? "found" : "missing",
      detail: !checked
        ? `Needs ${prerequisite.label}`
        : found?.found
          ? `${prerequisite.label} found${found.path ? ` at ${found.path}` : ""}`
          : `${prerequisite.label} not found on this machine`,
    });
  }
  return { left, right, provided: item.spec.inputs.length };
}

/** Pin labels are set small; long keys keep their start and end. */
export function shortLabel(label: string, max = 16): string {
  if (label.length <= max) return label;
  const head = Math.ceil((max - 1) / 2);
  const tail = max - 1 - head;
  return `${label.slice(0, head)}…${label.slice(label.length - tail)}`;
}

/** What the Pins column says. */
export function pinsSummary(item: McpItem): string {
  const count = item.spec.inputs.length;
  if (count === 0) return "None";
  const secrets = item.spec.inputs.filter((input) => input.type === "secret").length;
  if (secrets === count) return `${count} ${count === 1 ? "secret" : "secrets"}`;
  return `${count} ${count === 1 ? "input" : "inputs"}`;
}

/** What the Package column says: transport, then what it runs or where it connects. */
export function packageOf(item: McpItem): { readonly label: string; readonly target?: string } {
  const server = item.spec.server;
  if (server?.command !== undefined) return { label: "Local", target: server.command };
  if (server?.url !== undefined) return { label: "Remote", target: hostOf(server.url) };
  return { label: "Steps only" };
}
