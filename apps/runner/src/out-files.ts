// The files a plugin's server returns by link (`mcp-proxy.ts`): in a Job's session, a `resource_link` part whose URI is a
// file directly in the plugin's outbox (`PLUGIN_OUT`, mounted writable into its worker, `serveInWorker`) is read by the
// proxy and kept as a Job file, as an image or an embedded resource is, then removed. Only a regular file directly in
// the outbox, claimed under a name of the proxy's (a rename moves a link, never what it points to) and opened without
// following a link: the outbox is a folder the supervisor made, whose place the server can't change. Any other link
// goes through as the server gave it.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_FILE_BYTES, MAX_RESULT_FILES } from "@dispand/runner-protocol";

/** A linked file read for the Job: its name, its bytes in base64, and the claimed copy to remove once handed on. */
export type LinkedFile = { name: string; base64: string; path: string };

/** The most one result's linked files may hold together: the proxy reads them in memory, outside the plugin's worker. */
export const MAX_LINKED_BYTES = 64 * 1024 * 1024;

/** The path a `resource_link` part names directly in `outbox`, or null. */
function outboxPath(part: unknown, outbox: string): string | null {
  if (typeof part !== "object" || part === null) return null;
  const { type, uri } = part as Record<string, unknown>;
  if (type !== "resource_link" || typeof uri !== "string" || !uri.startsWith("file://")) return null;
  try {
    const path = fileURLToPath(uri);
    return dirname(path) === outbox && !basename(path).startsWith(".taken-") ? path : null;
  } catch {
    return null;
  }
}

/** Claims and reads one linked file, at most `max` bytes (one more says it is larger); null when it can't be. */
async function claim(path: string, outbox: string, max: number): Promise<{ bytes: Buffer; path: string } | null> {
  // Only a regular file is claimed; a link or a folder stays as it is. What is opened is checked again below.
  if (
    !(await lstat(path).then(
      (st) => st.isFile(),
      () => false,
    ))
  )
    return null;
  const taken = join(outbox, `.taken-${randomUUID()}`);
  if (
    !(await rename(path, taken).then(
      () => true,
      () => false,
    ))
  )
    return null;
  const file = await open(taken, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) return (await rm(taken, { force: true }).catch(() => undefined), null);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return (await rm(taken, { force: true }).catch(() => undefined), null);
    const bytes = Buffer.alloc(Math.min(stat.size, max) + 1);
    let size = 0;
    for (let n = -1; n !== 0 && size < bytes.length; size += n) n = (await file.read(bytes, size, bytes.length - size)).bytesRead;
    return { bytes: bytes.subarray(0, size), path: taken };
  } catch {
    await rm(taken, { force: true }).catch(() => undefined);
    return null;
  } finally {
    await file.close().catch(() => undefined);
  }
}

/**
 * The files a result's parts link to in `outbox`, one per part (null for a part that isn't one, or a file that can't
 * be read), read one after the other; or why none is kept, before any is read when there are too many.
 * `embedded`: how many files the result carries otherwise, which count toward its limit.
 */
export async function linkedFiles(
  content: unknown[],
  outbox: string,
  embedded: number,
): Promise<{ files: (LinkedFile | null)[]; refused?: undefined } | { refused: string; files: (LinkedFile | null)[]; links: boolean[] }> {
  const paths = content.map((part) => outboxPath(part, outbox));
  const count = paths.filter((p) => p !== null).length + embedded;
  const none = content.map(() => null);
  // Refused, its links go too: a link to a file that was never kept, or was removed, would mislead.
  const links = paths.map((p) => p !== null);
  if (count > MAX_RESULT_FILES)
    return { refused: `None of the ${count} files in this result were kept: a result keeps at most ${MAX_RESULT_FILES}.`, files: none, links };
  const files: (LinkedFile | null)[] = [];
  let total = 0;
  for (const [i, path] of paths.entries()) {
    const got = path ? await claim(path, outbox, Math.min(MAX_FILE_BYTES, MAX_LINKED_BYTES - total)) : null;
    if (!got) {
      files.push(null);
      continue;
    }
    total += got.bytes.length;
    const named = (content[i] as { name?: unknown }).name;
    files.push({ name: typeof named === "string" && named.trim() ? named.trim() : basename(path!), base64: got.bytes.toString("base64"), path: got.path });
    // Past a limit: the result is refused whole (`resultRefusal`, or the total), and nothing more is read.
    if (got.bytes.length > MAX_FILE_BYTES) break;
    if (total > MAX_LINKED_BYTES) {
      await removeLinked(files.filter((f) => f !== null));
      return {
        refused: "None of the files in this result were kept: together they pass 64 MiB, the most a result's linked files may hold.",
        files: none,
        links,
      };
    }
  }
  while (files.length < content.length) files.push(null);
  return { files };
}

/** Removes claimed files once handed on, kept or refused: the outbox holds only what is still to come. */
export async function removeLinked(files: LinkedFile[]): Promise<void> {
  await Promise.all(files.map((f) => rm(f.path, { force: true }).catch(() => undefined)));
}
