import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { WebSocket } from "ws";
import { endServer, MAX_CONNECTIONS, openExecForward, serverScript } from "./exec-forward.ts";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** A Docker double whose `exec` logs its arguments; `exec -i` runs an exec server double that echoes each line upper-cased. */
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "forward-"));
  const docker = join(dir, "docker");
  await writeFile(
    docker,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${dir}/log"\n[ "$2" = -i ] || exit 0\nwhile IFS= read -r l; do printf '%s\\n' "$l" | tr a-z A-Z; done\n`,
  );
  await chmod(docker, 0o755);
  const forward = await openExecForward("127.0.0.1", "dispand-worker-cmd", { docker });
  cleanup.push(async () => {
    await forward.close();
    // Each connection's server is ended by a call of its own, which may still be writing here once the forward closed.
    const ends = async () => (await readFile(join(dir, "log"), "utf8").catch(() => "")).split("\n").filter((c) => c && !c.startsWith("exec -i ")).length;
    await expect.poll(ends).toBe(forward.stats.connections);
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, forward };
}

const open = (url: string) =>
  new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
const next = (ws: WebSocket) => new Promise<string>((resolve) => ws.once("message", (d: Buffer) => resolve(d.toString())));

test("each of Codex's messages reaches an exec server on stdio in the command worker, one a line, and each answer comes back", async () => {
  const { dir, forward } = await setup();
  expect(forward.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
  const ws = await open(forward.url);
  ws.send('{"id":1}');
  expect(await next(ws)).toBe('{"ID":1}');
  ws.send('{"id":2}');
  expect(await next(ws)).toBe('{"ID":2}');
  const [started] = (await readFile(join(dir, "log"), "utf8")).trim().split("\n");
  const id = /DISPAND_RUN=([0-9a-f-]{36}) /.exec(started!)![1]!;
  expect(started).toBe(`exec -i -e DISPAND_RUN=${id} dispand-worker-cmd sh -c ${serverScript(id)} sh codex exec-server --listen stdio`);
  ws.close();
  // Once its connection is gone, its server and what it started are ended in the command worker.
  await expect.poll(async () => (await readFile(join(dir, "log"), "utf8")).trim().split("\n")[1]).toBe(`exec dispand-worker-cmd sh -c ${endServer(id)}`);
});

test.skipIf(process.platform !== "linux")("ending a server ends it and every process under it, one in a session of its own included", async () => {
  const id = crypto.randomUUID();
  const server = spawn("sh", ["-c", serverScript(id), "sh", "sh", "-c", "sleep 300 & setsid sleep 300 & echo started; wait"], {
    env: { ...process.env, DISPAND_RUN: id },
    stdio: ["ignore", "pipe", "ignore"],
  });
  await new Promise((resolve) => server.stdout.once("data", resolve));
  const pid = Number(await readFile(`/tmp/.dispand-runs/${id}`, "utf8"));
  const exited = new Promise((resolve) => server.once("exit", resolve));
  await new Promise<void>((resolve) => spawn("sh", ["-c", endServer(id)]).once("exit", () => resolve()));
  await exited;
  const holders = async () => {
    const { readdir } = await import("node:fs/promises");
    const found: string[] = [];
    for (const p of await readdir("/proc"))
      if (/^\d+$/.test(p)) if ((await readFile(`/proc/${p}/environ`, "utf8").catch(() => "")).split("\0").includes(`DISPAND_RUN=${id}`)) found.push(p);
    return found;
  };
  await expect.poll(holders).toEqual([]);
  expect(existsSync(`/proc/${pid}`)).toBe(false);
  expect(existsSync(`/tmp/.dispand-runs/${id}`)).toBe(false);
});

test("a message holding a line break, or binary, closes the connection", async () => {
  const { forward } = await setup();
  for (const send of [(ws: WebSocket) => ws.send("a\nb"), (ws: WebSocket) => ws.send(Buffer.from("x"), { binary: true })]) {
    const ws = await open(forward.url);
    const closed = new Promise<number>((resolve) => ws.once("close", resolve));
    send(ws);
    expect(await closed).toBe(1003);
  }
});

test("closing the forward ends its connections", async () => {
  const { forward } = await setup();
  const ws = await open(forward.url);
  const closed = new Promise((resolve) => ws.once("close", resolve));
  await forward.close();
  await closed;
});

test("a session holds at most MAX_CONNECTIONS connections; a closed one frees its place", async () => {
  const { forward } = await setup();
  const held = await Promise.all(Array.from({ length: MAX_CONNECTIONS }, () => open(forward.url)));
  const extra = await open(forward.url);
  expect(await new Promise<number>((resolve) => extra.once("close", resolve))).toBe(1013);
  const freed = new Promise((resolve) => held[0]!.once("close", resolve));
  held[0]!.close();
  await freed;
  // Its place is free once its server is ended in the command worker: until then, a new one is refused.
  let again: WebSocket | undefined;
  let answer: string | undefined;
  for (let tries = 0; answer === undefined && tries < 50; tries++) {
    const ws = await open(forward.url);
    ws.send('{"id":3}');
    answer = await Promise.race([next(ws), new Promise<undefined>((resolve) => ws.once("close", () => resolve(undefined)))]);
    if (answer === undefined) await new Promise((r) => setTimeout(r, 100));
    else again = ws;
  }
  expect(answer).toBe('{"ID":3}');
  for (const ws of [...held, again!]) ws.close();
});

test("a forward counts its connections and messages, never what they hold", async () => {
  const { forward } = await setup();
  const ws = await open(forward.url);
  ws.send('{"secret":1}');
  await next(ws);
  const closed = new Promise((resolve) => ws.once("close", resolve));
  ws.close();
  await closed;
  await new Promise((r) => setTimeout(r, 200));
  expect(forward.stats).toMatchObject({ connections: 1, messages: 1, refused: 0, malformed: 0 });
  expect(JSON.stringify(forward.stats)).not.toContain("secret");
});
