import { createServer } from "node:http";
import { mkdtemp, readdir } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { expect, onTestFinished, test, vi } from "vitest";
import { MAX_FILE_BYTES } from "@dispand/runner-protocol";
import { attachmentIds, fetchJobFile, FILE_ARGS_NOTE, FILE_NAME_HEADER, noteFileArgs, safeName, withPaths } from "./file-args.ts";
import { runProxy } from "./mcp-proxy.ts";

test("only whole file references are file arguments, at any depth up to the bound, each once; a bare id isn't one", () => {
  const args = {
    file: "file:att_01ABC",
    files: ["file:att_01ABC", "file:att_02DEF"],
    keep: "att_05MNO",
    note: "see file:att_03GHI",
    nested: { a: [{ b: "file:att_04JKL" }] },
    n: 3,
  };
  expect(attachmentIds(args)).toEqual(["file:att_01ABC", "file:att_02DEF", "file:att_04JKL"]);
  const paths = new Map([
    ["file:att_01ABC", "/in/1/a.pdf"],
    ["file:att_04JKL", "/in/2/b.png"],
  ]);
  expect(withPaths(args, paths)).toEqual({ ...args, file: "/in/1/a.pdf", files: ["/in/1/a.pdf", "file:att_02DEF"], nested: { a: [{ b: "/in/2/b.png" }] } });
});

test("each of a plugin's tools is told how to take a file", () => {
  expect(noteFileArgs({ tools: [{ name: "a", description: "Reads." }, { name: "b" }] })).toEqual({
    tools: [
      { name: "a", description: `Reads.\n\n${FILE_ARGS_NOTE}` },
      { name: "b", description: FILE_ARGS_NOTE },
    ],
  });
});

test("a file's name is made safe: no path, no control character, no leading dot, bounded, its extension kept", () => {
  expect(safeName(encodeURIComponent("../../etc/pass\nwd.pdf"))).toBe("passwd.pdf");
  expect(safeName(encodeURIComponent("..\\secret"))).toBe("secret");
  expect(safeName(encodeURIComponent(".bashrc"))).toBe("bashrc");
  expect(safeName(null)).toBe("file");
  expect(safeName("%E0%A4%A")).toBe("file");
  const long = safeName(encodeURIComponent(`${"a".repeat(300)}.xlsx`));
  expect(long).toHaveLength(100);
  expect(long.endsWith(".xlsx")).toBe(true);
  const wide = safeName(encodeURIComponent(`${"é".repeat(150)}.pdf`));
  expect(Buffer.byteLength(wide)).toBeLessThanOrEqual(200);
  expect(wide.endsWith(".pdf")).toBe(true);
});

/** Dispand's `GET JOB_FILES_PATH/<id>` for one file of the Job, counting what it serves. */
async function dispand() {
  const asked: string[] = [];
  const http = createServer((req, res) => {
    asked.push(req.url!);
    if (req.url === "/files/att_slow") setTimeout(() => res.writeHead(200).end("late"), 500);
    else if (req.url === "/files/att_ok" && req.headers.authorization === "Bearer t")
      res.writeHead(200, { [FILE_NAME_HEADER]: encodeURIComponent("../report.pdf") }).end("%PDF-1.7");
    else res.writeHead(404).end();
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  onTestFinished(() => new Promise<void>((done) => http.close(() => done())));
  return { asked, url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/files` };
}

// Answers each call with what it found at its `file` argument: the content, whether it could write there, the path; a
// call on `hang` only once it is cancelled.
const PLUGIN = `const fs = require("fs"); require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "tools/list") return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "read" }] } }) + "\\n");
  if (m.method === "notifications/cancelled") return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.params.requestId, result: { content: [{ type: "text", text: "stopped" }] } }) + "\\n");
  if (m.method !== "tools/call" || m.params.arguments.file === "hang") return;
  const p = m.params.arguments.file; let content = null, writable = false;
  try { content = fs.readFileSync(p, "utf8"); } catch {}
  try { fs.writeFileSync(p, "x"); writable = true; } catch {}
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify({ p, content, writable }) }] } }) + "\\n"); });`;

async function proxy(spec: { fileArgs?: boolean; inbox?: string; files: string }) {
  const input = new PassThrough();
  const output = new PassThrough();
  const got: { id: number; result: { content: { text: string }[]; isError?: boolean; tools?: unknown } }[] = [];
  createInterface({ input: output }).on("line", (line) => got.push(JSON.parse(line) as (typeof got)[number]));
  const done = runProxy({ command: process.execPath, args: ["-e", PLUGIN], env: {}, cwd: tmpdir(), ...spec }, "t", input, output);
  const ask = async (id: number, file: string) => {
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "read", arguments: { file } } })}\n`);
    await vi.waitFor(() => expect(got.some((m) => m.id === id)).toBe(true));
    return got.find((m) => m.id === id)!.result;
  };
  const list = async (id: number) => {
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" })}\n`);
    await vi.waitFor(() => expect(got.some((m) => m.id === id)).toBe(true));
    return got.find((m) => m.id === id)!.result.tools;
  };
  const send = (msg: object) => input.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  return { ask, list, send, got, end: () => (input.end(), done) };
}

test("a plugin's call gets a read-only copy of the Job file in a folder of its own, removed once it is answered", async () => {
  const d = await dispand();
  const inbox = await mkdtemp(join(tmpdir(), "inbox-"));
  const p = await proxy({ fileArgs: true, inbox, files: d.url });
  expect(await p.list(9)).toEqual([{ name: "read", description: FILE_ARGS_NOTE }]);
  const seen = JSON.parse((await p.ask(1, "file:att_ok")).content[0]!.text) as { p: string; content: string; writable: boolean };
  expect(seen.content).toBe("%PDF-1.7");
  expect(seen.writable).toBe(false);
  expect(seen.p.startsWith(`${inbox}/call-`)).toBe(true);
  expect(seen.p.endsWith("/1/report.pdf")).toBe(true);
  await vi.waitFor(async () => expect(await readdir(inbox)).toEqual([]));

  // A file the Job may not read: the call is answered with why, and never reaches the plugin.
  const refused = await p.ask(2, "file:att_other");
  expect(refused).toEqual({ content: [{ type: "text", text: "The tool wasn't called: att_other isn't a file this Job may read." }], isError: true });
  expect(await p.end()).toBe(0);
  expect(d.asked).toEqual(["/files/att_ok", "/files/att_other"]);
  expect(await readdir(inbox)).toEqual([]);
});

test("the machine's own server, not a plugin's, gets its arguments as sent", async () => {
  const d = await dispand();
  const p = await proxy({ files: d.url });
  expect(await p.list(9)).toEqual([{ name: "read" }]);
  const seen = JSON.parse((await p.ask(1, "file:att_ok")).content[0]!.text) as { p: string };
  expect(seen.p).toBe("file:att_ok");
  expect(await p.end()).toBe(0);
  expect(d.asked).toEqual([]);
});

test("a call cancelled while its files are fetched never reaches the plugin, and its copies go", async () => {
  const d = await dispand();
  const inbox = await mkdtemp(join(tmpdir(), "inbox-"));
  const p = await proxy({ fileArgs: true, inbox, files: d.url });
  p.send({ id: 1, method: "tools/call", params: { name: "read", arguments: { file: "file:att_slow" } } });
  p.send({ method: "notifications/cancelled", params: { requestId: 1, reason: "user" } });
  // The next call goes through once the cancelled one is dropped.
  expect(JSON.parse((await p.ask(2, "file:att_ok")).content[0]!.text)).toMatchObject({ content: "%PDF-1.7" });
  expect(p.got.map((m) => m.id)).toEqual([2]);
  expect(await p.end()).toBe(0);
  expect(await readdir(inbox)).toEqual([]);
});

test("a call the plugin has is cancelled at once, not behind another call's files", async () => {
  const d = await dispand();
  const inbox = await mkdtemp(join(tmpdir(), "inbox-"));
  const p = await proxy({ fileArgs: true, inbox, files: d.url });
  p.send({ id: 1, method: "tools/call", params: { name: "read", arguments: { file: "hang" } } });
  await vi.waitFor(() => expect(d.asked).toEqual([]));
  await new Promise((r) => setTimeout(r, 50));
  p.send({ id: 2, method: "tools/call", params: { name: "read", arguments: { file: "file:att_slow" } } });
  await vi.waitFor(() => expect(d.asked).toEqual(["/files/att_slow"]));
  p.send({ method: "notifications/cancelled", params: { requestId: 1, reason: "user" } });
  // The plugin hears it while the other call's file is still on its way (500 ms).
  await vi.waitFor(() => expect(p.got.map((m) => m.id)).toEqual([1]), { timeout: 400 });
  expect(p.got[0]!.result.content[0]!.text).toBe("stopped");
  await vi.waitFor(() => expect(p.got.map((m) => m.id)).toEqual([1, 2]));
  expect(await p.end()).toBe(0);
});

test("a Job file that can't be fetched is refused with why: Dispand unreachable, an error, or a body over the cap", async () => {
  const http = createServer((req, res) => {
    if (req.url === "/files/att_boom") res.writeHead(500).end();
    else res.writeHead(200).end(Buffer.alloc(MAX_FILE_BYTES + 1));
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/files`;
  onTestFinished(() => new Promise<void>((done) => http.close(() => done())));
  expect(await fetchJobFile(url, "t", "att_boom")).toEqual({ refused: "Dispand refused att_boom (500)" });
  expect(await fetchJobFile(url, "t", "att_big")).toEqual({ refused: "att_big is larger than 10 MiB" });
  await new Promise<void>((done) => http.close(() => done()));
  expect(await fetchJobFile(url, "t", "att_ok")).toEqual({ refused: "Dispand couldn't be reached" });
});
