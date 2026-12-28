// The in-runner MCP proxy (`dispand-runner mcp-proxy`): a session's CLI starts it in place of a
// runner tool's stdio server, and it starts that server. Every message goes through as it came,
// but a `tools/call` result: in a Job's session, its images, audio and embedded resource blobs go
// to Dispand (`JOB_FILES_PATH`, with the Job's token) and come back as one text naming the Job's
// attachments, so the Job keeps the files and the agent gets their ids, as for its tools reached
// by URL; and a call past its limit (`callTimeoutMs`) is answered here. A relay of lines and not
// the SDK's Client and Server: those answer only what the proxy implements, and a relay leaves
// resources, prompts, progress, cancellations and the server's own requests to the two ends as
// they were before the proxy.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { resultRefusal, TOOL_TEXTS } from "@dispand/runner-protocol";
import { z } from "zod";
import { handIn, noteFileArgs, removeFolder } from "./file-args.ts";
import { linkedFiles, removeLinked } from "./out-files.ts";

/**
 * Marks the supervisor's own screenshot of a watched browser (`browser-watch.ts`): its result goes through untouched, the
 * Job keeping no file of it. Only the supervisor reaches a Browser's proxy: it runs only in a sandboxed session.
 */
export const WATCH_META = "dispand/watch";

/** What the agent is told of a call cut at its limit. */
export const CALL_TIMED_OUT = "the tool call timed out: its action may have completed. Check before trying again.";

/** What the proxy starts, as `plugin-servers.ts` `Launch`, and in a Job's session the URL its files go to. */
export const ProxySpec = z.object({
  command: z.string().min(1),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()),
  cwd: z.string().min(1),
  files: z.url().optional(),
  /** Added to each failed result: for a tool on the public-only route, what that route refuses (`PUBLIC_ONLY_NOTE`). */
  note: z.string().optional(),
  /** The longest one `tools/call` may take, for a CLI that would cut it without saying its action may have completed (Codex). */
  callTimeoutMs: z.number().int().positive().optional(),
  /** A plugin's server: in a Job's session, its calls' `att_…` arguments become paths of read-only copies (`file-args.ts`). */
  fileArgs: z.boolean().optional(),
  /** Where those copies go: a folder its worker mounts read-only at the same path (`serveInWorker`); else the system's temporary folder. */
  inbox: z.string().min(1).optional(),
  /** A plugin's outbox: a `resource_link` to a file directly in it is kept as a Job file (`out-files.ts`). */
  outbox: z.string().min(1).optional(),
});
export type ProxySpec = z.infer<typeof ProxySpec>;

/** The variables the proxy reads (its spec, and the Job's token), never passed on to the server it starts. */
export const PROXY_SPEC = "DISPAND_PROXY";
export const PROXY_TOKEN = "DISPAND_JOB_TOKEN";

const UPLOAD_TIMEOUT_MS = 120_000;
/** The longest message a server may send (a screenshot fits many times over): a longer one stops it. */
export const MAX_LINE = 64 * 1024 * 1024;

/**
 * `stream`'s lines, as readline gives them, but bounded: past `max` characters without a newline, `onOverflow`
 * runs and the rest of that line is dropped, so a server (a worker a hostile page took over) can't grow the proxy.
 */
export function boundedLines(stream: Readable, max: number, onLine: (line: string) => void, onOverflow: () => void): void {
  let pending: string[] = [];
  let size = 0;
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    let start = 0;
    for (let end = chunk.indexOf("\n"); end >= 0; end = chunk.indexOf("\n", start)) {
      if (size >= 0 && size + end - start > max) onOverflow();
      else if (size >= 0) onLine((pending.join("") + chunk.slice(start, end)).replace(/\r$/, ""));
      [pending, size, start] = [[], 0, end + 1];
    }
    if (size < 0 || start === chunk.length) return;
    pending.push(chunk.slice(start));
    size += chunk.length - start;
    if (size > max) [pending, size] = [[], -1];
    if (size < 0) onOverflow();
  });
  stream.on("end", () => size > 0 && onLine(pending.join("")));
}

type FileOut = { name: string; base64: string };
type Json = Record<string, unknown>;

function nameOf(uri: unknown): string {
  const path = (typeof uri === "string" ? uri : "").split(/[?#]/)[0] ?? "";
  const last = path.slice(path.lastIndexOf("/") + 1);
  try {
    return decodeURIComponent(last) || "file";
  } catch {
    return last || "file";
  }
}

/** The file a result's part carries, if it is one: an image, audio, or an embedded resource with a blob. */
function fileOf(part: unknown): FileOut | null {
  if (typeof part !== "object" || part === null) return null;
  const p = part as Json;
  if ((p.type === "image" || p.type === "audio") && typeof p.data === "string") return { name: p.type, base64: p.data };
  const resource = p.resource as Json | undefined;
  if (p.type === "resource" && typeof resource?.blob === "string") return { name: nameOf(resource.uri), base64: resource.blob };
  return null;
}

/** Sends one result's files to Dispand; the text the agent gets in their place, or a fixed reason. */
export async function sendFiles(url: string, token: string, files: FileOut[]): Promise<string> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ files }),
      redirect: "error",
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return TOOL_TEXTS.filesNotKept;
    }
    const { text } = (await res.json()) as { text?: unknown };
    return typeof text === "string" ? text : TOOL_TEXTS.filesNotKept;
  } catch {
    return TOOL_TEXTS.filesNotKept;
  }
}

/**
 * The result with its files taken out and one text in their place: Dispand's (`keep`), or why
 * none is kept when the result passes a per-result limit, checked here before anything is sent.
 * With a plugin's `outbox`, a link to a file in it counts as one, and the file is removed once handed on.
 * A result without files is returned as it is.
 */
export async function withoutFiles(result: Json, keep: (files: FileOut[]) => Promise<string>, outbox?: string): Promise<Json> {
  const content = Array.isArray(result.content) ? (result.content as unknown[]) : [];
  const embedded = content.map(fileOf);
  const links = outbox ? await linkedFiles(content, outbox, embedded.filter((f) => f !== null).length) : { files: content.map(() => null) };
  const linked = links.files;
  const files = content.map((_, i) => embedded[i] ?? linked[i] ?? null);
  const found = files.filter((f) => f !== null).map((f) => ({ name: f.name, base64: f.base64 }));
  if (found.length === 0 && !("refused" in links)) return result;
  const refused = "refused" in links ? links.refused : resultRefusal(found.map((f) => ({ name: f.name, size: Buffer.byteLength(f.base64, "base64") })));
  const text = refused ?? (await keep(found));
  await removeLinked(linked.filter((f) => f !== null));
  // Counts only: no name, no content (the CLI keeps a server's stderr in its logs).
  console.error(`dispand-runner: mcp-proxy: ${found.length} files in a result, ${refused ? "refused" : "sent to Dispand"}`);
  // Files lost on the way are an error, as on Dispand's own tools endpoint; a refusal is the result's text.
  return {
    ...result,
    content: [...content.filter((_, i) => files[i] === null && !(links.refused !== undefined && links.links[i])), { type: "text", text }],
    ...(text === TOOL_TEXTS.filesNotKept ? { isError: true } : {}),
  };
}

/** A failed result with `note` added as its last text; any other result as it is. */
function noted(result: Json, note: string | undefined): Json {
  if (!note || result.isError !== true) return result;
  const content = Array.isArray(result.content) ? (result.content as unknown[]) : [];
  return { ...result, content: [...content, { type: "text", text: note }] };
}

function parse(line: string): Json | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
  } catch {
    return null;
  }
}

/**
 * Runs `spec`'s server and relays between it and `input`/`output` (the CLI) until it exits;
 * resolves with its exit code. The server gets the proxy's environment without any `DISPAND_*`
 * variable, plus its own `env`, and starts in `spec.cwd`. Without a token or a files URL (a
 * session without a Job), results go through untouched, but a failed one gets `spec.note`. With `spec.callTimeoutMs`,
 * a call not answered by then, its files' upload included, is answered `CALL_TIMED_OUT`, and what comes later is dropped.
 */
export function runProxy(spec: ProxySpec, token: string | undefined, input: Readable = process.stdin, output: Writable = process.stdout): Promise<number> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("DISPAND_")));
  const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: { ...env, ...spec.env }, stdio: ["pipe", "pipe", "inherit"] });
  // The CLI stopping the proxy stops its server, as when it ran the server itself.
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => child.kill(signal));
  const keep = spec.files && token ? (files: FileOut[]) => sendFiles(spec.files!, token, files) : undefined;
  const handing = spec.fileArgs && spec.files && token ? { url: spec.files, token, inbox: spec.inbox } : undefined;
  /** The ids of the CLI's `tools/list` requests, whose tools are told how to take a file (`FILE_ARGS_NOTE`). */
  const lists = new Set<string>();
  /** The ids of calls whose files are being copied, not sent yet. */
  const copying = new Set<string>();
  /** Each call's folder of copied files, by its id: removed once it is answered. */
  const folders = new Map<string, string>();
  /** Removals under way: the proxy ends only once they are done, so no copy outlives it. */
  const removing = new Set<Promise<void>>();
  const release = (id: string) => {
    const folder = folders.get(id);
    folders.delete(id);
    if (!folder) return Promise.resolve();
    const removal = removeFolder(folder).catch(() => undefined);
    removing.add(removal);
    return removal.finally(() => removing.delete(removal));
  };
  const watch = keep !== undefined || spec.note !== undefined || spec.callTimeoutMs !== undefined;
  /** The ids of the CLI's `tools/call` requests still waiting for their response, each with its limit's timer. */
  const calls = new Map<string, NodeJS.Timeout | undefined>();
  /** The ids of those answered at their limit, whose own response is still to come. */
  const late = new Set<string>();
  const cut = (id: unknown) => {
    calls.delete(JSON.stringify(id));
    void release(JSON.stringify(id));
    late.add(JSON.stringify(id));
    // Written at once, not after a result still being kept: each line is one write, so none is split.
    output.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: CALL_TIMED_OUT }], isError: true } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "timeout" } })}\n`);
  };
  const limit = (id: unknown, ms: number) => setTimeout(() => cut(id), ms);
  const fromCli = createInterface({ input, crlfDelay: Infinity });
  // Every line to the server in the order the CLI sent it: a call whose files are being copied holds back what follows.
  let toChild = Promise.resolve();
  /** The calls the server has: a cancellation of one goes at once, past any call still waiting for its files. */
  const sent = new Set<string>();
  fromCli.on("line", (line) => {
    const msg = watch ? parse(line) : null;
    const watching = (msg?.params as { _meta?: Json } | undefined)?._meta?.[WATCH_META] === true;
    const call = msg?.method === "tools/call" && msg.id !== undefined && !watching;
    if (handing && msg?.method === "tools/list" && msg.id !== undefined) lists.add(JSON.stringify(msg.id));
    // Cancelled while its files are copied: at once, so it is never sent (`calls` no longer holds it). One sent already
    // is the server's to stop, as the cancellation reaches it after the call.
    const cancelled = msg?.method === "notifications/cancelled" ? JSON.stringify((msg.params as Json | undefined)?.requestId) : undefined;
    if (handing && cancelled !== undefined && copying.has(cancelled)) {
      clearTimeout(calls.get(cancelled));
      calls.delete(cancelled);
      // Nor is its cancellation: the server never had it.
      return;
    }
    // Cancelled once sent: its copies go now, whatever the server answers later.
    if (cancelled !== undefined && folders.has(cancelled)) void release(cancelled);
    if (cancelled !== undefined && sent.delete(cancelled)) {
      child.stdin.write(`${line}\n`);
      return;
    }
    if (call) calls.set(JSON.stringify(msg.id), spec.callTimeoutMs ? limit(msg.id, spec.callTimeoutMs) : undefined);
    if (!call || !handing) {
      toChild = toChild.then(() => {
        child.stdin.write(`${line}\n`);
        if (call) sent.add(JSON.stringify(msg.id));
      });
      return;
    }
    const id = JSON.stringify(msg.id);
    copying.add(id);
    toChild = toChild.then(async () => {
      const got = await handIn(msg, { ...handing, wanted: () => calls.has(id) }).catch(() => ({
        refused: "The tool wasn't called: its files couldn't be copied for it.",
      }));
      copying.delete(id);
      if (!("refused" in got)) {
        if (got.folder) folders.set(id, got.folder);
        // Cut at its limit while its files were copied: it isn't sent.
        if (calls.has(id)) {
          child.stdin.write(`${JSON.stringify(got.msg)}\n`);
          sent.add(id);
        } else void release(id);
        return;
      }
      if (!calls.has(id)) return;
      clearTimeout(calls.get(id));
      calls.delete(id);
      output.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: got.refused }], isError: true } })}\n`);
    });
  });
  fromCli.on("close", () => void toChild.then(() => child.stdin.end()));
  child.stdin.on("error", () => undefined);
  // Every line to the CLI in the order the server sent it: a result being kept holds back what follows.
  let written = Promise.resolve();
  // One line at a time: the server's output waits in its pipe, never in the proxy, while a result is kept or the CLI is slow.
  let queued = 0;
  const relay = (line: string) => {
    const msg = watch ? parse(line) : null;
    const id = msg && msg.method === undefined && msg.id !== undefined ? JSON.stringify(msg.id) : undefined;
    // The response of a call already answered at its limit.
    if (id !== undefined) sent.delete(id);
    if (id !== undefined && late.delete(id)) return;
    queued++;
    child.stdout.pause();
    const response = id !== undefined && calls.has(id);
    const listed =
      msg && id !== undefined && lists.delete(id) && typeof msg.result === "object" && msg.result !== null
        ? JSON.stringify({ ...msg, result: noteFileArgs(msg.result as Json) })
        : undefined;
    written = written.then(async () => {
      const out =
        msg && response && typeof msg.result === "object" && msg.result !== null
          ? JSON.stringify({ ...msg, result: noted(keep ? await withoutFiles(msg.result as Json, keep, spec.outbox) : (msg.result as Json), spec.note) })
          : (listed ?? line);
      // Cut while its files were on their way, or while it waited for another's: its response is dropped.
      const cutMeanwhile = response && (clearTimeout(calls.get(id)), !calls.delete(id));
      if (response) void release(id);
      if (cutMeanwhile) late.delete(id);
      // Written out before the next: the proxy exits once the last line is through.
      else await new Promise<void>((done) => output.write(`${out}\n`, () => done()));
      if (--queued === 0) child.stdout.resume();
    });
  };
  boundedLines(child.stdout, MAX_LINE, relay, () => {
    console.error(`dispand-runner: mcp-proxy: the server sent a message over ${MAX_LINE} characters: it was stopped`);
    child.kill("SIGKILL");
  });
  return new Promise((resolve) => {
    child.on("error", () => {
      console.error(`dispand-runner: mcp-proxy: the server didn't start`);
      resolve(1);
    });
    child.on(
      "close",
      (code) =>
        void Promise.all([written, toChild])
          .then(() => Promise.all([...[...folders.keys()].map(release), ...removing]))
          .then(() => resolve(code ?? 1)),
    );
  });
}
