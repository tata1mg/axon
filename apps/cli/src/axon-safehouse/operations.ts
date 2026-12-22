import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

import { managedPiDirectory, resolveConfiguredPiVersion } from "../harnesses/pi/installation.ts";
import type { AxonSafehouseSession, LaunchSpec } from "../launcher/contracts.ts";
import type { AxonPaths } from "../product/paths.ts";
import { createFilesystemAccessRequest, isFilesystemAccessDenied } from "./access-requests.ts";
import { axonSafehouseFailure } from "./policy.ts";

const operationSchema = z.strictObject({
  tool: z.enum(["read", "write", "edit", "grep", "find", "ls", "shell", "denial"]),
  input: z.record(z.string(), z.unknown()),
  cwd: z.string().min(1).max(4096),
});
const denialSchema = z.strictObject({
  tool: z.string().min(1).max(128),
  diagnostic: z
    .string()
    .min(1)
    .max(64 * 1024),
  path: z.string().min(1).max(4096).optional(),
});
const shellSchema = z.strictObject({
  command: z.string().max(1024 * 1024),
  shellPath: z.string().min(1).max(4096).optional(),
  timeout: z.number().positive().max(2_147_483.647).optional(),
});

const REVIEW_UNAVAILABLE =
  "[Safehouse access review: unavailable. No access was granted. The path may be protected, " +
  "blocked by the OS, or unresolved. Continue with permitted work; do not route around the denial. " +
  "Use /safehouse to review project permissions.]";

// This fixed program runs only inside sandbox-exec. No request can select a module or host argv.
// Use Pi's pinned native implementations so edits, images and structured results retain their semantics.
const FILE_TOOL_RUNNER = `
import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
const request = JSON.parse(readFileSync(0, "utf8"));
const tools = await import(process.argv[1]);
const factories = {
  read: tools.createReadToolDefinition,
  write: tools.createWriteToolDefinition,
  edit: tools.createEditToolDefinition,
  grep: tools.createGrepToolDefinition,
  find: tools.createFindToolDefinition,
  ls: tools.createLsToolDefinition,
};
try {
  const tool = factories[request.tool](request.cwd);
  const result = await tool.execute("axon-operation", request.input, undefined, undefined, {
    cwd: request.cwd,
  });
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  let message = error instanceof Error ? error.message : "Axon Safehouse operation failed";
  // Pi's directory checks can flatten access errors into "Path not found". Check the
  // same path inside the same sandbox, keeping the native message for a missing path.
  const missing = "Path not found: ";
  if (["ls", "grep", "find"].includes(request.tool) && message.startsWith(missing)) {
    try {
      await stat(message.slice(missing.length));
    } catch (cause) {
      if (cause?.code === "EACCES" || cause?.code === "EPERM") message = cause.message;
    }
  }
  process.stderr.write(message);
  process.exitCode = 1;
}
`;

/** The parent supplies the executable, environment and project; Pi can request only known operations. */
export function createAxonSafehouseOperations(
  axonSafehouse: AxonSafehouseSession,
  specification: LaunchSpec,
  paths: AxonPaths,
): (request: Request) => Promise<Response> {
  const node = Bun.which("node", { PATH: specification.environment["PATH"] ?? "/usr/bin:/bin" });
  let toolsModule: Promise<string> | undefined;
  let activeOperations = 0;
  const waitingOperations: Array<() => void> = [];
  // Preserve the native file-mutation queue across workers by serializing mutations in the parent.
  let mutations = Promise.resolve();

  const withOperationSlot = async (
    signal: AbortSignal,
    operation: () => Promise<Response>,
  ): Promise<Response> => {
    signal.throwIfAborted();
    // Keep at most eight workers active, but queue bursts of parallel tool calls instead of failing.
    if (activeOperations < 8) {
      activeOperations++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const start = (): void => {
          signal.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = (): void => {
          const queueIndex = waitingOperations.indexOf(start);
          if (queueIndex !== -1) waitingOperations.splice(queueIndex, 1);
          reject(signal.reason);
        };
        waitingOperations.push(start);
        signal.addEventListener("abort", cancel, { once: true });
      });
    }
    try {
      signal.throwIfAborted();
      return await operation();
    } finally {
      // Hand the slot directly to the oldest waiter so a new request cannot jump the queue.
      const next = waitingOperations.shift();
      if (next) next();
      else activeOperations--;
    }
  };

  return async (request) => {
    try {
      const text = await request.text();
      if (Buffer.byteLength(text) > 10 * 1024 * 1024)
        return Response.json({ error: "Axon Safehouse operation is too large" }, { status: 413 });
      const operation = operationSchema.parse(JSON.parse(text));
      const reviewDenial = (tool: string, input: Record<string, unknown>, diagnostic: string) =>
        createFilesystemAccessRequest({
          paths,
          project: specification.cwd,
          cwd: operation.cwd,
          tool,
          input,
          diagnostic,
          authorize: () => axonSafehouse.configurationPolicy(),
        }).catch(() => undefined);
      if (operation.tool === "denial") {
        // Other extensions can report a failed tool, but cannot execute host code or grant access.
        const denial = denialSchema.parse(operation.input);
        request.signal.throwIfAborted();
        const accessRequest = await reviewDenial(
          denial.tool,
          { path: denial.path },
          denial.diagnostic,
        );
        return Response.json(
          { ...(accessRequest ? { accessRequest } : {}) },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      const execute = async (): Promise<Response> => {
        let executable: string;
        let argumentsVector: readonly string[];
        let stdin: string | undefined;
        let timeoutMs: number | undefined = 300_000;
        if (operation.tool === "shell") {
          const shell = shellSchema.parse(operation.input);
          executable = shell.shellPath ?? "/bin/bash";
          argumentsVector = ["-c", shell.command];
          timeoutMs = shell.timeout === undefined ? undefined : shell.timeout * 1000;
        } else {
          if (!node)
            throw axonSafehouseFailure("Node.js is required for Axon Safehouse file operations");
          // Compiled launchers cannot reliably resolve bare packages from Pi's bundle.
          // Use the same managed SDK entry as restore/custom-run, never project dependencies.
          toolsModule ??= realpath(
            join(
              managedPiDirectory(paths, resolveConfiguredPiVersion(specification.environment)),
              "node_modules/@earendil-works/pi-coding-agent/dist/index.js",
            ),
          ).then((path) => pathToFileURL(path).href);
          executable = node;
          argumentsVector = ["--input-type=module", "--eval", FILE_TOOL_RUNNER, await toolsModule];
          stdin = JSON.stringify(operation);
        }
        const result = await axonSafehouse.run(
          {
            executable,
            arguments: argumentsVector,
            // No caller-provided environment, relay capability or host credentials enter a worker.
            environment: specification.environment,
            cwd: operation.cwd,
          },
          {
            purpose: "operation",
            signal: request.signal,
            ...(stdin === undefined ? {} : { stdin }),
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
          },
        );
        const denied = isFilesystemAccessDenied(result.stderr);
        const accessRequest =
          denied && (operation.tool === "shell" || result.exitCode !== 0)
            ? await reviewDenial(operation.tool, operation.input, result.stderr)
            : undefined;
        const reviewNote = denied && !accessRequest ? `\n${REVIEW_UNAVAILABLE}` : "";
        if (operation.tool === "shell")
          return Response.json(
            {
              ...result,
              stderr: result.stderr + reviewNote,
              ...(accessRequest ? { accessRequest } : {}),
            },
            { headers: { "Cache-Control": "no-store" } },
          );
        if (result.exitCode !== 0)
          return Response.json(
            {
              error:
                (result.stderr.slice(0, 8192) || "Axon Safehouse file operation failed") +
                reviewNote,
              ...(accessRequest ? { accessRequest } : {}),
            },
            { status: accessRequest ? 403 : 400, headers: { "Cache-Control": "no-store" } },
          );
        return Response.json(JSON.parse(result.stdout), {
          headers: { "Cache-Control": "no-store" },
        });
      };
      if (operation.tool !== "edit" && operation.tool !== "write")
        return await withOperationSlot(request.signal, execute);
      // Waiting mutations do not occupy worker slots until earlier mutations have completed.
      const pending = mutations.then(() => withOperationSlot(request.signal, execute));
      mutations = pending.then(
        () => {},
        () => {},
      );
      return await pending;
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : "Axon Safehouse operation failed" },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      );
    }
  };
}
