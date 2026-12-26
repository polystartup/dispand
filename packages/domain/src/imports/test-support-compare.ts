import { createHash } from "node:crypto";
import type { MemoryArchive } from "../archive/entries.ts";
import { GONE, isObject, type Kind, KINDS, kindOf } from "../archive/format.ts";
import { readModel } from "../archive/test-fixture.ts";
import { all } from "../archive/test-support.ts";

/** JSON as what it says: the database keeps no order of its keys. */
function parsed(text: string): unknown {
  try {
    return { json: JSON.parse(text) as unknown };
  } catch {
    return { text: ` ${text}` };
  }
}
type Item = { id: string } & Record<string, unknown>;
export type Contents = Partial<Record<Kind, Item[]>>;

/** Everything an archive holds, but the bytes of its files, which their records have the digest of. */
export async function contentsOf(archive: MemoryArchive): Promise<Contents> {
  const model = await readModel(archive);
  const found: Contents = {};
  for (const kind of KINDS)
    if (kind === "files") {
      found.files = [];
      for (const { bytes, ...file } of await all(model.files)) {
        const digest = createHash("sha256")
          .update(Buffer.concat(await all(bytes)))
          .digest("hex");
        found.files.push({ ...file, digest });
      }
    } else if (kind !== "texts") found[kind] = (await all(model[kind] as AsyncIterable<Item>)).map((item) => structuredClone(item));
  return found;
}

/**
 * Each kind's records as texts that say the same of the same thing, whatever its id is and wherever it comes in the file: an id is replaced by
 * what it names, again and again, until every thing says all it leads to. Lists of ids have no order.
 */
export function said(contents: Contents, rounds = 6): Partial<Record<Kind, string[]>> {
  const items = Object.entries(contents).flatMap(([kind, list]) => list.map((item) => ({ kind: kind as Kind, item })));
  let names = new Map(items.map(({ kind, item }) => [item.id, kind as string]));
  const id = (text: string) => (GONE.test(text) ? "gone" : kindOf(text) ? names.get(text) : undefined);
  const say = (value: unknown): unknown => {
    if (typeof value === "string" && /^[{[]/.test(value) && !value.startsWith("{{")) return say(parsed(value));
    if (typeof value === "string") return id(value) ?? value.replaceAll(/\{\{dispand:(\w+)\}\}/g, (mark, of: string) => `{{${names.get(of) ?? mark}}}`);
    if (Array.isArray(value)) {
      const list = value.map(say);
      return value.length > 0 && value.every((v) => typeof v === "string" && id(v)) ? list.toSorted() : list;
    }
    if (!isObject(value)) return value;
    return Object.fromEntries(
      Object.entries(value)
        .map(([key, v]) => [id(key) ?? key, say(v)] as const)
        .toSorted(([a], [b]) => (a < b ? -1 : 1)),
    );
  };
  const texts = () => items.map(({ kind, item }) => ({ kind, id: item.id, text: JSON.stringify({ ...(say(item) as object), id: "" }) }));
  for (let round = 0; round < rounds; round++)
    names = new Map(texts().map(({ kind, id: of, text }) => [of, `${kind}:${createHash("sha256").update(text).digest("hex").slice(0, 12)}`]));
  const found: Partial<Record<Kind, string[]>> = {};
  for (const { kind, text } of texts()) (found[kind] ??= []).push(text);
  for (const list of Object.values(found)) list.sort();
  return found;
}
