import { type Message, say } from "../messages/index.ts";
import { oneLine } from "../text.ts";
import { holdsSecrets, isObject, type Kind } from "./format.ts";

/**
 * A value the writer changed, for the workspace's owner to see before they confirm an export: of which record, by its id in the
 * archive and its name when it has one, where in it, and what is there now: null once it is left out, or changed to what is
 * too much to show. `say` says it in words. It never holds what was there, nor a value of a secret.
 */
export type Repair = { kind: Kind; id: string; name: string | null; at: string; change: "changed" | "removed" | "unopened"; now: string | null; say: Message };

/** Where two values differ, and what the second has there. */
function* differences(before: unknown, after: unknown, at: string): Generator<{ at: string; now: unknown }> {
  if (Object.is(before, after)) return;
  // Whole, in an entry of its own (`LONG`).
  if (typeof before === "string" && isObject(after) && "textId" in after) return;
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    for (const [i, item] of before.entries()) yield* differences(item, after[i], `${at}.${i}`);
  } else if (isObject(before) && isObject(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) yield* differences(before[key], after[key], at === "" ? key : `${at}.${key}`);
  } else yield { at, now: Array.isArray(before) && Array.isArray(after) && after.length < before.length ? undefined : after };
}

/** What a person calls a record: undefined for one that has no name. */
const nameOf = (record: Record<string, unknown>) =>
  [record.name, record.title, record.component, record.key].find((name): name is string => typeof name === "string" && name.trim() !== "");

/**
 * What a browser's subscription needs in an archive without the key pair it was made with, as one of an install shared by several
 * organizations is: it gets nothing until its person turns notifications on again.
 */
export const turnOnAgain = ({ id }: { id: string }): Repair => ({
  ...{ kind: "pushSubscriptions", id, name: null, at: "keys", change: "removed", now: null },
  say: say("archive.repair.notifications", { item: id }),
});

/** The most changes one plan lists; the rest is a count. */
const MAX_REPAIRS = 1000;
/** What a writer changed: the first, and how many more, as a workspace may need one in each of its records. */
export class Repairs {
  readonly listed: Repair[] = [];
  more = 0;
  add(repairs: Iterable<Repair>): void {
    for (const repair of repairs)
      if (this.listed.length < MAX_REPAIRS) this.listed.push(repair);
      else this.more++;
  }
}

/** A secret of `record` that its install can no longer open, as after a lost key: it isn't in the archive, and is entered again. */
export function unopened(kind: Kind, record: { id: string; name: string | null }, at: string): Repair {
  const name = record.name === null ? null : oneLine(record.name);
  const now = null;
  return { ...{ kind, id: record.id, name, at, change: "unopened", now }, say: say("archive.repair.unopened", { item: name ?? record.id, at: oneLine(at) }) };
}

/** Every value of a record that isn't as it was given: whatever changes it, none goes unsaid. `name`: what to call one with no name of its own. */
export function* repairsOf(kind: Kind, before: object, after: { id: string }, name?: string): Generator<Repair> {
  const { id } = after;
  const named = nameOf(before as Record<string, unknown>) ?? name;
  for (const { at, now } of differences(before, after, "")) {
    const removed = now === undefined || now === null;
    const scalar = typeof now === "string" || typeof now === "number" || typeof now === "boolean";
    const shown = holdsSecrets(kind) || !scalar ? null : oneLine(String(now));
    const item = named === undefined ? id : oneLine(named);
    const values = { item, at: oneLine(at) };
    yield {
      ...{ kind, id, name: named === undefined ? null : oneLine(named), at, change: removed ? "removed" : "changed", now: shown },
      say: removed
        ? say("archive.repair.removed", values)
        : shown === null
          ? say("archive.repair.changed", values)
          : say("archive.repair.now", { ...values, now: shown }),
    };
  }
}
