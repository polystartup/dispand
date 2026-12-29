import { and, eq, exists, isNull, not, or, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { symmetricDecrypt } from "better-auth/crypto";
import type { Tx } from "../db/client.ts";
import * as db from "../db/schema.ts";
import type { FileStore } from "../data/file-store.ts";
import type { SecretBox } from "../secrets.ts";
import { isNode } from "../workspace/at-work.ts";
import { utc } from "./cursor.ts";

/** What an export reads: one workspace, at one moment. */
export type Source = {
  tx: Tx;
  /** Better Auth's tables: `tx`, or a transaction of their own login. */
  authTx: Tx;
  files: FileStore;
  secrets: SecretBox;
  /** What opens a person's two-factor: Better Auth's secret. */
  authKey: Parameters<typeof symmetricDecrypt>[0]["key"];
  workspaceId: string;
  organizationId: string;
  /** The organization's owner who exports it. */
  ownerId: string;
  /**
   * Whether several organizations share the install: the notification keys, the install's, never go then, nor anyone's sign-ins
   * but the owner's who exports it.
   */
  shared: boolean;
};

/** The rows of each table that are the workspace's: many hang on another's (a run, a trigger, a table) and name no workspace. */
export function within({ workspaceId: w }: Pick<Source, "workspaceId">) {
  const inside = (column: PgColumn, from: SQL) => sql`${column} in (select id from ${from})`;
  const run = (column: PgColumn) => inside(column, sql`${db.runs} where ${eq(db.runs.workspaceId, w)}`);
  const agent = (column: PgColumn) => inside(column, sql`${db.agents} where ${eq(db.agents.workspaceId, w)}`);
  const trigger = (column: PgColumn) => inside(column, sql`${db.triggers} where ${agent(db.triggers.agentId)}`);
  const table = (column: PgColumn) => inside(column, sql`${db.tables} where ${eq(db.tables.workspaceId, w)}`);
  const deferred = sql`(exists (select 1 from ${db.eventFires} where ${eq(db.eventFires.eventId, db.events.id)} and ${eq(db.eventFires.status, "deferred")})
    or ${db.events.id} in (select ${db.heldRecords.record} ->> 'eventId' from ${db.heldRecords} where ${eq(db.heldRecords.workspaceId, w)} and ${eq(db.heldRecords.kind, "eventFires")}))`;
  /** A change of a row that triggers still have to see: in the setup; every other event is history. */
  const waits = and(table(db.events.tableId), or(isNull(db.events.processedAt), deferred))!;
  return {
    run,
    agent,
    trigger,
    table,
    step: (column: PgColumn) => inside(column, sql`${db.stepRuns} where ${run(db.stepRuns.runId)}`),
    team: (column: PgColumn) => inside(column, sql`${db.teams} where ${eq(db.teams.workspaceId, w)}`),
    workflow: (column: PgColumn) => inside(column, sql`${db.workflows} where ${eq(db.workflows.workspaceId, w)}`),
    page: (column: PgColumn) => inside(column, sql`${db.pages} where ${eq(db.pages.workspaceId, w)}`),
    plugin: (column: PgColumn) => inside(column, sql`${db.plugins} where ${eq(db.plugins.workspaceId, w)}`),
    skill: (column: PgColumn) => inside(column, sql`${db.skillPackages} where ${eq(db.skillPackages.workspaceId, w)}`),
    harness: (column: PgColumn) => inside(column, sql`${db.harnesses} where ${eq(db.harnesses.workspaceId, w)}`),
    memory: (column: PgColumn) => inside(column, sql`${db.memories} where ${eq(db.memories.workspaceId, w)}`),
    question: or(
      run(db.questions.runId),
      inside(db.questions.spendingId, sql`${db.spending} where ${eq(db.spending.workspaceId, w)}`),
      inside(db.questions.pluginId, sql`${db.plugins} where ${eq(db.plugins.workspaceId, w)}`),
    )!,
    changes: and(eq(db.events.workspaceId, w), waits)!,
    /** A Take next trigger's decision on a row that is still in the table it was made for. */
    takes: and(
      eq(db.takeRows.workspaceId, w),
      exists(sql`(select 1 from ${db.rows} where ${eq(db.rows.id, db.takeRows.rowId)} and ${eq(db.rows.tableId, db.takeRows.tableId)})`),
    )!,
    events: and(eq(db.events.workspaceId, w), not(waits))!,
    /** What an event did for a trigger; one that waits on a change of a row is in the change. */
    eventFires: and(
      trigger(db.eventFires.triggerId),
      not(
        and(
          eq(db.eventFires.status, "deferred"),
          exists(sql`(select 1 from ${db.events} where ${eq(db.events.id, db.eventFires.eventId)} and ${table(db.events.tableId)})`),
        )!,
      ),
    )!,
  };
}

/**
 * When run `runId`, still going, began a Tool step's call that hasn't ended; null for any other. It may have run, there or not, so
 * neither install runs it again: the archive has the run failed then, as `Engine.recover` fails one a restart cut.
 */
export const cutAt = (runId: PgColumn) =>
  sql<string | null>`(select ${utc(sql`max(cut.started_at)`)} from ${db.stepRuns} cut join ${db.runs} going on going.id = cut.run_id
    left join ${db.workflowVersions} version on version.workflow_id = going.workflow_id and version.version = going.version
    where cut.run_id = ${runId} and going.status in ('running', 'waiting') and cut.status = 'running' and cut.harness_id is null and cut.session_id is null
    and ${isNode(sql`coalesce(going.def, version.def)`, "tool", sql`cut.node_id`)})`;

/** Whoever is in the workspace now: its members, and its organization's owner. */
export const present = ({ workspaceId, organizationId }: Pick<Source, "workspaceId" | "organizationId">) =>
  sql`select ${db.workspaceMembers.userId} from ${db.workspaceMembers} where ${eq(db.workspaceMembers.workspaceId, workspaceId)}
    union select ${db.organizationMembers.userId} from ${db.organizationMembers}
    where ${eq(db.organizationMembers.organizationId, organizationId)} and ${eq(db.organizationMembers.role, "owner")}`;

/**
 * Of whoever is in the workspace now, who signs up again where it goes, invited by its load: on an install several organizations share,
 * everyone; on another, who is in another organization of it too. Their sign-in isn't this one's to hand over. The owner who exports
 * keeps theirs. What the file writes and what the check counts, each in its read.
 */
export async function signingUpAgain(at: Pick<Source, "tx" | "workspaceId" | "organizationId" | "ownerId" | "shared">): Promise<Set<string>> {
  const { rows } = (await at.tx.execute(sql`select p.user_id as "userId" from (${present(at)}) p(user_id)`)) as unknown as { rows: { userId: string }[] };
  const people = rows.map((r) => r.userId).filter((id) => id !== at.ownerId);
  if (at.shared || people.length === 0) return new Set(people);
  // In the database: an install that row-secures memberships provides its own, and this one refuses there (migration 0304).
  const found = (await at.tx.execute(
    sql`select p as "userId" from dispand_members_elsewhere(${at.organizationId}, array[${sql.join(
      people.map((id) => sql`${id}`),
      sql`, `,
    )}]::text[]) p`,
  )) as unknown as {
    rows: { userId: string }[];
  };
  return new Set(found.rows.map((r) => r.userId));
}

/** Whoever a record of the workspace names, in it or not any more. */
export function namedPeople(at: Pick<Source, "workspaceId" | "organizationId">): SQL {
  const in_ = within(at);
  const w = at.workspaceId;
  const from = (table: SQL | { getSQL(): SQL }, where: SQL, ...ids: (PgColumn | SQL)[]) => ids.map((id) => sql`select ${id} from ${table} where ${where}`);
  const { events, audit, questions, runs, triggers } = db;
  return sql.join(
    [
      sql`(${present(at)})`,
      ...from(db.workspaceInvitations, eq(db.workspaceInvitations.workspaceId, w), db.workspaceInvitations.inviterId),
      ...from(db.runners, eq(db.runners.workspaceId, w), db.runners.ownerId),
      ...from(db.harnesses, eq(db.harnesses.workspaceId, w), db.harnesses.ownerId),
      ...from(db.marketplaces, eq(db.marketplaces.workspaceId, w), db.marketplaces.ownerId),
      ...from(db.plugins, eq(db.plugins.workspaceId, w), db.plugins.ownerId, db.plugins.autoUpdateBy),
      ...from(db.pluginConflicts, in_.plugin(db.pluginConflicts.pluginId), db.pluginConflicts.ownerId),
      ...from(db.tools, eq(db.tools.workspaceId, w), db.tools.ownerId, db.tools.signedInBy),
      ...from(db.skillPackages, eq(db.skillPackages.workspaceId, w), db.skillPackages.ownerId),
      ...from(db.agents, eq(db.agents.workspaceId, w), db.agents.ownerId),
      ...from(db.agentEscalations, in_.agent(db.agentEscalations.agentId), db.agentEscalations.userId),
      ...from(triggers, in_.agent(triggers.agentId), triggers.ownerId, triggers.changedBy, triggers.heldBy),
      ...from(db.triggerFires, in_.trigger(db.triggerFires.triggerId), db.triggerFires.ownerId),
      ...from(db.polls, in_.trigger(db.polls.triggerId), db.polls.ownerId),
      ...from(db.eventFires, in_.trigger(db.eventFires.triggerId), db.eventFires.ownerId),
      ...from(db.workflows, eq(db.workflows.workspaceId, w), db.workflows.ownerId),
      ...from(db.workflowVersions, in_.workflow(db.workflowVersions.workflowId), db.workflowVersions.ownerId),
      ...from(db.schedules, in_.workflow(db.schedules.workflowId), db.schedules.ownerId),
      ...from(db.scheduleFires, in_.workflow(db.scheduleFires.workflowId), db.scheduleFires.ownerId),
      ...from(db.roots, eq(db.roots.workspaceId, w), db.roots.ownerId),
      ...from(runs, eq(runs.workspaceId, w), runs.ownerId, runs.failureAcknowledgedBy),
      ...from(db.cases, eq(db.cases.workspaceId, w), db.cases.createdBy),
      ...from(db.messages, in_.run(db.messages.runId), db.messages.ownerId),
      ...from(
        db.artifactConsents,
        sql`${db.artifactConsents.artifactId} in (select id from ${db.artifacts} where ${in_.run(db.artifacts.runId)})`,
        db.artifactConsents.userId,
      ),
      ...from(db.chatQueue, in_.run(db.chatQueue.runId), db.chatQueue.ownerId),
      ...from(db.proposals, in_.run(db.proposals.runId), db.proposals.ownerId, sql`${db.proposals.notes} ->> 'to'`),
      ...from(questions, in_.question, questions.ownerId, questions.addresseeId, sql`${questions.answeredBy} ->> 'userId'`),
      ...from(db.notes, in_.run(db.notes.runId), db.notes.addresseeId),
      ...from(db.spendingLimits, eq(db.spendingLimits.workspaceId, w), db.spendingLimits.setBy),
      ...from(db.spending, eq(db.spending.workspaceId, w), db.spending.toppedUpBy),
      ...from(db.spendingCalls, eq(db.spendingCalls.workspaceId, w), db.spendingCalls.userId),
      ...from(db.toolEffects, in_.run(db.toolEffects.runId), db.toolEffects.ownUserId, sql`nullif(nullif(${db.toolEffects.settledBy}, 'agent'), 'nobody')`),
      ...from(db.modelPrices, in_.harness(db.modelPrices.harnessId), db.modelPrices.setBy),
      ...from(db.pages, eq(db.pages.workspaceId, w), db.pages.ownerId),
      ...from(db.pageVersions, in_.page(db.pageVersions.pageId), db.pageVersions.approvedBy),
      ...from(db.pagePins, in_.page(db.pagePins.pageId), db.pagePins.userId),
      ...from(db.tables, eq(db.tables.workspaceId, w), db.tables.ownerId),
      ...from(db.fields, in_.table(db.fields.tableId), db.fields.ownerId),
      ...from(db.rows, in_.table(db.rows.tableId), db.rows.ownerId),
      ...from(db.attachments, eq(db.attachments.workspaceId, w), db.attachments.ownerId),
      ...from(events, eq(events.workspaceId, w), events.ownerId, sql`${events.actor} ->> 'userId'`),
      ...from(audit, eq(audit.workspaceId, w), audit.ownerId, sql`${audit.actor} ->> 'userId'`),
      ...from(audit, eq(audit.workspaceId, w), ...["userId", "to", "from"].map((key) => sql`${audit.details} ->> ${sql.raw(`'${key}'`)}`)),
      ...from(audit, and(eq(audit.workspaceId, w), eq(audit.resourceType, "user"))!, audit.resourceId),
      ...from(db.memories, eq(db.memories.workspaceId, w), db.memories.ownerId, db.memories.personId),
      ...from(db.accessGrants, eq(db.accessGrants.workspaceId, w), db.accessGrants.userId),
      ...from(db.connectorGrants, eq(db.connectorGrants.workspaceId, w), db.connectorGrants.userId),
      ...from(db.subscriptionEnrollments, eq(db.subscriptionEnrollments.workspaceId, w), db.subscriptionEnrollments.userId),
      ...from(db.workspaceSettings, eq(db.workspaceSettings.workspaceId, w), db.workspaceSettings.releaseNotesBy),
      ...from(db.workspaces, eq(db.workspaces.id, w), db.workspaces.automationsHeldBy),
      ...from(db.personalGrants, eq(db.personalGrants.workspaceId, w), db.personalGrants.actorId),
      ...from(db.heldRecords, and(eq(db.heldRecords.workspaceId, w), eq(db.heldRecords.kind, "person"))!, sql`${db.heldRecords.record} ->> 'userId'`),
    ],
    sql` union `,
  );
}
