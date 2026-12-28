// A plugin tool's file arguments (`mcp-proxy.ts`): in a Job's session, each argument of a `tools/call` that is exactly
// `file:` and an attachment id (`file:att_…`) becomes the path of a read-only copy of that Job file, fetched from
// Dispand with the Job's
// token (`GET JOB_FILES_PATH/<id>`: only a file the Job may read now). The copies go in a folder of that call's own,
// inside the plugin's inbox (mounted read-only into its worker, `serveInWorker`), and are removed once the call is
// answered. The plugin sees the files the agent passed it, never the Job's others.
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_FILE_BYTES, MAX_RESULT_FILES } from "@dispand/runner-protocol";

// Marked by the agent: a bare id (a reference the tool keeps, say) is never taken for its file's content.
const FILE_REF = /^file:(att_[A-Za-z0-9_-]{1,60})$/;
const FETCH_TIMEOUT_MS = 60_000;
/** How deep in an argument's objects and lists ids are looked for. */
const MAX_DEPTH = 8;
/** Added to each of a plugin's tools in a Job's session, for the agent: how to give it a file. */
export const FILE_ARGS_NOTE =
  "To give this tool a file of this Job, put file: and its attachment id (file:att_…) where the tool takes a file's path: it gets the path of a read-only copy.";

/** A `tools/list` result with `FILE_ARGS_NOTE` added to each tool's description. */
export function noteFileArgs(result: Json): Json {
  if (!Array.isArray(result.tools)) return result;
  const tools = (result.tools as unknown[]).map((t) =>
    typeof t === "object" && t !== null
      ? { ...t, description: [(t as Json).description, FILE_ARGS_NOTE].filter((d) => typeof d === "string" && d).join("\n\n") }
      : t,
  );
  return { ...result, tools };
}

/** The header Dispand names the file in, URI-encoded. */
export const FILE_NAME_HEADER = "x-dispand-file-name";

type Json = Record<string, unknown>;

/** The distinct file references (`file:att_…`) among `value`'s strings, as far as `MAX_DEPTH`. */
export function attachmentIds(value: unknown): string[] {
  const found = new Set<string>();
  const walk = (v: unknown, depth: number) => {
    if (typeof v === "string" && FILE_REF.test(v)) found.add(v);
    else if (depth < MAX_DEPTH && typeof v === "object" && v !== null) for (const w of Array.isArray(v) ? v : Object.values(v)) walk(w, depth + 1);
  };
  walk(value, 0);
  return [...found];
}

/** `value` with each reference `paths` names replaced by its path. */
export function withPaths(value: unknown, paths: Map<string, string>, depth = 0): unknown {
  if (typeof value === "string") return paths.get(value) ?? value;
  if (depth >= MAX_DEPTH || typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map((v) => withPaths(v, paths, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withPaths(v, paths, depth + 1)]));
}

/** A file name safe to write in a folder of the proxy's: no path, no control character, no leading dot, at most 100 characters. */
export function safeName(raw: string | null): string {
  let name = "";
  try {
    name = decodeURIComponent(raw ?? "");
  } catch {
    name = "";
  }
  name = (name.split(/[/\\]/).pop() ?? "")
    // eslint-disable-next-line no-control-regex -- control characters are what this removes
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/^[.\s]+/, "")
    .trim();
  // At most 100 characters and 200 bytes (a file name holds 255), its extension kept.
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
  const stem = [...(ext ? name.slice(0, dot) : name)].slice(0, 100 - ext.length);
  while (stem.length && Buffer.byteLength(stem.join("") + ext) > 200) stem.pop();
  return stem.length ? stem.join("") + ext : "file";
}

/** One Job file from Dispand, its body capped at `MAX_FILE_BYTES` as it streams; or why not, told to the agent. */
export async function fetchJobFile(url: string, token: string, id: string): Promise<{ name: string; bytes: Buffer } | { refused: string }> {
  let res: Response;
  try {
    // the URL is the Job files address the runner's own config gives (`JOB_FILES_PATH` on its server), the id encoded (a Semgrep SSRF false positive)
    // nosemgrep
    res = await fetch(`${url}/${encodeURIComponent(id)}`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    return { refused: "Dispand couldn't be reached" };
  }
  if (res.status !== 200 || !res.body) {
    await res.body?.cancel();
    return { refused: res.status === 404 ? `${id} isn't a file this Job may read` : `Dispand refused ${id} (${res.status})` };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_FILE_BYTES) {
      await res.body.cancel().catch(() => undefined);
      return { refused: `${id} is larger than 10 MiB` };
    }
    chunks.push(chunk);
  }
  return { name: safeName(res.headers.get(FILE_NAME_HEADER)), bytes: Buffer.concat(chunks) };
}

/**
 * A `tools/call` request with its file arguments replaced by paths, and the call's folder to remove once it is
 * answered; the request as it came when it has none; or the text to answer it with, the call not sent.
 */
export async function handIn(
  msg: Json,
  { url, token, inbox, wanted = () => true }: { url: string; token: string; inbox: string | undefined; wanted?: () => boolean },
): Promise<{ msg: Json; folder?: string } | { refused: string }> {
  const params = (typeof msg.params === "object" && msg.params !== null ? msg.params : {}) as Json;
  const ids = attachmentIds(params.arguments);
  if (ids.length === 0) return { msg };
  if (ids.length > MAX_RESULT_FILES) return { refused: `A call takes at most ${MAX_RESULT_FILES} files: this one names ${ids.length}.` };
  // Owner-only, and in a worker's inbox mounted read-only: the plugin reads the copies, and changes none.
  const folder = await mkdtemp(join(inbox ?? tmpdir(), "call-"));
  try {
    const paths = new Map<string, string>();
    for (const [i, ref] of ids.entries()) {
      const id = ref.slice("file:".length);
      // Cut at its limit meanwhile: nothing more is fetched for it.
      if (!wanted()) {
        await removeFolder(folder);
        return { refused: "The tool wasn't called: it ran out of time." };
      }
      const got = await fetchJobFile(url, token, id);
      if ("refused" in got) {
        await removeFolder(folder);
        return { refused: `The tool wasn't called: ${got.refused}.` };
      }
      // A folder per file: two files of one name stay apart.
      const dir = join(folder, String(i + 1));
      await mkdir(dir, { mode: 0o700 });
      const path = join(dir, got.name);
      await writeFile(path, got.bytes, { mode: 0o400, flag: "wx" });
      await chmod(dir, 0o500);
      paths.set(ref, path);
    }
    await chmod(folder, 0o500);
    return { msg: { ...msg, params: { ...params, arguments: withPaths(params.arguments, paths) } }, folder };
  } catch (err) {
    await removeFolder(folder);
    throw err;
  }
}

/** Removes a folder of copies, read-only as they are: its folders made writable first, as deep as they go (a few levels). */
export async function removeFolder(folder: string): Promise<void> {
  const writable = async (dir: string): Promise<void> => {
    await chmod(dir, 0o700).catch(() => undefined);
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isDirectory()) await writable(join(dir, e.name));
  };
  await writable(folder);
  await rm(folder, { recursive: true, force: true });
}
