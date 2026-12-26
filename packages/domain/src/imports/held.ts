import { and, isNotNull, isNull, ne, or } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { heldRecords } from "../db/schema.ts";
import type { Kind } from "../archive/format.ts";
import { newId } from "../ids.ts";
import { pastContentPeriod, pastPersonPeriod } from "../retention/period.ts";
import { meter } from "../telemetry/index.ts";
import type { Ground, Person } from "./ground.ts";
import type { Rows } from "./rows.ts";

// What an import keeps for someone who has no account here yet (`held_records`), until they join with the address the archive gives them. No
// procedure reads it: the part that gives it back finds it by its workspace and address, and by `person_id` the places of the
// workspace's JSON that name them meanwhile.
//
// - Something private: the archive's record, whole, with this install's ids. A file's row is an attachment nobody can open.
// - `authored`: `{ kind, at, ids }`, the new ids of what they made, whose `at` names whoever loaded the archive until then.

const AUTHORED = "authored";
/** The ids one row of `authored` has at most. */
const MOST_IDS = 500;

export class Holder {
  readonly #rows: Rows;
  readonly #ground: Ground;
  readonly #workspaceId: string;
  readonly #now: Date;
  readonly #authored = new Map<string, { person: Person; kind: Kind; at: string; ids: string[] }>();
  constructor(rows: Rows, ground: Ground, workspaceId: string, now: Date) {
    this.#rows = rows;
    this.#ground = ground;
    this.#workspaceId = workspaceId;
    this.#now = now;
  }

  async #hold(person: Person, row: { kind: string; record: Record<string, unknown>; recordId?: string; conversationId?: string; since?: Date }): Promise<void> {
    await this.#rows.add(heldRecords, {
      ...{ id: newId("held"), workspaceId: this.#workspaceId, personId: person.userId, email: person.email, name: person.name },
      ...{ since: this.#now, ...row },
    });
  }

  /** Keeps a record for the person it is private to. `made`: with its new ids. */
  async keep(kind: Kind, made: Record<string, unknown>, { person, conversationId, ended }: NonNullable<ReturnType<Ground["holds"]>>): Promise<void> {
    await this.#hold(person, {
      ...{ kind, record: made, recordId: made.id as string },
      // One still going ends now, as nothing of it goes on here.
      ...(conversationId && { conversationId: this.#ground.map.of(conversationId), since: Number.isFinite(ended) ? new Date(ended!) : this.#now }),
    });
  }

  /** Keeps that someone made a thing, whose key can't name them. */
  async authored(person: Person, kind: Kind, at: string, id: string): Promise<void> {
    const key = `${person.id} ${kind} ${at}`;
    const of = this.#authored.get(key) ?? { person, kind, at, ids: [] };
    this.#authored.set(key, of);
    of.ids.push(id);
    if (of.ids.length < MOST_IDS) return;
    this.#authored.delete(key);
    await this.#hold(person, { kind: AUTHORED, record: { kind, at, ids: of.ids } });
  }
  async end(): Promise<void> {
    for (const { person, kind, at, ids } of this.#authored.values()) await this.#hold(person, { kind: AUTHORED, record: { kind, at, ids } });
    this.#authored.clear();
  }
}

/** What is past its time: read of ids, kinds and times alone. */
export const heldDue = (now: Date) => {
  const { since, workspaceId, conversationId, kind } = heldRecords;
  return or(
    and(isNotNull(conversationId), pastContentPeriod(since, workspaceId, now)),
    // As those of a person the organization deleted. Who made what holds no content, and stays with the workspace.
    and(isNull(conversationId), ne(kind, AUTHORED), pastPersonPeriod(since, workspaceId, now)),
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
