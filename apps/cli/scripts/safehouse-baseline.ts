import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SAFEHOUSE_HOME_TOKEN } from "../src/axon-safehouse/runtime.ts";

// Build-time only, so a loaded machine or CI runner may take its time.
const GENERATION_TIMEOUT_MS = 60_000;

/** Run the vendored script for its policy only; it never executes agent code. */
async function generateSafehousePolicy(
  script: string,
  home: string,
  temporary: string,
): Promise<string> {
  const subprocess = Bun.spawn(
    ["/bin/bash", script, "--stdout", "--workdir=", "--trust-workdir-config=false"],
    {
      cwd: temporary,
      env: {
        HOME: home,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        TMPDIR: temporary,
        LANG: "en_US.UTF-8",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: GENERATION_TIMEOUT_MS,
    },
  );
  const [policy, diagnostics, exitCode] = await Promise.all([
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ]);
  if (exitCode !== 0 || !policy.includes("(version 1)")) {
    throw new Error(
      `Safehouse policy generation failed (exit ${exitCode}, signal ${subprocess.signalCode ?? "none"}): ${diagnostics.slice(0, 2048)}`,
    );
  }
  return policy;
}

/**
 * Upstream adds file-read rules for the targets of symlinks on the generating machine, such as
 * its timezone file. The filter drops those rules; drop the comments that introduce them too, or
 * the baseline would differ between machines.
 */
const RESOLVED_PATH_COMMENTS = /^;; #safehouse-test-id:resolved-built-in-path#.*\n(?:;;.*\n)*\n*/gm;

/** The filtered policy the vendored script produces for one existing home directory. */
export async function generateSafehouseBaseline(script: string, home: string): Promise<string> {
  const temporary = await mkdtemp(join(tmpdir(), "axon-safehouse-policy-"));
  try {
    const policy = await generateSafehousePolicy(script, home, temporary);
    return restrictSafehouseBaseline(policy).replace(RESOLVED_PATH_COMMENTS, "");
  } finally {
    await rm(temporary, { force: true, recursive: true });
  }
}

/** Generate the machine-independent template that the CLI embeds and fills at launch. */
export async function buildSafehouseBaselineTemplate(script: string): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "axon-safehouse-home-")));
  try {
    const home = join(root, "home");
    await mkdir(home);
    const template = (await generateSafehouseBaseline(script, home)).replaceAll(
      home,
      SAFEHOUSE_HOME_TOKEN,
    );
    if (!template.includes(`(define HOME_DIR "${SAFEHOUSE_HOME_TOKEN}")`))
      throw new Error("Safehouse policy no longer defines HOME_DIR as expected");
    // An ancestor of the generating home would bake this machine's paths into every build.
    if (template.includes(root)) throw new Error("Safehouse baseline contains a build path");
    return template;
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

/**
 * Axon owns filesystem and networking rules. Remove upstream grants and denials
 * before adding Axon's filesystem protections and unrestricted networking.
 * In particular, inherited socket denials must not silently block SSH agents.
 */
export function restrictSafehouseBaseline(policy: string): string {
  let output = "";
  let cursor = 0;
  while (cursor < policy.length) {
    const character = policy[cursor];
    if (character === ";") {
      const end = policy.indexOf("\n", cursor);
      const next = end === -1 ? policy.length : end + 1;
      output += policy.slice(cursor, next);
      cursor = next;
      continue;
    }
    if (character !== "(") {
      output += character;
      cursor++;
      continue;
    }
    const start = cursor;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let inComment = false;
    do {
      const current = policy[cursor++];
      if (inComment) {
        if (current === "\n") inComment = false;
      } else if (inString) {
        if (escaped) escaped = false;
        else if (current === "\\") escaped = true;
        else if (current === '"') inString = false;
      } else if (current === ";") inComment = true;
      else if (current === '"') inString = true;
      else if (current === "(") depth++;
      else if (current === ")") depth--;
    } while (cursor < policy.length && depth > 0);
    if (depth !== 0 || inString) throw new Error("Malformed Safehouse policy");
    const form = policy.slice(start, cursor);
    const header = /^\(\s*(allow|deny)\s+((?:[a-zA-Z0-9_*+-]+\s*)+)/.exec(form);
    if (!header) {
      // No executable policy macros may hide grants from this top-level filter.
      if (/\(\s*(?:allow|deny)\s/.test(form)) throw new Error("Unsupported nested Safehouse rule");
      output += form;
      continue;
    }
    const action = header[1];
    const operations = header[2]?.trim().split(/\s+/) ?? [];
    if (action === "allow" && (operations.includes("default") || operations.includes("*"))) {
      throw new Error("Unsafe Safehouse default grant");
    }
    const retained = operations.filter(
      (operation) =>
        !operation.startsWith("file-read") &&
        !operation.startsWith("file-write") &&
        !operation.startsWith("network") &&
        operation !== "system-socket" &&
        operation !== "lsopen",
    );
    if (retained.length > 0) {
      output += `(${action} ${retained.join(" ")} ${form.slice(header[0].length)}`;
    }
  }
  return output;
}
