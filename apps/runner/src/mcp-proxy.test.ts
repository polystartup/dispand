import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { call } from "@orpc/server";
import { handleJobFiles, router } from "@dispand/domain";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { JOB_FILES_PATH, MAX_FILE_BYTES } from "@dispand/runner-protocol";
import { expect, onTestFinished, test, vi } from "vitest";
import { attachments, runs } from "../../../packages/domain/src/db/schema.ts";
import { jobTokenOf } from "../../../packages/domain/src/platform/token.ts";
import { runnerWithClis, asCli, ownerContext } from "../../../packages/domain/src/runners/test-support.ts";
import { mcpConfigFor } from "./mcp.ts";
import { boundedLines, CALL_TIMED_OUT, MAX_LINE, runProxy, WATCH_META } from "./mcp-proxy.ts";

const entry = { command: process.execPath, args: [resolve("src/main.ts"), "mcp-proxy"] };
const echo = (env: Record<string, string>) => ({ command: process.execPath, args: [resolve("src/fixtures/echo-mcp.ts")], env });

/** Dispand with one running Job, its files endpoint served over HTTP, counting the requests it gets. */
async function dispand() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const run = (await context.db.select().from(runs)).find((r) => r.id === runId);
  let requests = 0;
  const http = createServer((req, res) => {
    requests++;
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
      const reply = await handleJobFiles(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, body: Buffer.concat(chunks) }), context);
      res.writeHead(reply.status, { "content-type": "application/json" }).end(Buffer.from(await reply.arrayBuffer()));
    })();
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  onTestFinished(() => new Promise<void>((done) => http.close(() => done())));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}${JOB_FILES_PATH}`;
  const files = async () => (await context.db.select().from(attachments)).filter((a) => a.jobId === runId);
  return { files, requests: () => requests, url, token: jobTokenOf(context.secrets, run!)! };
}

/** An MCP client on the runner tool `server`, started as a session's CLI starts it: behind the proxy. */
async function session(server: ReturnType<typeof echo>, files?: { url: string; token: string }) {
  const config = mcpConfigFor([{ name: "echo", type: "runner", tool: "echo" }], { echo: server }, { dir: homedir(), entry, ...(files ? { files } : {}) })
    .echo as {
    command: string;
    args: string[];
    env: Record<string, string>;
  };
  const client = new Client({ name: "cli", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: config.command,
      args: config.args,
      env: { ...(process.env as Record<string, string>), ...config.env },
      stderr: "ignore",
    }),
  );
  onTestFinished(() => client.close());
  return async () => (await client.callTool({ name: "echo", arguments: { text: "hi" } })).content as { type: string; text?: string; data?: string }[];
}

test("a fake stdio server returning an image yields a Job attachment, and the agent gets its reference in place of the bytes", async () => {
  const d = await dispand();
  const callEcho = await session(echo({ ECHO_IMAGE_BYTES: "64" }), { url: d.url, token: d.token });
  const content = await callEcho();
  const [kept] = await d.files();
  expect(kept).toMatchObject({ name: "image", mime: "image/png", image: true, size: 64, tableId: null });
  // The text as the server gave it (no DISPAND_* variable reached the server), then Dispand's in place of the image.
  expect(content).toEqual([
    { type: "text", text: "hi" },
    { type: "text", text: expect.stringContaining(`File 1 (“image”): attachment ${kept!.id}, image/png, 64 bytes`) },
  ]);
});

test("an oversized file is refused with a message, before anything is sent", async () => {
  const d = await dispand();
  const callEcho = await session(echo({ ECHO_IMAGE_BYTES: String(MAX_FILE_BYTES + 1) }), { url: d.url, token: d.token });
  expect((await callEcho())[1]).toEqual({
    type: "text",
    text: "None of the files in this result were kept: file 1 (“image”) is larger than 10 MiB, the most a file may be.",
  });
  expect(d.requests()).toBe(0);
  expect(await d.files()).toEqual([]);
});

test("outside a Job, a result goes through as the server gave it", async () => {
  const callEcho = await session(echo({ ECHO_IMAGE_BYTES: "64" }));
  const content = await callEcho();
  expect(content.map((part) => part.type)).toEqual(["text", "image"]);
  expect(Buffer.from(content[1]!.data!, "base64")).toHaveLength(64);
});

test("a server's last long line reaches a slow CLI whole, though the server exits right after it", async () => {
  // The server answers one line of 4 MiB and exits; the CLI reads nothing for a second.
  const script = `process.stdin.once("data", () => process.stdout.write("x".repeat(4 << 20) + "\\n", () => process.exit(0)));`;
  const spec = { command: process.execPath, args: ["-e", script], env: {}, cwd: homedir() };
  const proxy = spawn(entry.command, entry.args, { env: { ...process.env, DISPAND_PROXY: JSON.stringify(spec) }, stdio: ["pipe", "pipe", "ignore"] });
  proxy.stdout.pause();
  proxy.stdin.write("{}\n");
  await new Promise((done) => setTimeout(done, 1000));
  let size = 0;
  proxy.stdout.on("data", (chunk: Buffer) => (size += chunk.length)).resume();
  const code = await new Promise((done) => proxy.on("close", done));
  expect(code).toBe(0);
  expect(size).toBe((4 << 20) + 1);
});

test("a server's lines come through as readline gives them, and each one past the bound, across chunks or not, is dropped and stops it, the lines after it kept", async () => {
  const { PassThrough } = await import("node:stream");
  const stream = new PassThrough();
  const lines: string[] = [];
  let overflows = 0;
  boundedLines(
    stream,
    10,
    (line) => lines.push(line),
    () => overflows++,
  );
  stream.write('{"a":1}\r\n{"b"');
  stream.write(":2}\n\nx");
  stream.write("y".repeat(10));
  stream.write("z".repeat(50));
  stream.write("dropped\nafter\n123456789");
  stream.write("ab\ntail");
  stream.end();
  await new Promise((done) => stream.on("end", done));
  expect(lines).toEqual(['{"a":1}', '{"b":2}', "", "after", "tail"]);
  expect(overflows).toBe(2);
});

test("a server faster than the CLI gets every line through, in order: its output waits in its pipe", async () => {
  const { PassThrough, Writable } = await import("node:stream");
  const got: string[] = [];
  // A slow CLI: each write is acknowledged a moment later.
  const output = new Writable({ write: (chunk: Buffer, _encoding, done) => void setTimeout(() => (got.push(chunk.toString()), done()), 1) });
  const script = "for (let i = 0; i < 300; i++) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'note', params: { i } }) + '\\n')";
  const input = new PassThrough();
  input.end();
  const code = await runProxy({ command: process.execPath, args: ["-e", script], env: {}, cwd: homedir() }, undefined, input, output);
  expect(code).toBe(0);
  expect(got.map((line) => (JSON.parse(line) as { params: { i: number } }).params.i)).toEqual([...Array(300).keys()]);
});

test("a server whose message passes the bound is stopped, and nothing of that message reaches the CLI", async () => {
  const { PassThrough } = await import("node:stream");
  const output = new PassThrough();
  let size = 0;
  output.on("data", (chunk: Buffer) => (size += chunk.length));
  const script = `process.stdout.write("x".repeat(${MAX_LINE + 1})); setInterval(() => {}, 1000)`;
  const input = new PassThrough();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const code = await runProxy({ command: process.execPath, args: ["-e", script], env: {}, cwd: homedir() }, undefined, input, output);
    expect(code).not.toBe(0);
    expect(size).toBe(0);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("it was stopped"));
  } finally {
    error.mockRestore();
  }
});

test("with a note, a failed result gets it as its last text, outside a Job too; a result that didn't fail goes through as it was", async () => {
  const { PassThrough } = await import("node:stream");
  const output = new PassThrough();
  const got: string[] = [];
  createInterface({ input: output }).on("line", (line) => got.push(line));
  // Answers each tools/call: the first fails, the second doesn't.
  const script = `let n = 0; require("readline").createInterface({ input: process.stdin }).on("line", (l) => { const { id } = JSON.parse(l);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "net::ERR" }], ...(n++ === 0 ? { isError: true } : {}) } }) + "\\n"); });`;
  const input = new PassThrough();
  const done = runProxy({ command: process.execPath, args: ["-e", script], env: {}, cwd: homedir(), note: "Refused by design." }, undefined, input, output);
  for (const id of [1, 2]) input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "go", arguments: {} } })}\n`);
  await vi.waitFor(() => expect(got).toHaveLength(2));
  input.end();
  expect(await done).toBe(0);
  const texts = got.map((line) => (JSON.parse(line) as { result: { content: { text: string }[] } }).result.content.map((part) => part.text));
  expect(texts).toEqual([["net::ERR", "Refused by design."], ["net::ERR"]]);
});

test("in the process: a call past its limit is answered once, the server told to stop, and its late result dropped", async () => {
  const { PassThrough } = await import("node:stream");
  const output = new PassThrough();
  const got: { id: number; result: { content: { text: string }[]; isError?: boolean } }[] = [];
  createInterface({ input: output }).on("line", (line) => got.push(JSON.parse(line) as (typeof got)[number]));
  // Call 1 is answered after the limit, call 2 at once.
  const script = `require("readline").createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l);
    const reply = (id) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "late " + id }] } }) + "\\n");
    if (m.method === "tools/call") m.id === 1 ? setTimeout(() => reply(1), 600) : reply(m.id); });`;
  const input = new PassThrough();
  const done = runProxy({ command: process.execPath, args: ["-e", script], env: {}, cwd: homedir(), callTimeoutMs: 200 }, undefined, input, output);
  for (const id of [1, 2]) input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "go" } })}\n`);
  await vi.waitFor(() => expect(got.map((m) => m.id).sort()).toEqual([1, 2]));
  expect(got.find((m) => m.id === 1)!.result).toEqual({ content: [{ type: "text", text: CALL_TIMED_OUT }], isError: true });
  // The server's own answer to call 1 comes later and goes nowhere.
  await new Promise((resolve) => setTimeout(resolve, 800));
  input.end();
  expect(await done).toBe(0);
  expect(got).toHaveLength(2);
});

/** The proxy on a scripted server, as a CLI that speaks lines: `callTimeoutMs` is the longest a call may take. */
function lines(script: string, spec: { callTimeoutMs: number; files?: string }) {
  const proxy = spawn(entry.command, entry.args, {
    env: {
      ...process.env,
      DISPAND_PROXY: JSON.stringify({ command: process.execPath, args: ["-e", script], env: {}, cwd: homedir(), ...spec }),
      DISPAND_JOB_TOKEN: "t",
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  onTestFinished(() => void proxy.kill());
  const got: Record<string, unknown>[] = [];
  createInterface({ input: proxy.stdout }).on("line", (line) => got.push(JSON.parse(line) as Record<string, unknown>));
  return { got, send: (msg: object) => proxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`) };
}

const TIMED_OUT = {
  content: [{ type: "text", text: "the tool call timed out: its action may have completed. Check before trying again." }],
  isError: true,
};

test("a call past its limit is answered that its action may have completed, once, and the server is told to stop", async () => {
  // Answers the first call only once it hears it was cancelled, then says what it heard; any other at once.
  const script = `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const msg = JSON.parse(line);
    const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
    if (msg.method === "notifications/cancelled") { say({ id: msg.params.requestId, result: { content: [] } }); say({ method: "heard", params: msg.params }); }
    else if (msg.id !== 1) say({ id: msg.id, result: { content: [] } });
  });`;
  const { got, send } = lines(script, { callTimeoutMs: 1000 });
  send({ id: 1, method: "tools/call", params: { name: "slow" } });
  send({ id: 2, method: "tools/call", params: { name: "quick" } });
  await vi.waitFor(() => expect(got.some((m) => m.method === "heard")).toBe(true), { timeout: 10_000 });
  // Nor does the quick call's own limit answer it again.
  await new Promise((done) => setTimeout(done, 300));
  expect(got).toEqual([
    { jsonrpc: "2.0", id: 2, result: { content: [] } },
    { jsonrpc: "2.0", id: 1, result: TIMED_OUT },
    { jsonrpc: "2.0", method: "heard", params: { requestId: 1, reason: "timeout" } },
  ]);
});

test("a call whose files are still on their way to Dispand at its limit is answered too", async () => {
  const http = createServer(() => {});
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  onTestFinished(() => new Promise<void>((done) => (http.closeAllConnections(), http.close(() => done()))));
  const script = `process.stdin.once("data", () => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] } }) + "\\n"));process.stdin.resume();`;
  const { got, send } = lines(script, { callTimeoutMs: 1000, files: `http://127.0.0.1:${(http.address() as AddressInfo).port}/files` });
  send({ id: 1, method: "tools/call", params: { name: "draw" } });
  await vi.waitFor(() => expect(got).toEqual([{ jsonrpc: "2.0", id: 1, result: TIMED_OUT }]), { timeout: 10_000 });
});

test("the supervisor's screenshot of a watched browser goes through untouched: the Job keeps no file of it, and an agent's call still does", async () => {
  let kept = 0;
  const http = createServer((_req, res) => (kept++, res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: "kept" }))));
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  onTestFinished(() => new Promise<void>((done) => (http.closeAllConnections(), http.close(() => done()))));
  const script = `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => { const m = JSON.parse(line); process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "image", mimeType: "image/jpeg", data: "/9j/" }] } }) + "\\n"); });`;
  const { got, send } = lines(script, { callTimeoutMs: 10_000, files: `http://127.0.0.1:${(http.address() as AddressInfo).port}/files` });
  send({ id: 1, method: "tools/call", params: { name: "browser_take_screenshot", arguments: {}, _meta: { [WATCH_META]: true } } });
  send({ id: 2, method: "tools/call", params: { name: "browser_take_screenshot", arguments: {} } });
  await vi.waitFor(() => expect(got).toHaveLength(2), { timeout: 10_000 });
  expect(got[0]).toEqual({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "image", mimeType: "image/jpeg", data: "/9j/" }] } });
  expect(got[1]).toEqual({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "kept" }] } });
  expect(kept).toBe(1);
});
