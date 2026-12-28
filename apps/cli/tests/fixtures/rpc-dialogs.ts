/** Runs the real RPC transport on this process's stdio, with a scripted Pi child. */
import { createFilesystemAccessRelay } from "../../src/axon-safehouse/access-relay.ts";
import { createFilesystemAccessRequest } from "../../src/axon-safehouse/access-requests.ts";
import type { AxonSafehousePolicy } from "../../src/axon-safehouse/contracts.ts";
import {
  editFilesystemPreferences,
  readFilesystemPreferences,
  saveFilesystemPreferences,
} from "../../src/axon-safehouse/filesystem.ts";
import { createAxonSafehouseRpcTransport } from "../../src/axon-safehouse/rpc-configuration.ts";
import type { AxonSafehouseSession } from "../../src/launcher/contracts.ts";
import { resolveAxonPaths } from "../../src/product/paths.ts";

const [home = "", project = "", shared = ""] = process.argv.slice(2);
const paths = resolveAxonPaths({ HOME: home });
const policy: AxonSafehousePolicy = {
  schemaVersion: 1,
  required: true,
  engine: "safehouse",
  policyId: "test",
  allowAdditionalReadPaths: true,
  allowAdditionalWritePaths: true,
  protectedPaths: [],
  readPaths: [],
  writePaths: [],
};
const authorize = async () => policy;
const original = await readFilesystemPreferences(paths, project);
await saveFilesystemPreferences(
  paths,
  project,
  await editFilesystemPreferences(paths, project, original, "allow-read", shared, policy),
  original,
  policy,
);

const transport = createAxonSafehouseRpcTransport({
  paths,
  cwd: project,
  axonSafehouse: { configurationPolicy: authorize } as unknown as AxonSafehouseSession,
  prepareRestart: () => () => {},
});
const relay = createFilesystemAccessRelay(paths, project, authorize);
const output = new TransformStream<Uint8Array, Uint8Array>();
const writer = output.writable.getWriter();
const pi = (record: unknown) =>
  writer.write(new TextEncoder().encode(`${JSON.stringify(record)}\n`));

/** Emits `during` once the access dialog is on screen; the client cannot send commands then. */
async function review(during: readonly unknown[]): Promise<void> {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string) => {
    const written = write(chunk);
    if (chunk.includes("Allow it?")) {
      process.stdout.write = write;
      for (const record of during) void pi(record);
    }
    return written;
  }) as typeof process.stdout.write;
  const accessRequest = await createFilesystemAccessRequest({
    paths,
    project,
    cwd: project,
    tool: "shell",
    input: { command: `touch ${shared}/file` },
    diagnostic: `touch: ${shared}/file: Operation not permitted`,
    authorize,
  });
  const response = await relay.handle(
    new Request("http://localhost/", { method: "POST", body: JSON.stringify({ accessRequest }) }),
  );
  await pi({ type: "review", status: response.status, ...((await response.json()) as object) });
}

// The test drives the child too: `pi` records are emitted as if Pi had written them.
transport.attach(
  {
    write(line: string) {
      const command = JSON.parse(line) as Record<string, unknown>;
      if (command["type"] !== "test") {
        void pi({ type: "pi_received", command });
        return line.length;
      }
      // An unanswered command would itself keep /safehouse closed.
      void pi({ type: "response", id: command["id"], command: "test", success: true });
      if (command["pi"]) void pi(command["pi"]);
      if (command["review"]) void review((command["during"] as unknown[] | undefined) ?? []);
      return line.length;
    },
    flush: () => 0,
    end: () => 0,
  } as unknown as Bun.FileSink,
  output.readable,
);
await pi({ type: "ready" });
