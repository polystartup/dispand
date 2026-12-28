import { createHash } from "node:crypto";
import { expect } from "vitest";
import { english, type Message } from "../messages/index.ts";
import type { MemoryArchive } from "./entries.ts";
import { type Kind, recordsEntry } from "./format.ts";
import { readArchive } from "./read.ts";

/** A stream that can be read again, as the writer does. */
export const each = <T>(items: T[]): AsyncIterable<T> => ({
  async *[Symbol.asyncIterator]() {
    yield* items;
  },
});

export async function all<T>(items: AsyncIterable<T>): Promise<T[]> {
  const found: T[] = [];
  for await (const item of items) found.push(item);
  return found;
}

export const encode = (text: string) => new TextEncoder().encode(text);
export const decode = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);

export type Manifest = { format: number; counts: Record<string, number>; choices: number; entries: { name: string; size: number; sha256: string }[] };
export const manifestOf = (archive: MemoryArchive) => JSON.parse(decode(archive.bytes.get("manifest.json"))) as Manifest;
export function editManifest(archive: MemoryArchive, edit: (manifest: Manifest) => void) {
  const manifest = manifestOf(archive);
  edit(manifest);
  archive.bytes.set("manifest.json", encode(JSON.stringify(manifest)));
}

/** The text with the first line of the record `id` replaced by what `change` makes of it. */
export function onLine(text: string, id: string, change: (line: string) => string) {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => line.startsWith(`{"id":"${id}",`));
  if (at >= 0) lines[at] = change(lines[at]!);
  return lines.join("\n");
}

/** Changes an entry's text and makes the manifest agree with it, as someone building a hostile archive would. */
export function forge(archive: MemoryArchive, name: string, edit: (text: string) => string) {
  const bytes = encode(edit(decode(archive.bytes.get(name))));
  archive.bytes.set(name, bytes);
  const sum = { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const [folder, id] = name.split("/");
  if (folder === "files" || folder === "texts")
    return forge(archive, `workspace/${folder}.jsonl`, (text) => onLine(text, id!, (line) => JSON.stringify({ ...(JSON.parse(line) as object), ...sum })));
  editManifest(archive, (m) => {
    Object.assign(
      m.entries.find((e) => e.name === name)!,
      sum,
    );
    const kind = /^\w+\/(\w+)\.jsonl$/.exec(name)?.[1];
    if (kind) m.counts[kind] = decode(bytes).split("\n").length - 1;
  });
}
/** Changes one record, found by its id, in a kind's entry. */
export const forgeRecord = (
  archive: MemoryArchive,
  kind: Kind,
  id: string,
  edit: (record: Record<string, unknown> & { cells: Record<string, unknown> }) => void,
) =>
  forge(archive, recordsEntry(kind), (text) =>
    onLine(text, id, (line) => {
      const record = JSON.parse(line) as Parameters<typeof edit>[0];
      edit(record);
      return JSON.stringify(record);
    }),
  );

export async function problems(archive: MemoryArchive): Promise<Message[]> {
  const read = await readArchive(archive);
  if (read.ok) throw new Error("the archive was accepted");
  // Every problem renders with all its values.
  for (const p of read.problems) expect(english(p.key, p.values)).not.toMatch(/undefined|{{|“”/);
  return read.problems;
}
