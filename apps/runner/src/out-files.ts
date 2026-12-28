// The files a plugin's server returns by link (`mcp-proxy.ts`): in a Job's session, a `resource_link` part whose URI is a
// file directly in the plugin's outbox (`PLUGIN_OUT`, mounted writable into its worker, `serveInWorker`) is read by the
// proxy and kept as a Job file, as an image or an embedded resource is, then removed. Only a regular file directly in
// the outbox, opened without following a link: the outbox is a folder the supervisor made, whose place the server
// can't change, and a link or a folder in it leads nowhere. Any other link goes through as the server gave it.
import { constants } from "node:fs";
import { open, rm } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_FILE_BYTES } from "@dispand/runner-protocol";

/** A linked file read for the Job: its name, its bytes in base64, and where to remove it from once handed on. */
export type LinkedFile = { name: string; base64: string; path: string };

/** The file a `resource_link` part names in `outbox`, read; null for any other part, or a file that can't be read. */
export async function linkedFile(part: unknown, outbox: string): Promise<LinkedFile | null> {
  if (typeof part !== "object" || part === null) return null;
  const { type, uri, name } = part as Record<string, unknown>;
  if (type !== "resource_link" || typeof uri !== "string" || !uri.startsWith("file://")) return null;
  let path: string;
  try {
    path = fileURLToPath(uri);
  } catch {
    return null;
  }
  if (dirname(path) !== outbox) return null;
  // No link followed, and no wait on a pipe: a regular file only.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) return null;
  try {
    if (!(await file.stat()).isFile()) return null;
    // One byte past the limit at most: enough for the result's limit to refuse it whole (`resultRefusal`).
    const bytes = Buffer.alloc(MAX_FILE_BYTES + 1);
    let size = 0;
    for (let n = -1; n !== 0 && size < bytes.length; size += n) n = (await file.read(bytes, size, bytes.length - size)).bytesRead;
    const shown = typeof name === "string" && name.trim() ? name.trim() : basename(path);
    return { name: shown, base64: bytes.subarray(0, size).toString("base64"), path };
  } finally {
    await file.close();
  }
}

/** Removes linked files once handed on, kept or refused: the outbox holds only what is still to come. */
export async function removeLinked(files: LinkedFile[]): Promise<void> {
  await Promise.all(files.map((f) => rm(f.path, { force: true }).catch(() => undefined)));
}
