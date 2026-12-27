import { and, asc, count, desc, eq, exists, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, memories, memoryRevisions, tables } from "../db/schema.ts";
import { recordAudit } from "../audit/record.ts";
import { lockAgents } from "../engine/step-rows.ts";
import { newId } from "../ids.ts";
import { openAgent, type TriggerReader } from "../triggers/access.ts";
import { meter, tracer } from "../telemetry/index.ts";
import {
  MAX_MEMORY_ENTRIES,
  MEMORY_TYPE_LABELS,
  MEMORY_TYPES,
  type MemoryAuthor,
  ENTRY_VALUES,
  MemoryEntryInput,
  type MemoryEntryFields,
  type MemoryScope,
} from "./model.ts";
import { english, type Message, type MessageKey, type MessageValues, say } from "../messages/index.ts";

// The one way memory is written: the workspace's procedures and the agents' tools both
// go through these functions. Writes to one scope are serialized (a transaction lock per scope),
// so the cap holds and every write keeps its revision. The index is never stored: it is made from
// the entries when read, so two Jobs adding facts never rewrite the same row.

export type MemoryEntry = typeof memories.$inferSelect;
export type MemoryRevision = typeof memoryRevisions.$inferSelect;

/** Why a write was refused, in words a person or an agent can act on (`error`, English) and as a message for a person (`say`); `NOT_FOUND` when its target isn't the owner's. */
export type Refusal = { error: string; say?: Message };
const refuse = (key: MessageKey, values?: MessageValues): Refusal => ({ error: english(key, values), say: say(key, values) });
export const NOT_FOUND = "Not found";

const traces = tracer("memory");
const writes = meter("memory").counter("dispand.memory.writes", { description: "Memory writes, by scope, operation and result" });

// Revert, restore and accept are a person's (the owner's procedures only).
const USER: MemoryAuthor = { type: "user" };

type Op = "add" | "update" | "remove" | "accept" | "revert" | "restore";

/** A write in a `memory.write` span and counted: its scope, operation and result only, never a path, a name or a body. */
function recorded<T extends { id: string } | Refusal>(scope: MemoryScope["scope"], op: Op, write: (setOp: (op: Op) => void) => Promise<T>): Promise<T> {
  return traces.startActiveSpan("memory.write", async (span) => {
    let result = "error";
    try {
      const done = await write((o) => (op = o));
      result = "error" in done ? (done.error === NOT_FOUND ? "not-found" : "refused") : "ok";
      return done;
    } finally {
      const attributes = { "dispand.memory.scope": scope, "dispand.memory.op": op, "dispand.result": result };
      span.setAttributes(attributes);
      span.end();
      writes.add(1, attributes);
    }
  });
}

/** A write refused before it reaches the store (a Job without the scope's target), recorded like any other. */
export function refuseWrite(scope: MemoryScope["scope"], op: "add" | "update" | "remove", error: string): Promise<Refusal> {
  return recorded(scope, op, async () => ({ error }));
}

/** The `memory.written` row of a write, in its transaction: who wrote, the entry and its scope, never its path, name or body. */
function auditWrite(tx: Tx, ownerId: string, workspaceId: string, where: MemoryScope, memoryId: string, operation: Op, by: MemoryAuthor) {
  return recordAudit(tx, {
    workspaceId,
    ownerId,
    actor: by.type === "user" ? { type: "user", userId: ownerId } : { type: "job", runId: by.runId },
    agentId: by.type === "agent" ? by.agentId : null,
    jobId: by.type === "agent" ? by.runId : null,
    action: "memory.written",
    resource: { type: "memory", id: memoryId },
    details: {
      memoryId,
      scope: where.scope,
      operation,
      ...("tableId" in where ? { tableId: where.tableId } : "agentId" in where ? { agentId: where.agentId } : {}),
    },
  });
}

/** The scope's own columns, the others null: what finds its entries, and what a new one is written with. */
const columnsOf = (where: MemoryScope) => ({
  tableId: "tableId" in where ? where.tableId : null,
  agentId: "agentId" in where ? where.agentId : null,
  personId: "personId" in where ? where.personId : null,
});

/** The scope's entries, and no other's: a person's private memory only by naming both of them. */
export function inScope(workspaceId: string, where: MemoryScope) {
  const { tableId, agentId, personId } = columnsOf(where);
  return and(
    eq(memories.workspaceId, workspaceId),
    eq(memories.scope, where.scope),
    tableId === null ? isNull(memories.tableId) : eq(memories.tableId, tableId),
    agentId === null ? isNull(memories.agentId) : eq(memories.agentId, agentId),
    personId === null ? isNull(memories.personId) : eq(memories.personId, personId),
  );
}

/** The entry `id` for `personId`: another person's private one, or one of an agent they may not open, is as if it weren't there, whoever asks and for whatever. */
const reachable = (db: Db | Tx, workspaceId: string, personId: string, id: string) =>
  and(eq(memories.id, id), eq(memories.workspaceId, workspaceId), readableMemory({ db, ownerId: personId }));

/** Whether `reader` may read an entry, as a condition on its row: a person's private memory with an agent, theirs alone; an agent's own, who may open it. */
export const readableMemory = (reader: TriggerReader) =>
  or(
    inArray(memories.scope, ["workspace", "table"]),
    and(eq(memories.scope, "person"), sql`${memories.personId} = ${reader.ownerId}`),
    and(
      eq(memories.scope, "agent"),
      exists(
        reader.db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.id, memories.agentId), openAgent(reader))),
      ),
    ),
  );

function scopeOf(row: MemoryEntry): MemoryScope {
  if (row.scope === "table") return { scope: "table", tableId: row.tableId! };
  if (row.scope === "agent") return { scope: "agent", agentId: row.agentId! };
  if (row.scope === "person") return { scope: "person", personId: row.personId!, agentId: row.agentId! };
  return { scope: "workspace" };
}

/**
 * Holds the agents these memories are of until the write commits, before any scope's lock: one deleted meanwhile is gone, its memory with it, for
 * the reads that follow.
 */
async function holdAgents(tx: Tx, agentIds: (string | null | undefined)[]) {
  const ids = agentIds.filter((id) => typeof id === "string");
  if (ids.length) await lockAgents(tx, inArray(agents.id, ids), "key share");
}

/** Serializes the writes to one scope until the transaction ends. */
async function lockScope(tx: Tx, workspaceId: string, where: MemoryScope) {
  const { tableId, agentId, personId } = columnsOf(where);
  const id = [tableId ?? agentId ?? "", ...(personId === null ? [] : [personId])].join(":");
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dispand:memory:${workspaceId}:${where.scope}:${id}`}))`);
}

/**
 * Whether the scope's table or agent is the workspace's (the workspace's own memory always is) and, for an agent's own memory, `reader` may
 * open that agent. Whose private memory it is, its caller says.
 */
export async function scopeExists(db: Db | Tx, workspaceId: string, where: MemoryScope, reader: Omit<TriggerReader, "db">): Promise<boolean> {
  if (where.scope === "workspace") return true;
  const [found] =
    where.scope === "table"
      ? await db
          .select({ id: tables.id })
          .from(tables)
          .where(and(eq(tables.id, where.tableId), eq(tables.workspaceId, workspaceId)))
      : await db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.id, where.agentId), eq(agents.workspaceId, workspaceId), where.scope === "agent" ? openAgent({ ...reader, db }) : undefined));
  return Boolean(found);
}

/** Refuses a write that would make one more entry live in a full scope. */
async function full(tx: Tx, workspaceId: string, where: MemoryScope): Promise<Refusal | null> {
  const [live] = await tx
    .select({ n: count() })
    .from(memories)
    .where(and(inScope(workspaceId, where), isNull(memories.removedAt)));
  return live && live.n >= MAX_MEMORY_ENTRIES ? refuse("memory.full", { max: MAX_MEMORY_ENTRIES }) : null;
}

/**
 * Makes `fields` the entry's next revision (its first when `row` is null), live or removed. A
 * person's revision needs no acceptance and an agent's isn't accepted yet: either way the
 * acceptance is cleared. `by` is who writes (a revert or a restore keeps the revision's author), audited as `op`.
 */
async function commit(
  tx: Tx,
  {
    ownerId,
    workspaceId,
    where,
    row,
    fields,
    author,
    removed,
    op,
    by = author,
    acceptedAt = null,
  }: {
    ownerId: string;
    workspaceId: string;
    where: MemoryScope;
    row: MemoryEntry | null;
    fields: MemoryEntryFields;
    author: MemoryAuthor;
    removed: boolean;
    op: Op;
    by?: MemoryAuthor;
    /** A copy's: its words are those a person accepted. */
    acceptedAt?: Date | null;
  },
) {
  const now = new Date();
  const state = { ...fields, author, acceptedAt, removedAt: removed ? now : null, updatedAt: now };
  let id: string;
  let revision: number;
  if (row) {
    ({ id } = row);
    revision = row.revision + 1;
    await tx
      .update(memories)
      .set({ ...state, revision })
      .where(eq(memories.id, id));
  } else {
    id = newId("mem");
    revision = 1;
    await tx.insert(memories).values({
      id,
      ownerId,
      workspaceId,
      scope: where.scope,
      ...columnsOf(where),
      revision,
      ...state,
    });
  }
  await tx.insert(memoryRevisions).values({ id: newId("memrev"), memoryId: id, revision, ...fields, removed, author, createdAt: now });
  await auditWrite(tx, ownerId, workspaceId, where, id, op, by);
  return { id };
}

function fieldsOf(r: Pick<MemoryEntry, "path" | "name" | "description" | "type" | "body">): MemoryEntryFields {
  return { path: r.path, name: r.name, description: r.description, type: r.type, body: r.body };
}

/**
 * Writes an entry at its path: `add` refuses a path that has a live entry, `update` one that
 * hasn't, `upsert` does either. A removed entry's path is free: writing there brings it back.
 * With `revision`, the one the writer read, it refuses an entry that changed since.
 * Every refusal is in words, the same for every writer.
 */
export function writeMemory(
  db: Db | Tx,
  {
    ownerId,
    workspaceId,
    where,
    entry,
    author,
    mode,
    revision,
  }: {
    ownerId: string;
    workspaceId: string;
    where: MemoryScope;
    entry: unknown;
    author: MemoryAuthor;
    mode: "add" | "update" | "upsert";
    revision?: number;
  },
): Promise<{ id: string } | Refusal> {
  return recorded(where.scope, mode === "update" ? "update" : "add", async (setOp) => {
    const parsed = MemoryEntryInput.safeParse(entry);
    if (!parsed.success) return refuse(parsed.error.issues[0]!.message as MessageKey, ENTRY_VALUES);
    const fields = parsed.data;
    return db.transaction(async (tx) => {
      await holdAgents(tx, [columnsOf(where).agentId]);
      await lockScope(tx, workspaceId, where);
      if (!(await scopeExists(tx, workspaceId, where, { ownerId }))) return { error: NOT_FOUND };
      const [row] = await tx
        .select()
        .from(memories)
        .where(and(inScope(workspaceId, where), eq(memories.path, fields.path)));
      const live = row && !row.removedAt;
      setOp(live ? "update" : "add");
      if (revision !== undefined && row?.revision !== revision) return refuse("memory.editChanged");
      if (live && mode === "add") return refuse("memory.exists", { path: fields.path });
      if (!live && mode === "update") return refuse("memory.noEntry", { path: fields.path });
      if (!live) {
        const refused = await full(tx, workspaceId, where);
        if (refused) return refused;
      }
      return commit(tx, { ownerId, workspaceId, where, row: row ?? null, fields, author, removed: false, op: live ? "update" : "add" });
    });
  });
}

/** Removes the live entry at `path`, as a revision of its own (it can be restored); false when there is none. */
export async function removeMemory(
  db: Db | Tx,
  ownerId: string,
  workspaceId: string,
  where: MemoryScope,
  path: string,
  author: MemoryAuthor,
): Promise<boolean> {
  const [row] = await db
    .select({ id: memories.id })
    .from(memories)
    .where(and(inScope(workspaceId, where), eq(memories.path, path), isNull(memories.removedAt)));
  if (!row) return false;
  return !("error" in (await removeMemoryById(db, ownerId, workspaceId, row.id, author)));
}

/** The workspace's entry `id` and its scope, under the scope's lock; null when it isn't the workspace's, or is another person's private one. */
async function lockedEntry(tx: Tx, workspaceId: string, personId: string, id: string): Promise<MemoryEntry | null> {
  const [found] = await tx
    .select()
    .from(memories)
    .where(reachable(tx, workspaceId, personId, id));
  if (!found) return null;
  await lockScope(tx, workspaceId, scopeOf(found));
  // Read again under the lock: another write may have landed since.
  const [row] = await tx.select().from(memories).where(eq(memories.id, id));
  return row ?? null;
}

/** `personId`'s write of an entry `id` under its scope's lock, recorded with that scope (`workspace` when they reach no such entry). `to`: where it also writes. */
async function onEntry(
  db: Db | Tx,
  workspaceId: string,
  personId: string,
  id: string,
  op: Op,
  write: (tx: Tx, row: MemoryEntry) => Promise<{ id: string } | Refusal>,
  to?: MemoryScope,
) {
  const [found] = await db
    .select({ scope: memories.scope, agentId: memories.agentId })
    .from(memories)
    .where(reachable(db, workspaceId, personId, id));
  return recorded(found?.scope ?? "workspace", op, () =>
    db.transaction(async (tx) => {
      await holdAgents(tx, [found?.agentId, to && columnsOf(to).agentId]);
      const row = await lockedEntry(tx, workspaceId, personId, id);
      return row ? write(tx, row) : { error: NOT_FOUND };
    }),
  );
}

export function removeMemoryById(db: Db | Tx, ownerId: string, workspaceId: string, id: string, author: MemoryAuthor) {
  return onEntry(db, workspaceId, ownerId, id, "remove", async (tx, row) => {
    if (row.removedAt) return refuse("memory.removed");
    return commit(tx, { ownerId, workspaceId: row.workspaceId, where: scopeOf(row), row, fields: fieldsOf(row), author, removed: true, op: "remove" });
  });
}

/**
 * `personId` moves their private entry, at the `revision` they read, to a shared memory: written there as theirs, where
 * its path is free, then removed from their private memory, whose history stays. Refused, neither changes.
 */
export function moveMemory(
  db: Db | Tx,
  personId: string,
  workspaceId: string,
  { id, revision, to }: { id: string; revision: number; to: Exclude<MemoryScope, { scope: "person" }> },
) {
  const write = async (tx: Tx, row: MemoryEntry) => {
    if (row.scope !== "person") return { error: NOT_FOUND };
    if (row.removedAt) return refuse("memory.removed");
    // A chat may have changed it since: nobody shares words they haven't read.
    if (row.revision !== revision) return refuse("memory.changed");
    const fields = fieldsOf(row);
    const moved = await writeMemory(tx, { ownerId: personId, workspaceId, where: to, entry: fields, author: USER, mode: "add" });
    if ("error" in moved) return moved;
    await commit(tx, { ownerId: personId, workspaceId, where: scopeOf(row), row, fields, author: USER, removed: true, op: "remove" });
    return moved;
  };
  return onEntry(db, workspaceId, personId, id, "remove", write, to);
}

/** A person accepts an agent's entry as they read it (`revision`), so it may instruct agents that configure the workspace. */
export function acceptMemory(db: Db | Tx, ownerId: string, workspaceId: string, id: string, revision: number) {
  return onEntry(db, workspaceId, ownerId, id, "accept", async (tx, row) => {
    if (row.removedAt || row.author.type !== "agent") return refuse("memory.acceptOnly");
    // An agent may have rewritten it since: nobody accepts words they haven't read.
    if (row.revision !== revision) return refuse("memory.changed");
    await tx.update(memories).set({ acceptedAt: new Date() }).where(eq(memories.id, row.id));
    await auditWrite(tx, ownerId, row.workspaceId, scopeOf(row), row.id, "accept", USER);
    return { id: row.id };
  });
}

/**
 * Brings back the entry's previous revision, its author included, as a new revision; reverting
 * a first revision removes the entry (which can be restored). Not an acceptance: an agent's
 * revision brought back waits for one again.
 */
export function revertMemory(db: Db | Tx, ownerId: string, workspaceId: string, id: string) {
  return onEntry(db, workspaceId, ownerId, id, "revert", async (tx, row) => {
    const where = scopeOf(row);
    if (row.revision === 1) {
      const [first] = await tx
        .select()
        .from(memoryRevisions)
        .where(and(eq(memoryRevisions.memoryId, row.id), eq(memoryRevisions.revision, 1)));
      return commit(tx, {
        ownerId,
        workspaceId: row.workspaceId,
        where,
        row,
        fields: fieldsOf(row),
        author: first!.author,
        removed: true,
        op: "revert",
        by: USER,
      });
    }
    const [previous] = await tx
      .select()
      .from(memoryRevisions)
      .where(and(eq(memoryRevisions.memoryId, row.id), eq(memoryRevisions.revision, row.revision - 1)));
    if (!previous!.removed && row.removedAt) {
      const refused = await full(tx, workspaceId, where);
      if (refused) return refused;
    }
    return commit(tx, {
      ownerId,
      workspaceId: row.workspaceId,
      where,
      row,
      fields: fieldsOf(previous!),
      author: previous!.author,
      removed: previous!.removed,
      op: "revert",
      by: USER,
    });
  });
}

/** Brings a removed entry back as it last was, its author included. */
export function restoreMemory(db: Db | Tx, ownerId: string, workspaceId: string, id: string) {
  return onEntry(db, workspaceId, ownerId, id, "restore", async (tx, row) => {
    if (!row.removedAt) return refuse("memory.notRemoved");
    const where = scopeOf(row);
    const refused = await full(tx, workspaceId, where);
    if (refused) return refused;
    const [last] = await tx
      .select()
      .from(memoryRevisions)
      .where(and(eq(memoryRevisions.memoryId, row.id), eq(memoryRevisions.removed, false)))
      .orderBy(desc(memoryRevisions.revision))
      .limit(1);
    // Every entry's first revision is live, so there is one.
    return commit(tx, {
      ownerId,
      workspaceId: row.workspaceId,
      where,
      row,
      fields: fieldsOf(last!),
      author: last!.author,
      removed: false,
      op: "restore",
      by: USER,
    });
  });
}

/** A scope's live entries, by path. */
export function listMemory(db: Db | Tx, workspaceId: string, where: MemoryScope): Promise<MemoryEntry[]> {
  return db
    .select()
    .from(memories)
    .where(and(inScope(workspaceId, where), isNull(memories.removedAt)))
    .orderBy(asc(memories.path));
}

/**
 * Gives agent `to`, just made for `personId`, what they may read now of what agent `from` remembers: its own memory, and their private memory with it.
 * Each entry as it is, its author and acceptance included, and nothing of what it said before. Under each scope's lock, so an entry removed or moved
 * before `tx` commits isn't copied. Their private memory first, as a move out of it takes the two (`moveMemory`).
 */
export async function copyMemory(tx: Tx, workspaceId: string, personId: string, from: string, to: string): Promise<void> {
  const scopes = [
    { scope: "person", personId, agentId: from },
    { scope: "agent", agentId: from },
  ] as const;
  for (const scope of scopes) {
    await lockScope(tx, workspaceId, scope);
    const readable = and(inScope(workspaceId, scope), isNull(memories.removedAt), readableMemory({ db: tx, ownerId: personId }));
    const where = { ...scope, agentId: to };
    for (const { author, acceptedAt, ...row } of await tx.select().from(memories).where(readable).orderBy(asc(memories.path))) {
      const fields = fieldsOf(row);
      await recorded(scope.scope, "add", () =>
        commit(tx, { ownerId: personId, workspaceId, where, row: null, fields, author, removed: false, op: "add", by: USER, acceptedAt }),
      );
    }
  }
}

/** Leaves of a scope what its live entries say now: what was removed, and what they said before, can't be brought back. */
export async function forgetPast(tx: Tx, workspaceId: string, where: MemoryScope): Promise<void> {
  await lockScope(tx, workspaceId, where);
  await tx.delete(memories).where(and(inScope(workspaceId, where), isNotNull(memories.removedAt)));
  const live = tx.select({ id: memories.id }).from(memories).where(inScope(workspaceId, where));
  const current = sql`(select ${memories.revision} from ${memories} where ${memories.id} = ${memoryRevisions.memoryId})`;
  await tx.delete(memoryRevisions).where(and(inArray(memoryRevisions.memoryId, live), sql`${memoryRevisions.revision} <> ${current}`));
  await tx.update(memoryRevisions).set({ revision: 1 }).where(inArray(memoryRevisions.memoryId, live));
  await tx.update(memories).set({ revision: 1 }).where(inScope(workspaceId, where));
}

/** An entry's revisions, the latest first. */
export function memoryRevisionsOf(db: Db | Tx, memoryId: string): Promise<MemoryRevision[]> {
  return db.select().from(memoryRevisions).where(eq(memoryRevisions.memoryId, memoryId)).orderBy(desc(memoryRevisions.revision));
}

/** The index of a scope's entries: one line each (`- [name](path): description`), grouped by type, by path in each group. */
export function memoryIndex(entries: Pick<MemoryEntry, "path" | "name" | "description" | "type">[]): string {
  return MEMORY_TYPES.flatMap((type) => {
    const group = entries.filter((e) => e.type === type).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return group.length === 0 ? [] : [[`${MEMORY_TYPE_LABELS[type]}:`, ...group.map((e) => `- [${e.name}](${e.path}): ${e.description}`)].join("\n")];
  }).join("\n\n");
}
