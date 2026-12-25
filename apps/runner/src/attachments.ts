import { spawn } from "node:child_process";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ATTACHMENTS_DIR, MAX_FILE_BYTES, RUNNER_ATTACHMENTS_PATH, RUNNER_FILES_PATH, RunFilePath, SessionFile } from "@dispand/runner-protocol";
import { PLANS_ROOT } from "./workdir.ts";

/**
 * A chat message's files (`session.send`), or those of the messages a resume's prompt carries
 * (`session.start`, protocol 44), copied into the session's run folder before the text naming
 * them reaches the CLI: each at `.dispand/attachments/<id>/file<.ext>`, a path Dispand made and both sides check
 * (`isAttachmentPath`), so never one a CLI reads as configuration or instructions. Kept with the
 * run folder: a later turn, or a resume, may read them again.
 */

const FETCH_TIMEOUT_MS = 60_000;

/** Why a message's files couldn't be copied: the text still goes, saying so. */
export class AttachmentsRefused extends Error {
  override name = "AttachmentsRefused";
}

/**
 * Fetches one file from `GET <server>/runner/attachments/<id>` with the runner's token: redirects
 * refused, the body capped at `MAX_FILE_BYTES` as it streams.
 */
/**
 * `signal`: ends the fetch before its timeout (its start stopped, the runner shutting down). `sessionId`: the session whose
 * agent read the file (`files.fetch`), for Dispand to check its Job may.
 */
export async function fetchAttachment(server: string, token: string, attachmentId: string, signal?: AbortSignal, sessionId?: string): Promise<Buffer> {
  let res: Response;
  const url = new URL(`${RUNNER_ATTACHMENTS_PATH}/${encodeURIComponent(attachmentId)}`, server);
  if (sessionId) url.searchParams.set("session", sessionId);
  try {
    // the server is the Dispand address in the runner's own config, the path's id encoded (a Semgrep SSRF false positive)
    // nosemgrep
    res = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: signal ? AbortSignal.any([AbortSignal.timeout(FETCH_TIMEOUT_MS), signal]) : AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new AttachmentsRefused("Dispand couldn't be reached");
  }
  if (res.status !== 200 || !res.body) {
    await res.body?.cancel();
    throw new AttachmentsRefused(`Dispand refused a file (${res.status})`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_FILE_BYTES) {
      await res.body.cancel().catch(() => undefined);
      throw new AttachmentsRefused("a file is larger than 10 MiB");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Creates each file in the folder its process is in: that process `chdir`s into the folder, checks
 * that its real working folder (`getcwd`, which a link can't fake) is the one expected, then
 * creates the file by a bare name of its own with `O_EXCL|O_NOFOLLOW`, makes it 0444 through its
 * descriptor and renames it once whole: a write cut short (a full disk, a killed child) leaves
 * nothing under the file's name. Once there, a folder swapped for a link changes nothing: the name is resolved from
 * the folder it is in. A child process, since `chdir` is the whole process's. One already there
 * (the same message sent again) is kept. Exits 3 when a folder isn't the one expected.
 */
const ANCHORED_WRITE = `
const fs = require("node:fs");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c)).on("end", () => {
  for (const f of JSON.parse(Buffer.concat(chunks).toString("utf8"))) {
    process.chdir(f.dir);
    if (process.cwd() !== f.dir) process.exit(3);
    if (fs.lstatSync(f.name, { throwIfNoEntry: false })) continue;
    const part = "." + f.name + "." + process.pid;
    const fd = fs.openSync(part, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      fs.writeFileSync(fd, Buffer.from(f.base64, "base64"));
      fs.fchmodSync(fd, 0o444);
      fs.closeSync(fd);
      fs.renameSync(part, f.name);
    } catch (err) {
      fs.unlinkSync(part);
      throw err;
    }
  }
});`;

/**
 * Writes each file at its path under `runDir` (a real path, as `resolveWorkdir` gives it). Every
 * path is checked again (`SessionFile`, so `isAttachmentPath`) before anything is written;
 * `.dispand` must be a real folder, and the folders below it are made here or must be real
 * folders. The files themselves are created anchored to their folder (`ANCHORED_WRITE`): a live
 * session can't swap a folder for a link between the checks and the write.
 */
export async function writeAttachments(runDir: string, files: { file: SessionFile; bytes: Uint8Array }[]): Promise<void> {
  for (const { file } of files) {
    if (!SessionFile.safeParse(file).success) throw new AttachmentsRefused("a file has a path a session may not get");
  }
  const folder = async (path: string) => {
    await mkdir(path, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err;
    });
    if (!(await lstat(path)).isDirectory()) throw new AttachmentsRefused(`${path} must be a real directory`);
  };
  const root = await lstat(join(runDir, PLANS_ROOT)).catch(() => null);
  if (!root?.isDirectory()) throw new AttachmentsRefused(`${join(runDir, PLANS_ROOT)} must be a real directory`);
  await folder(join(runDir, ATTACHMENTS_DIR));
  const writes = [];
  for (const { file, bytes } of files) {
    const [id, name] = file.path.slice(ATTACHMENTS_DIR.length + 1).split("/") as [string, string];
    const dir = join(runDir, ATTACHMENTS_DIR, id);
    await folder(dir);
    writes.push({ dir, name, base64: Buffer.from(bytes).toString("base64") });
  }
  await writeAnchored(writes);
}

/** Runs `ANCHORED_WRITE` on these files: each `dir` must be the real path of the folder it names. */
export async function writeAnchored(writes: { dir: string; name: string; base64: string }[]): Promise<void> {
  // No environment: the child needs none, and gets no `NODE_OPTIONS` or secret of the runner's.
  const child = spawn(process.execPath, ["-e", ANCHORED_WRITE], { stdio: ["pipe", "ignore", "ignore"], env: {} });
  const code = new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
  child.stdin.end(JSON.stringify(writes));
  const exit = await code;
  if (exit === 3) throw new AttachmentsRefused("an attachments folder was moved while its files were written");
  if (exit !== 0) throw new AttachmentsRefused("the files couldn't be written");
}

/**
 * Fetches and writes a message's files: undefined once they are all in place, else the line the
 * runner adds to the message so the agent knows (in English, with the reason only).
 */
export async function copyAttachments(
  runDir: string,
  files: SessionFile[],
  from: { server: string; token: string; sessionId?: string } | undefined,
  stopped: () => boolean = () => false,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const note = (which: string, reason: string) => `(The runner couldn't copy ${which} into your working folder: ${reason}. Tell the person.)`;
  if (!from) return note("the attached files", "this runner has no way to fetch files from Dispand");
  if (files.some((f) => !SessionFile.safeParse(f).success)) return note("the attached files", "a file has a path a session may not get");
  // One file at a time: at most one file's bytes in memory. Each is tried, until its session is stopped: one that fails keeps no other from the folder.
  const failed: string[] = [];
  for (const file of files) {
    if (stopped() || signal?.aborted) break;
    try {
      await writeAttachments(runDir, [{ file, bytes: await fetchAttachment(from.server, from.token, file.attachmentId, signal, from.sessionId) }]);
    } catch (err) {
      failed.push(`${file.path} (${err instanceof AttachmentsRefused ? err.message : `error ${(err as NodeJS.ErrnoException).code ?? "writing it"}`})`);
    }
  }
  return failed.length ? note(failed.length === files.length ? "the attached files" : "some of the attached files", failed.join("; ")) : undefined;
}

/**
 * Reads the file at `parts` under `dir` (a real path) to its stdout, reached as `ANCHORED_WRITE` writes: the process
 * `chdir`s down one folder at a time and checks its real working folder (`getcwd`) at each, so a link anywhere on the way
 * is refused, and a folder swapped later changes nothing; then it opens the bare name with `O_NOFOLLOW` (and
 * `O_NONBLOCK`, so a FIFO can't hold it) and checks the open file itself: a regular file of one link, within `max` bytes.
 * Exits 2 when nothing is there, 3 on a link, 4 on anything but a regular file of one link, 5 past `max`.
 */
const ANCHORED_READ = `
const fs = require("node:fs");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c)).on("end", () => {
  const { dir, parts, max } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const name = parts.pop();
  let at = dir;
  process.chdir(dir);
  for (const part of [null, ...parts]) {
    if (part !== null) {
      try {
        process.chdir(part);
      } catch (err) {
        process.exit(err.code === "ENOENT" ? 2 : 4);
      }
      at = at === "/" ? "/" + part : at + "/" + part;
    }
    if (process.cwd() !== at) process.exit(3);
  }
  let fd;
  try {
    fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    process.exit(err.code === "ENOENT" ? 2 : err.code === "ELOOP" ? 3 : 4);
  }
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1) process.exit(4);
  if (stat.size > max) process.exit(5);
  const bytes = Buffer.alloc(max + 1);
  let size = 0;
  for (let n; (n = fs.readSync(fd, bytes, size, bytes.length - size, null)) > 0; ) size += n;
  if (size > max) process.exit(5);
  process.stdout.write(bytes.subarray(0, size), () => process.exit(0));
});`;

const READ_REFUSED: Record<number, string> = {
  2: "there is no file at that path in your working folder",
  3: "that path goes through a link, which the runner doesn't follow",
  4: "that path isn't a regular file",
  5: "the file is larger than 10 MiB",
};

/** The bytes of the file at `path` in the run folder `runDir` (a real path), read anchored (`ANCHORED_READ`); refused with the reason otherwise. */
export async function readRunFile(runDir: string, path: string): Promise<Buffer> {
  if (!RunFilePath.safeParse(path).success) throw new AttachmentsRefused("that path isn't a plain path inside your working folder");
  // No environment: the child needs none, and gets no `NODE_OPTIONS` or secret of the runner's.
  const child = spawn(process.execPath, ["-e", ANCHORED_READ], { stdio: ["pipe", "pipe", "ignore"], env: {} });
  const chunks: Buffer[] = [];
  let size = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size <= MAX_FILE_BYTES) chunks.push(chunk);
  });
  const code = new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
  child.stdin.end(JSON.stringify({ dir: runDir, parts: path.split("/"), max: MAX_FILE_BYTES }));
  const exit = await code;
  if (exit !== 0 || size > MAX_FILE_BYTES) throw new AttachmentsRefused(READ_REFUSED[exit ?? 0] ?? "the runner couldn't read the file");
  return Buffer.concat(chunks);
}

/** Uploads a `files.send`'s file to Dispand, for that request: refused with the reason when Dispand doesn't take it. */
export async function uploadRunFile(server: string, token: string, requestId: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
  const url = new URL(`${RUNNER_FILES_PATH}/${encodeURIComponent(requestId)}`, server);
  let res: Response;
  try {
    // the server is the Dispand address in the runner's own config, the path's id encoded (a Semgrep SSRF false positive)
    // nosemgrep
    res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
      body: bytes,
      redirect: "error",
      signal: signal ? AbortSignal.any([AbortSignal.timeout(FETCH_TIMEOUT_MS), signal]) : AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new AttachmentsRefused("Dispand couldn't be reached");
  }
  await res.body?.cancel();
  if (res.status !== 204) throw new AttachmentsRefused(`Dispand didn't take the file (${res.status})`);
}
