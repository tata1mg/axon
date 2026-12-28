import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type RpcRecord = Record<string, unknown>;

let root: string;
let client: Awaited<ReturnType<typeof start>>;

/** The test is the RPC client (such as Paseo) and also scripts what Pi emits. */
async function start() {
  const directories = ["home", "project", "shared"].map((name) => join(root, name));
  for (const directory of directories) await mkdir(directory);
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "fixtures", "rpc-dialogs.ts"), ...directories],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  const records: RpcRecord[] = [];
  void (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) if (line) records.push(JSON.parse(line) as RpcRecord);
    }
  })();
  const send = (record: RpcRecord) => {
    child.stdin.write(`${JSON.stringify(record)}\n`);
    child.stdin.flush();
  };
  const find = async (matches: (record: RpcRecord) => boolean): Promise<RpcRecord> => {
    const deadline = Date.now() + 10_000;
    while (true) {
      const found = records.find(matches);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`Not received; got ${JSON.stringify(records)}`);
      await Bun.sleep(10);
    }
  };
  let commands = 0;
  const pi = async (record: RpcRecord) => {
    send({ type: "test", pi: record });
    await find(
      (received) => received["type"] === record["type"] && received["id"] === record["id"],
    );
  };
  return {
    records,
    send,
    find,
    pi,
    dialog: (id: string, timeout?: number) =>
      pi({ type: "extension_ui_request", id, method: "confirm", ...(timeout ? { timeout } : {}) }),
    async safehouseOpens(): Promise<boolean> {
      const id = `safehouse-${commands++}`;
      send({ type: "prompt", id, message: "/safehouse" });
      return (await find((record) => record["id"] === id))["success"] === true;
    },
    accessDialog: () => find((record) => String(record["title"]).includes("Allow it?")),
    shown: (id: string) =>
      records.some((record) => record["type"] === "extension_ui_request" && record["id"] === id),
    /** Shows an access review, during which Pi emits `during`. */
    async review(during: readonly RpcRecord[]) {
      send({ type: "test", review: true, during });
      return find((record) => String(record["title"]).includes("Allow it?"));
    },
    async stop() {
      child.kill();
      await child.exited;
    },
  };
}

describe.skipIf(process.platform !== "darwin")("RPC dialogs", () => {
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "axon-rpc-dialogs-")));
    client = await start();
    await client.find((record) => record["type"] === "ready");
  });
  afterEach(async () => {
    await client.stop();
    await rm(root, { recursive: true, force: true });
  });

  test("an expired dialog no longer blocks /safehouse", async () => {
    await client.dialog("expiring", 1_000);
    expect(await client.safehouseOpens()).toBe(false);
    await Bun.sleep(1_100);
    expect(await client.safehouseOpens()).toBe(true);
  });

  test("a dialog cancelled with its turn no longer blocks /safehouse", async () => {
    await client.dialog("cancelled");
    expect(await client.safehouseOpens()).toBe(false);
    await client.pi({ type: "agent_settled", aborted: true });
    expect(await client.safehouseOpens()).toBe(true);
  });

  test("an access review waits for the open dialog, then can be approved", async () => {
    await client.dialog("terminal", 60_000);
    client.send({ type: "test", review: true });
    await Bun.sleep(300);
    expect(client.records.some((record) => record["type"] === "review")).toBe(false);
    expect(client.records.some((record) => String(record["title"]).includes("Allow it?"))).toBe(
      false,
    );
    client.send({ type: "extension_ui_response", id: "terminal", confirmed: true });
    const dialog = await client.accessDialog();
    const options = dialog["options"] as string[];
    client.send({
      type: "extension_ui_response",
      id: dialog["id"],
      value: options.find((option) => option.startsWith("Allow read and write")),
    });
    expect(await client.find((record) => record["type"] === "review")).toMatchObject({
      status: 200,
      saved: true,
    });
  });

  test("a dialog without a deadline does not hold up an access review", async () => {
    await client.dialog("login");
    client.send({ type: "test", review: true });
    await client.accessDialog();
  });

  test("dialogs raised during an access review are shown after it, not declined", async () => {
    const access = await client.review([
      { type: "extension_ui_request", id: "question", method: "select", options: ["a", "b"] },
      { type: "extension_ui_request", id: "terminal", method: "confirm", timeout: 60_000 },
    ]);
    await Bun.sleep(300);
    expect(client.shown("question")).toBe(false);
    expect(client.shown("terminal")).toBe(false);

    client.send({ type: "extension_ui_response", id: access["id"], cancelled: true });
    const question = await client.find((record) => record["id"] === "question");
    expect(question).toMatchObject({ method: "select", options: ["a", "b"] });
    expect(question).not.toHaveProperty("timeout");
    // Pi's deadline kept running meanwhile.
    const { timeout } = await client.find((record) => record["id"] === "terminal");
    expect(timeout).toBeLessThanOrEqual(59_750);
    expect(timeout).toBeGreaterThan(40_000);

    // The first answer Pi receives is the user's, never an automatic refusal.
    client.send({ type: "extension_ui_response", id: "question", value: "b" });
    expect(await client.find((record) => record["type"] === "pi_received")).toMatchObject({
      command: { id: "question", value: "b" },
    });
  });

  test("a dialog that expires during an access review is not shown", async () => {
    const access = await client.review([
      { type: "extension_ui_request", id: "expired", method: "confirm", timeout: 200 },
      { type: "extension_ui_request", id: "question", method: "input" },
    ]);
    await Bun.sleep(400);
    client.send({ type: "extension_ui_response", id: access["id"], cancelled: true });
    await client.find((record) => record["id"] === "question");
    expect(client.shown("expired")).toBe(false);
  });

  test("a turn cancelled during an access review drops its dialogs", async () => {
    const access = await client.review([
      { type: "extension_ui_request", id: "question", method: "input" },
      { type: "agent_settled", aborted: true },
    ]);
    await client.find((record) => record["type"] === "agent_settled");
    client.send({ type: "extension_ui_response", id: access["id"], cancelled: true });
    await client.find((record) => record["type"] === "review");
    expect(client.shown("question")).toBe(false);
    expect(await client.safehouseOpens()).toBe(true);
  });
});
