import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { audit, harnesses, organizations, stepRuns, tables, workspaces } from "../db/schema.ts";
import { groupedAudit, type AuditGroup } from "../audit/grouped.ts";
import { RESTRICTED_ITEM } from "../audit/list.ts";
import { limitAccount } from "../access/limit-writes.ts";
import { CLOUD_KINDS } from "../harnesses/model.ts";
import type { TableScope } from "../platform/bundles.ts";
import type { RunReader } from "../workspace/access.ts";

// What a Job did, read from its own Audit rows: nothing new is written for it. Counts, ids and
// names only, as the rows hold them. What a tool did outside Dispand shows as a call, never as its
// effect; what a CLI did in its own shell or through its runner's own tools isn't seen at all.

/** How many calls ended each way. */
type Ended = { ok: number; failed: number; refused: number };

/** A table the Job wrote to, or tried to: rows created and changed, and calls that deleted rows. */
export type TableDid = { tableId: string; name: string | null; created: number; changed: number; deleted: number; refused: number; failed: number };
/** A tool action: an agent's tool and the action called, or one of Dispand's tools that changes the workspace. */
export type ActionDid = { name: string; action: string | null } & Ended;

export type JobDid = {
  /** False when the Job started before the Audit's period: its oldest rows are gone, so this is only part of it. */
  kept: boolean;
  /** Whether it is a conversation (a chat, or a Job consulted from one): those often only talk, and get no "changed nothing". */
  conversation: boolean;
  /** Where its session ran: a model's API, a CLI (whose own shell and tools Dispand doesn't see), or not known any more. */
  ranOn: "api" | "cli" | null;
  tables: TableDid[];
  actions: ActionDid[];
  questions: { asked: number; answered: number };
  approvals: { asked: number; allowed: number; denied: number };
  memoryWrites: number;
  /** Files it handed over in its chat (`files_save`). */
  handed: number;
  consults: number;
  /** Every call refused, of any kind. */
  refused: number;
  /**
   * Whether it changed anything through Dispand: a row, a setting, a memory, a tool action that went through, a file it
   * handed over, or a tool call whose answer was lost (it may have acted). Null for a reader limited to some tables that sees no change: one may have been made in another table.
   */
  changed: boolean | null;
};

const ROW_WRITES = { rows_create: "created", rows_update: "changed", rows_delete: "deleted", rows_import_file: "created" } as const;
/** Tools with neither `write` nor `grant` that still act: a Stem Job's decision on a plugin's field, an answer another Job goes on with. */
const ALSO_CHANGING = ["plugin_decide", "questions_answer"];
/** Dispand's tools a Job changes the workspace with, besides rows and memory (counted from their own rows). */
async function changingTools(): Promise<Set<string>> {
  // Loaded when read: the tools' list holds the router, which holds this procedure.
  const { ALL_TOOLS } = await import("../platform/call.ts");
  // Memory writes are counted from their own rows alone, which leave out another person's private memory.
  return new Set(
    ALL_TOOLS.filter((t) => (t.write || t.grant) && !(t.name in ROW_WRITES) && !t.name.startsWith("memory_"))
      .map((t) => t.name)
      .concat(ALSO_CHANGING),
  );
}

const isHanded = (g: AuditGroup) => g.action === "platform.call" && g.tool === "files_save" && g.result === "ok";

/**
 * Whether a group records a change made through Dispand: a row, a setting, a memory, a tool action that went through, or a file
 * handed over. Or a tool call whose answer was lost (`tool.uncertain`, which every settled one had first): it may have acted, or
 * did, so the Job is never said to have changed nothing.
 */
const isChange = (writes: Set<string>) => (g: AuditGroup) =>
  isHanded(g) ||
  g.action === "tool.uncertain" ||
  (g.result === "ok" &&
    (g.action === "tool.call" ||
      g.action === "memory.written" ||
      (g.action === "platform.call" && !!g.tool && ((g.tool in ROW_WRITES && !!g.tableId) || writes.has(g.tool)))));

/**
 * A dry run only counts: `fields_retype`'s (a real one always runs from an approved item, whose proposal its row names), and
 * `rows_import_file`'s, whose row says it added no row.
 */
const isDryRun = (g: AuditGroup) =>
  g.action === "platform.call" && ((g.tool === "fields_retype" && !g.proposed) || (g.tool === "rows_import_file" && g.result === "ok" && g.items === 0));

/** A steered Job's change sent to its person first (`callPlatformTool`): it waits for an approval, which counts it; never refused. Nor is one a case run was stopped at. */
const ASKS_FIRST = new Set(["steered-asked", "steered-propose", "asked", "case-change"]);

const sum = (groups: AuditGroup[], keep: (g: AuditGroup) => boolean) => groups.filter(keep).reduce((n, g) => n + g.n, 0);

/** What `run` did, as `viewer` may see it (`groupedAudit`): `tables` is a reading Job's, none for a person. */
export async function jobDid(
  db: Db | Tx,
  viewer: { id: string; job?: RunReader["job"] },
  run: { id: string; workspaceId: string; createdAt: Date; conversationId: string | null },
  tableScope?: TableScope,
): Promise<JobDid> {
  const groups = (await groupedAudit(db, viewer, run.workspaceId, eq(audit.jobId, run.id), tableScope)).filter(
    (g) => !ASKS_FIRST.has(g.reason ?? "") && !isDryRun(g),
  );
  // A Job told an account's name or an action it called: its run keeps each restricted one as a limit, as a call does.
  if (viewer.job) {
    const shown = (value: string | null) => value !== null && value !== RESTRICTED_ITEM;
    const told = groups.filter((g) => g.action === "tool.call" && g.toolId && (shown(g.toolName) || shown(g.toolAction))).map((g) => g.toolId!);
    await limitAccount(db as Db, viewer.job.runId, [...new Set(told)]);
  }
  const writes = await changingTools();

  const byTable = new Map<string, TableDid>();
  const actions = new Map<string, ActionDid>();
  for (const g of groups) {
    if (g.action === "platform.call" && g.tool && g.tool in ROW_WRITES && g.tableId) {
      const t = byTable.get(g.tableId) ?? { tableId: g.tableId, name: null, created: 0, changed: 0, deleted: 0, refused: 0, failed: 0 };
      const kind = ROW_WRITES[g.tool as keyof typeof ROW_WRITES];
      // A delete's or an import's row holds how many rows it removed or added (none for a dry run); one written before it did counts as one.
      if (g.result === "ok") t[kind] += kind === "changed" ? g.n : g.items;
      else t[g.result] += g.n;
      byTable.set(g.tableId, t);
    }
    const name = g.action === "tool.call" ? g.toolName : g.action === "platform.call" && g.tool && writes.has(g.tool) ? g.tool : null;
    if (name !== null) {
      const action = g.action === "tool.call" ? g.toolAction : null;
      const key = `${g.action}\0${g.toolId ?? name}\0${action ?? ""}`;
      const a = actions.get(key) ?? { name, action, ok: 0, failed: 0, refused: 0 };
      a[g.result] += g.n;
      actions.set(key, a);
    }
  }
  const ids = [...byTable.keys()];
  if (ids.length) {
    const named = await db
      .select({ id: tables.id, name: tables.name })
      .from(tables)
      .where(and(inArray(tables.id, ids), eq(tables.workspaceId, run.workspaceId)));
    for (const t of named) byTable.get(t.id)!.name = t.name;
  }

  const [kept] = await db
    .select({ kept: sql<boolean>`${run.createdAt.toISOString()}::timestamptz >= now() - make_interval(days => ${organizations.auditRetentionDays})` })
    .from(workspaces)
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .where(eq(workspaces.id, run.workspaceId));
  // The session's harness, as its step kept it; none once that harness was deleted.
  const [session] = await db
    .select({ kind: harnesses.kind })
    .from(stepRuns)
    .innerJoin(harnesses, eq(harnesses.id, stepRuns.harnessId))
    .where(and(eq(stepRuns.runId, run.id), isNotNull(stepRuns.harnessId)))
    .limit(1);

  const isAsk = (kind: string) => (g: AuditGroup) => g.questionKind === kind;
  const memoryWrites = sum(groups, (g) => g.action === "memory.written" && g.result === "ok");
  const tableList = [...byTable.values()];
  const actionList = [...actions.values()];
  return {
    kept: kept?.kept ?? true,
    conversation: run.conversationId !== null,
    ranOn: !session ? null : (CLOUD_KINDS as readonly string[]).includes(session.kind) ? "api" : "cli",
    tables: tableList,
    actions: actionList,
    questions: {
      asked: sum(groups, (g) => g.action === "question.asked" && isAsk("question")(g)),
      answered: sum(groups, (g) => g.action === "question.answered" && isAsk("question")(g)),
    },
    approvals: {
      asked: sum(groups, (g) => g.action === "question.asked" && isAsk("approval")(g)),
      allowed: sum(groups, (g) => g.action === "question.answered" && isAsk("approval")(g) && (g.decision === "allow" || g.decision === "allow-always")),
      denied: sum(groups, (g) => g.action === "question.answered" && isAsk("approval")(g) && g.decision === "deny"),
    },
    memoryWrites,
    handed: sum(groups, isHanded),
    consults: sum(groups, (g) => g.action === "consult.asked"),
    refused: sum(groups, (g) => g.result === "refused"),
    changed: groups.some(isChange(writes)) || (Array.isArray(tableScope) ? null : false),
  };
}

/**
 * Of these Jobs, those a list marks "Finished without changing anything" for `viewer`, as their pages say it: succeeded,
 * no conversation, on a model's API, every Audit row of theirs still kept, and no change among the rows `viewer` may see.
 */
export async function unchangedJobs(
  db: Db | Tx,
  viewer: { id: string; job?: RunReader["job"] },
  workspaceId: string,
  jobs: { id: string; source: string; status: string; conversationId: string | null; createdAt: Date }[],
): Promise<Set<string>> {
  const candidates = jobs.filter((j) => j.source === "agent" && j.status === "succeeded" && j.conversationId === null);
  if (!candidates.length) return new Set();
  const ids = candidates.map((j) => j.id);
  const [org] = await db
    .select({ days: organizations.auditRetentionDays })
    .from(workspaces)
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .where(eq(workspaces.id, workspaceId));
  const keptSince = Date.now() - (org?.days ?? 0) * 86_400_000;
  const sessions = await db
    .select({ runId: stepRuns.runId, kind: harnesses.kind })
    .from(stepRuns)
    .innerJoin(harnesses, eq(harnesses.id, stepRuns.harnessId))
    .where(inArray(stepRuns.runId, ids));
  const onApi = new Set(sessions.filter((s) => (CLOUD_KINDS as readonly string[]).includes(s.kind)).map((s) => s.runId));
  const writes = await changingTools();
  const changed = new Set(
    (await groupedAudit(db, viewer, workspaceId, inArray(audit.jobId, ids))).filter((g) => !isDryRun(g) && isChange(writes)(g)).map((g) => g.jobId),
  );
  return new Set(candidates.filter((j) => j.createdAt.getTime() >= keptSince && onApi.has(j.id) && !changed.has(j.id)).map((j) => j.id));
}
