import { ORPCError } from "@orpc/server";
import { and, eq, isNotNull, isNull, notInArray, or } from "drizzle-orm";
import type { Kind } from "../archive/format.ts";
import type { FileStore } from "../data/file-store.ts";
import type { Db, Tx } from "../db/client.ts";
import { heldRecords } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { logError } from "../log.ts";
import { message } from "../messages/index.ts";
import { pastContentPeriod, pastPersonPeriod } from "../retention/period.ts";
import { secretAad } from "../secrets.ts";
import { meter } from "../telemetry/index.ts";
import type { Ground, Person } from "./ground.ts";
import type { Rows } from "./rows.ts";

// What an import keeps for someone it invites (`held_records`), until they accept with the address the archive gives them (`join.ts`). No
// procedure reads what is private in it: only the name of whoever a trigger waits for (`waitsFor`).
//
// - Something private: the archive's record, whole, with this install's ids. A file's row is an attachment nobody can open. Their profile and
//   how they signed in are only for the next export (`exports/held.ts`): accepting uses neither. A way to sign in is sealed (`recordSealed`).
// - What isn't private, and has no content:
//   `person`: someone the archive names, by the id that stands for them meanwhile; `userId` in its record once they accepted.
//   `authored`: `{ kind, at, ids, by }`, the new ids of what they made, whose `at` names `by` until then: whoever loaded the archive, or nobody.
//   `named`: `{ table, ids }`, the rows that name them where no key does.
//   `off`: a trigger that starts by itself, or a workflow's schedule, that waits for them, with whether it was on. A chat or a button waits for nobody.

/** The kinds that aren't an archive's. */
const APART = ["person", "authored", "named", "off"] as const;
export type Apart = { person: { userId?: string }; authored: Authored; named: { table: string; ids: string[] }; off: { enabled: boolean } };
export type Authored = { kind: Kind; at: string; ids: string[]; by: string | null };
/** What a held way to sign in is sealed for. */
export const signInAad = (id: string) => secretAad("held_records", id, "record");
/** The ids one row of `authored` or `named` has at most. */
const MOST_IDS = 500;

export class Holder {
  readonly #rows: Rows;
  readonly #workspaceId: string;
  readonly #now: Date;
  readonly #lists = new Map<string, { person: Person; kind: "authored" | "named"; of: object; ids: string[] }>();
  constructor(rows: Rows, workspaceId: string, now: Date) {
    this.#rows = rows;
    this.#workspaceId = workspaceId;
    this.#now = now;
  }

  async #hold(
    person: Person,
    row: { kind: string; record: Record<string, unknown>; recordSealed?: string; recordId?: string; conversationId?: string; since?: Date },
  ): Promise<void> {
    await this.#rows.add(heldRecords, {
      ...{ id: newId("held"), workspaceId: this.#workspaceId, personId: person.userId, email: person.email, name: person.name },
      ...{ since: this.#now, ...row },
    });
  }

  /** Keeps who someone is, for what names them. */
  person = (person: Person): Promise<void> => this.#hold(person, { kind: "person", record: {} });

  /** Keeps a record for the person it is private to. `made`: with its new ids. `recordSealed`: the same, sealed, which is then kept instead. */
  async keep(
    kind: Kind,
    made: Record<string, unknown>,
    { person, conversationId, ended }: NonNullable<ReturnType<Ground["holds"]>>,
    idOf: (id: string) => string = (id) => id,
    recordSealed?: string,
  ): Promise<void> {
    await this.#hold(person, {
      ...{ kind, record: recordSealed ? {} : made, recordId: made.id as string, ...(recordSealed && { recordSealed }) },
      // One still going ends now, as nothing of it goes on here.
      ...(conversationId && { conversationId: idOf(conversationId), since: Number.isFinite(ended) ? new Date(ended!) : this.#now }),
    });
  }

  /** Keeps that a trigger, or a workflow's schedule, waits for its person, and whether it was on. */
  off = (person: Person, id: string, enabled: boolean): Promise<void> => this.#hold(person, { kind: "off", recordId: id, record: { enabled } });

  /** Keeps that someone made a thing, whose key can't name them: `by` is there instead. */
  authored = (person: Person, kind: Kind, at: string, id: string, by: string | null): Promise<void> => this.#list(person, "authored", { kind, at, by }, id);
  /** Keeps that a row names someone where no key does. */
  named = (person: Person, table: string, id: string): Promise<void> => this.#list(person, "named", { table }, id);

  async #list(person: Person, kind: "authored" | "named", of: object, id: string): Promise<void> {
    const key = JSON.stringify([person.id, kind, of]);
    const list = this.#lists.get(key) ?? { person, kind, of, ids: [] };
    this.#lists.set(key, list);
    list.ids.push(id);
    if (list.ids.length < MOST_IDS) return;
    this.#lists.delete(key);
    await this.#hold(person, { kind, record: { ...of, ids: list.ids } });
  }
  async end(): Promise<void> {
    for (const { person, kind, of, ids } of this.#lists.values()) await this.#hold(person, { kind, record: { ...of, ids } });
    this.#lists.clear();
  }
}

const waiting = (id: string) => and(eq(heldRecords.recordId, id), eq(heldRecords.kind, "off"));

/** Whom a trigger, or a workflow's schedule, waits for, by the name the archive gives them; null for none. */
export async function waitsFor(db: Db | Tx, id: string): Promise<string | null> {
  const [row] = await db.select({ name: heldRecords.name }).from(heldRecords).where(waiting(id)).limit(1);
  return row?.name ?? null;
}
/** It is no longer theirs to wait for: taken over, or deleted. */
export const stopWaiting = (tx: Tx, id: string) => tx.delete(heldRecords).where(waiting(id));

/** Refuses what a save asks of a trigger or a schedule that waits for its person, unless it takes it over. The caller holds its row. */
export async function checkWaiting(
  tx: Tx,
  id: string,
  { enabled, takeOver, workspaceKey }: { enabled?: boolean | undefined; takeOver?: boolean | undefined; workspaceKey?: boolean | undefined },
): Promise<void> {
  const person = await waitsFor(tx, id);
  if (person === null) return;
  if (takeOver) await stopWaiting(tx, id);
  // Their subscription is theirs alone to put it on.
  else if (enabled || workspaceKey === false) throw new ORPCError("CONFLICT", message("triggers.waitsFor", { person }));
}

/** A file whose bytes were copied to the place of its new owner, from its old one's. */
export type Moved = { id: string; from: string; to: string };

/** Runs `work`, which copies files to their new owner's place: once it is done the old ones go, or the copies if it fails. */
export async function movingFiles<T>(files: FileStore, work: (moved: Moved[]) => Promise<T>): Promise<T> {
  const moved: Moved[] = [];
  const remove = (of: "from" | "to") =>
    Promise.all(moved.map((m) => files.delete(m[of], m.id))).catch((err: unknown) => logError("files given back not removed from their old place", err));
  try {
    const done = await work(moved);
    await remove("from");
    return done;
  } catch (err) {
    await remove("to");
    throw err;
  }
}

/** What is past its time: read of ids, kinds and times alone. */
export const heldDue = (now: Date) => {
  const { since, workspaceId, conversationId, kind } = heldRecords;
  return or(
    and(isNotNull(conversationId), pastContentPeriod(since, workspaceId, now)),
    // As those of a person the organization deleted. What isn't private holds no content, and stays with the workspace.
    and(isNull(conversationId), notInArray(kind, [...APART]), pastPersonPeriod(since, workspaceId, now)),
  );
};
/**
 * Deletes what is held past the organization's retention: a private conversation its content's, from when it ended, and anything else private
 * that of a deleted person's, from the import. A file's row goes with the next attachment sweep.
 */
export async function removeHeld(db: Db | Tx, now: Date): Promise<number> {
  const gone = await db.delete(heldRecords).where(heldDue(now)).returning({ id: heldRecords.id });
  if (gone.length > 0) meter("retention").counter("dispand.retention.removed").add(gone.length, { "dispand.retention.kind": "held" });
  return gone.length;
}
