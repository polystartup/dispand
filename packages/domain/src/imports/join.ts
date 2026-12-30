import { and, asc, eq, getTableColumns, getTableName, gt, inArray, is, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { getTableConfig, type PgColumn, PgTable, PgText } from "drizzle-orm/pg-core";
import { type Kind, KINDS } from "../archive/format.ts";
import { recordAudit } from "../audit/record.ts";
import type { WorkspaceModel } from "../archive/history.ts";
import type { Tx } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { lockAgents, lockFires, lockRuns, lockTriggers } from "../engine/step-rows.ts";
import { errorKind } from "../log.ts";
import type { InitialContext } from "../rpc/context.ts";
import { emitLog, inSpan, tracer } from "../telemetry/index.ts";
import { type Named, named, type Person } from "./ground.ts";
import type { Apart, Authored, Moved } from "./held.ts";
import type { Into } from "./ids.ts";
import { Rows } from "./rows.ts";
import { counted } from "./start.ts";
import { Writer } from "./write.ts";

// Gives someone back what an import held for them (`held.ts`), as they accept an invitation with the address the archive gave them, in the
// transaction that makes them a member. What is private to them is written as the import would have, and what they made names them again. The
// workspace went on meanwhile: what a record names may be gone, and what someone changed since stays.

const { heldRecords } = schema;
const traces = tracer("workspace");

/**
 * Where what someone made names them, by its kind and place in the archive: what the import wrote there meanwhile is replaced, unless someone
 * else took it over since. `key`: what an id of its list is of, its table's id when left out. `since`: when it was last written, where the one who
 * loaded the archive may have done so themselves.
 */
type Place = { table: PgTable; column: PgColumn; key?: [PgColumn, PgColumn]; since?: PgColumn };
const owned = (table: PgTable & { ownerId: PgColumn }): Place => ({ table, column: table.ownerId });
const VERSION: Place["key"] = [schema.workflowVersions.workflowId, schema.workflowVersions.version];
const PLACES: Record<string, Place[]> = {
  ...Object.fromEntries(
    Object.entries({
      ...{ runners: schema.runners, harnesses: schema.harnesses, marketplaces: schema.marketplaces, plugins: schema.plugins, tables: schema.tables },
      ...{ fields: schema.fields, tools: schema.tools, skills: schema.skillPackages, agents: schema.agents, triggers: schema.triggers },
      ...{ workflows: schema.workflows, pages: schema.pages, ownPages: schema.pages },
      ...{ deletedWorkflows: schema.workflows, memories: schema.memories, privateMemories: schema.memories, roots: schema.roots, jobs: schema.runs },
      ...{ questions: schema.questions, proposals: schema.proposals, conflicts: schema.pluginConflicts, changes: schema.events, events: schema.events },
      ...{ eventFires: schema.eventFires, polls: schema.polls, audit: schema.audit, rows: schema.rows },
    }).map(([kind, table]) => [`${kind} ownerId`, [owned(table)]]),
  ),
  "fires ownerId": [owned(schema.triggerFires), owned(schema.scheduleFires)],
  "plugins autoUpdateById": [{ table: schema.plugins, column: schema.plugins.autoUpdateBy }],
  "tools signedInById": [{ table: schema.tools, column: schema.tools.signedInBy, since: schema.tools.signedInAt }],
  "tools connectedById": [{ table: schema.tools, column: schema.tools.connectedBy }],
  "triggers changedById": [{ table: schema.triggers, column: schema.triggers.changedBy, since: schema.triggers.updatedAt }],
  "triggers heldById": [{ table: schema.triggers, column: schema.triggers.heldBy, since: schema.triggers.heldAt }],
  "settings automationsHeldById": [{ table: schema.workspaces, column: schema.workspaces.automationsHeldBy, since: schema.workspaces.automationsHeldAt }],
  "cases keptById": [{ table: schema.cases, column: schema.cases.createdBy }],
  "versions savedById": [{ table: schema.workflowVersions, column: schema.workflowVersions.ownerId, key: VERSION }],
  "pages approvals[].approvedById": [
    { table: schema.pageVersions, column: schema.pageVersions.approvedBy, key: [schema.pageVersions.pageId, schema.pageVersions.version] },
  ],
  "budgets setById": [{ table: schema.spendingLimits, column: schema.spendingLimits.setBy }],
  "endedBudgets setById": [{ table: schema.spendingLimits, column: schema.spendingLimits.setBy }],
  "prices setById": [{ table: schema.modelPrices, column: schema.modelPrices.setBy, key: [schema.modelPrices.harnessId, schema.modelPrices.model] }],
  "jobs failureSeenById": [{ table: schema.runs, column: schema.runs.failureAcknowledgedBy }],
  "messages authorId": [{ table: schema.messages, column: schema.messages.ownerId }],
  "queued authorId": [{ table: schema.chatQueue, column: schema.chatQueue.ownerId }],
  "spending toppedUpById": [{ table: schema.spending, column: schema.spending.toppedUpBy }],
  "calls personId": [{ table: schema.spendingCalls, column: schema.spendingCalls.userId }],
  "toolEffects personId": [{ table: schema.toolEffects, column: schema.toolEffects.ownUserId }],
  "toolEffects settledById": [{ table: schema.toolEffects, column: schema.toolEffects.settledBy }],
  "questions addresseeId": [{ table: schema.questions, column: schema.questions.addresseeId }],
};
/** The places that are a row of their own, which nobody's took. */
const LISTS: Record<string, (rows: Rows, id: string, userId: string) => Promise<void>> = {
  "agents escalations[]": (rows, agentId, userId) => rows.add(schema.agentEscalations, { agentId, userId }),
  "teams memberIds[]": (rows, teamId, userId) => rows.add(schema.teamMembers, { teamId, userId }),
  "artifacts runsForIds[]": (rows, artifactId, userId) => rows.add(schema.artifactConsents, { artifactId, userId }),
};
/** What a Job of theirs did for the workspace, which names that Job again. */
const JOBS: Record<string, (PgTable & { id: PgColumn; runId: PgColumn })[]> = {
  "conflicts jobId": [schema.pluginConflicts],
  "releaseNotes jobId": [schema.pluginReadings],
  "fires jobId": [schema.triggerFires, schema.scheduleFires],
  "eventFires jobId": [schema.eventFires],
  "items jobId": [schema.pollItems],
  "takes jobId": [schema.takeRows],
};
/** Where the import had nobody to put, and the settings of a workspace have no id of their own. */
const RELEASE_NOTES = "settings releaseNotesById";
const FILES = "files ownerId";
export const GIVEN_BACK = new Set([...Object.keys(PLACES), ...Object.keys(LISTS), ...Object.keys(JOBS), RELEASE_NOTES, FILES]);

const idOf = (table: PgTable) => (getTableColumns(table) as Record<string, PgColumn>).id!;
const keyIn = ({ table, column }: Place) => Object.entries(getTableColumns(table) as Record<string, PgColumn>).find(([, c]) => c === column)![0];
const TABLES = new Map((Object.values(schema) as unknown[]).flatMap((table) => (is(table, PgTable) ? [[getTableName(table), table] as const] : [])));

type HeldRow = Pick<typeof heldRecords.$inferSelect, "id" | "kind" | "record">;
/** What is held, whole or in part, in the order it was kept. */
async function* heldOf(tx: Tx, where: SQL | undefined): AsyncGenerator<HeldRow> {
  for (let after = 0; ;) {
    const page = await tx
      .select({ id: heldRecords.id, kind: heldRecords.kind, record: heldRecords.record, position: heldRecords.position })
      .from(heldRecords)
      .where(and(where, gt(heldRecords.position, after)))
      .orderBy(asc(heldRecords.position))
      .limit(100);
    yield* page;
    if (page.length < 100) return;
    after = page.at(-1)!.position;
  }
}

type Joining = Pick<InitialContext, "secrets" | "files" | "now"> & { moved: Moved[] };

/**
 * Gives `email`'s person what is held for that address in the workspace, in `tx`, which made them a member. `made`: whether their account was
 * just made, which then takes the file's notification settings; one that was here keeps its own, as everything else of it.
 */
export async function giveBack(context: Joining, tx: Tx, into: Omit<Into, "ownerId">, to: { userId: string; email: string; made: boolean }): Promise<void> {
  // Locked, all of them: two who accept at once go one after the other, as what is given back to one may name the other.
  const people = await tx
    .select({ id: heldRecords.id, personId: heldRecords.personId, email: heldRecords.email, name: heldRecords.name, record: heldRecords.record })
    .from(heldRecords)
    .where(and(eq(heldRecords.workspaceId, into.workspaceId), eq(heldRecords.kind, "person")))
    .orderBy(asc(heldRecords.id))
    .for("update");
  const mine = people.filter((p) => p.email === to.email);
  if (mine.length === 0) return;
  await counted("join", () =>
    inSpan(traces, "workspace.import.join", { "dispand.workspace.id": into.workspaceId }, errorKind, () => give(context, tx, into, to, { people, mine })),
  );
  emitLog("workspace", "info", "held things given back", { "dispand.workspace.id": into.workspaceId });
}

/** A held record, with each id of the file's people it names as the account `accounts` says they are by now. */
export function saidAs(accounts: Map<string, string>): (record: Record<string, unknown>) => Record<string, unknown> {
  // Ids are a kind's prefix and digits, checked by the archive reader: no pattern can come from a file,
  // and the word boundaries keep p1 from matching the start of p12.
  // nosemgrep
  const known = new RegExp(`\\b(?:${[...accounts.keys()].join("|")})\\b`, "g");
  return (record) => JSON.parse(JSON.stringify(record).replace(known, (id) => JSON.stringify(accounts.get(id)).slice(1, -1))) as Record<string, unknown>;
}

type HeldPerson = Pick<typeof heldRecords.$inferSelect, "id" | "personId" | "email" | "name" | "record">;
/** `people`: everyone the workspace holds something for, or did; `mine`: the one who accepts, among them. */
async function give(
  context: Joining,
  tx: Tx,
  { organizationId, workspaceId }: Omit<Into, "ownerId">,
  { userId, made }: { userId: string; made: boolean },
  { people, mine }: { people: HeldPerson[]; mine: HeldPerson[] },
): Promise<void> {
  const here = eq(heldRecords.workspaceId, workspaceId);
  const theirs = and(
    here,
    inArray(
      heldRecords.personId,
      mine.map((p) => p.personId),
    ),
  );

  // Who each id of the file's people is by now, or stands for still.
  const accounts = new Map<string, string>(mine.map((p) => [p.personId, userId]));
  const absent = new Map<string, Person>();
  for (const { personId, name, email: address, record } of people) {
    const joined = (record as Apart["person"]).userId;
    if (joined) accounts.set(personId, joined);
    else if (!accounts.has(personId))
      absent.set(personId, {
        ...{ id: personId, userId: personId, name, email: address, is: "absent" },
        ...{ role: null, organizationRole: null, archived: null },
      });
  }
  const said = saidAs(accounts);

  const listed = async <K extends "authored" | "named">(kind: K) =>
    (
      await tx
        .select({ record: heldRecords.record })
        .from(heldRecords)
        .where(and(theirs, eq(heldRecords.kind, kind)))
    ).map((row) => row.record as Apart[K]);
  const [authored, renamed] = [await listed("authored"), await listed("named")];
  await locked(tx, workspaceId, theirs, authored, renamed);

  const [{ ownerId } = { ownerId: null }] = await tx
    .select({ ownerId: schema.organizationMembers.userId })
    .from(schema.organizationMembers)
    .where(and(eq(schema.organizationMembers.organizationId, organizationId), eq(schema.organizationMembers.role, "owner")));
  await turnBack(tx, workspaceId, theirs, userId);

  // First, as what each conversation knows of its agent is read of the agent as it is with them.
  for (const made of authored) if (!JOBS[`${made.kind} ${made.at}`]) await credit(tx, workspaceId, made, userId, theirs);
  for (const rows of renamed) for (const { personId } of mine) await rename(tx, rows, personId, userId);

  // Written as the import would have, had they been there.
  const kinds = new Set((await tx.selectDistinct({ kind: heldRecords.kind }).from(heldRecords).where(theirs)).map((r) => r.kind));
  const recordsOf = (kind: Kind) => ({
    async *[Symbol.asyncIterator]() {
      // A file is a row already, and a setting of the account's its person's own.
      if (!kinds.has(kind) || kind === "files" || (kind === "notificationSettings" && !made)) return;
      for await (const { record } of heldOf(tx, and(theirs, eq(heldRecords.kind, kind)))) yield said(record);
    },
  });
  const model = Object.fromEntries(KINDS.map((kind) => [kind, recordsOf(kind)])) as unknown as WorkspaceModel;
  const ground: Named = {
    map: { of: (id) => id, record: (_kind, record) => record },
    people: new Map(),
    absent: (id) => (id ? absent.get(id) : undefined),
    absentIn: (row) => named(JSON.stringify(row), (id) => absent.get(id)),
    holds: () => undefined,
    isHeld: () => false,
    isPackaged: () => false,
    tableOf: () => undefined,
  };
  const now = context.now?.() ?? new Date();
  await new Writer({
    ...{ tx, model, ground, into: { organizationId, workspaceId, ownerId: ownerId ?? userId }, secrets: context.secrets, now, joined: { userId } },
    // Every text is in its record already, and nothing else of a file is read again.
    archive: { entries: () => none(), open: () => none(), close: () => Promise.resolve() } as never,
    ...{ moves: false, takesPushKeys: false, keepsApps: false, gitFileUrls: false, repair: () => {} },
  }).write();

  for (const { kind, at, ids } of authored) for (const table of JOBS[`${kind} ${at}`] ?? []) await relink(tx, table, ids);
  await moveFiles(context, tx, theirs, authored, userId);

  await tx.delete(heldRecords).where(and(theirs, ne(heldRecords.kind, "person")));
  // Who they are is kept while something held may name them, by their account alone.
  if (absent.size > 0) await tx.update(heldRecords).set({ email: "", name: "", record: { userId } }).where(theirs);
  else await tx.delete(heldRecords).where(and(here, eq(heldRecords.kind, "person")));
  // What waited goes on, as after a load or a release (`Engine.redrainReleased`).
  await tx.update(schema.workspaces).set({ releasedAt: now }).where(eq(schema.workspaces.id, workspaceId));
}

async function* none(): AsyncGenerator<never> {}

/** The rows this writes to that others lock together, in the order every path takes them (`step-rows.ts`). */
async function locked(tx: Tx, workspaceId: string, theirs: SQL | undefined, authored: Authored[], renamed: Apart["named"][]) {
  const ids = (...of: string[]) => [
    ...authored.flatMap((made) => (of.includes(made.kind) ? made.ids.map((id) => id.split(" ")[0]!) : [])),
    ...renamed.flatMap((rows) => (of.includes(rows.table) ? rows.ids : [])),
  ];
  // Those of their conversations too, whose Jobs name them.
  await lockAgents(tx, eq(schema.agents.workspaceId, workspaceId), "no key update");
  const waiting = tx
    .select({ id: heldRecords.recordId })
    .from(heldRecords)
    .where(and(theirs, eq(heldRecords.kind, "off")));
  await lockTriggers(tx, or(inArray(schema.triggers.id, waiting), inArray(schema.triggers.id, ids("triggers"))), "no key update");
  await lockRuns(tx, [], inArray(schema.runs.id, ids("jobs", "runs")));
  const items = inArray(schema.pollItems.id, ids("items", "poll_items"));
  await lockFires(tx, { items, fires: inArray(schema.eventFires.id, ids("eventFires", "event_fires")) }, "no key update");
}

/** Their triggers and schedules are theirs again, on or off as the file had them. One deleted or taken over meanwhile waits for nobody. */
async function turnBack(tx: Tx, workspaceId: string, theirs: SQL | undefined, userId: string): Promise<void> {
  const waited = await tx
    .delete(heldRecords)
    .where(and(theirs, eq(heldRecords.kind, "off")))
    .returning({ id: heldRecords.recordId, record: heldRecords.record });
  for (const enabled of [true, false]) {
    const ids = waited.flatMap((w) => ((w.record as Apart["off"]).enabled === enabled ? [w.id!] : []));
    if (ids.length === 0) continue;
    const by = { workspaceId, ownerId: userId, actor: { type: "user" as const, userId } };
    for (const { id, ...details } of await tx
      .update(schema.triggers)
      .set({ ownerId: userId, enabled })
      .where(inArray(schema.triggers.id, ids))
      .returning({ id: schema.triggers.id, agentId: schema.triggers.agentId, triggerName: schema.triggers.name, triggerKind: schema.triggers.kind }))
      await recordAudit(tx, { ...by, action: "trigger.updated", resource: { type: "trigger", id }, details });
    for (const { id } of await tx
      .update(schema.schedules)
      .set({ ownerId: userId, enabled })
      .where(inArray(schema.schedules.workflowId, ids))
      .returning({ id: schema.schedules.workflowId }))
      await recordAudit(tx, { ...by, action: "trigger.workflowSchedule", resource: { type: "workflow", id }, details: { to: userId } });
  }
}

/** What they made names them again, where it still names whom the import put there. */
async function credit(tx: Tx, workspaceId: string, { kind, at, ids, by }: Authored, userId: string, theirs: SQL | undefined): Promise<void> {
  const place = `${kind} ${at}`;
  if (place === FILES) return;
  if (place === RELEASE_NOTES) {
    const { workspaceSettings: s } = schema;
    await tx
      .update(s)
      .set({ releaseNotesBy: userId })
      .where(and(eq(s.workspaceId, workspaceId), isNull(s.releaseNotesBy)));
    return;
  }
  // The place is one the code built from an archive kind and field it names, looked up in a fixed table.
  // nosemgrep
  const list = LISTS[place];
  if (list) {
    const rows = new Rows(tx, { late: true });
    for (const id of ids) await list(rows, id, userId);
    return rows.flush();
  }
  // When the import was, as who they are says.
  const loaded = tx
    .select({ at: sql`max(${heldRecords.since})` })
    .from(heldRecords)
    .where(and(theirs, eq(heldRecords.kind, "person")));
  for (const of of PLACES[place]!) {
    const { table, column, key, since } = of;
    // A model's name may have spaces.
    const pairs = ids.map((id) => [id.slice(0, id.indexOf(" ")), id.slice(id.indexOf(" ") + 1)] as const);
    const these = key ? or(...pairs.map(([a, b]) => and(eq(key[0], a), eq(sql`${key[1]}::text`, b)))) : inArray(idOf(table), ids);
    await tx
      .update(table)
      .set({ [keyIn(of)]: userId })
      .where(and(these, by === null ? isNull(column) : or(eq(column, by), isNull(column)), since && lte(since, loaded)));
  }
}

/** `ids`: of a row, and of the Job it names, which came back unless its content went meanwhile. */
async function relink(tx: Tx, table: PgTable & { id: PgColumn; runId: PgColumn }, ids: string[]): Promise<void> {
  const pairs = JSON.stringify(ids.map((pair) => ({ id: pair.split(" ")[0], job: pair.split(" ")[1] })));
  await tx.execute(sql`update ${table} set run_id = l.job from jsonb_to_recordset(${pairs}::jsonb) as l(id text, job text)
    where ${table.id} = l.id and ${table.runId} is null and exists (select 1 from ${schema.runs} where ${schema.runs.id} = l.job)`);
}

/** The rows whose JSON or words name them by the id that stood for them name their account. */
async function rename(tx: Tx, { table: name, ids }: Apart["named"], was: string, userId: string): Promise<void> {
  const table = TABLES.get(name)!;
  const keys = new Set(getTableConfig(table).foreignKeys.flatMap((fk) => fk.reference().columns));
  const set: Record<string, SQL> = {};
  for (const [key, column] of Object.entries(getTableColumns(table) as Record<string, PgColumn>)) {
    if (keys.has(column) || column.generated || column.primary) continue;
    const text = is(column, PgText);
    if (!text && column.getSQLType() !== "jsonb") continue;
    const value = sql`replace(${column}::text, ${was}, ${userId})`;
    set[key] = text ? value : sql`(${value})::jsonb`;
  }
  await tx
    .update(table)
    .set(set)
    .where(inArray(idOf(table), ids));
}

/** Their files are theirs again: the store keeps each by whose it is, so its bytes are copied to their place before its row says so. */
async function moveFiles({ files, moved }: Joining, tx: Tx, theirs: SQL | undefined, authored: Authored[], userId: string): Promise<void> {
  const { attachments: a, runs } = schema;
  const move = async (id: string, by: string | null, set: { jobId?: SQL } = {}) => {
    const [row] = await tx.select({ ownerId: a.ownerId }).from(a).where(eq(a.id, id)).for("update");
    if (!row || row.ownerId === userId || (by !== null && row.ownerId !== by)) return;
    const bytes = await files.read(row.ownerId, id);
    if (bytes) {
      moved.push({ id, from: row.ownerId, to: userId });
      await files.put(userId, id, bytes);
    }
    await tx
      .update(a)
      .set({ ownerId: userId, ...set })
      .where(eq(a.id, id));
  };
  for (const { kind, at, ids, by } of authored) if (`${kind} ${at}` === FILES) for (const id of ids) await move(id, by);
  for await (const { record } of heldOf(tx, and(theirs, eq(heldRecords.kind, "files")))) {
    const { id, jobId } = record as { id: string; jobId: string | null };
    await move(id, null, { jobId: sql`(select ${runs.id} from ${runs} where ${runs.id} = ${jobId})` });
  }
}
