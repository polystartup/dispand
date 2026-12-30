import { and, asc, eq, gte, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { agents, questions, runs, tables, tools, triggers } from "../db/schema.ts";
import { errorKind } from "../log.ts";
import type { TableScope } from "../platform/bundles.ts";
import { inScope, openTables, type TableCaller, tableMark, tellTables } from "../data/table-access.ts";
import { tableScope } from "../platform/rights.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import { openAgent, openTrigger } from "../triggers/access.ts";
import { openAccount } from "../tools/access.ts";
import { type ProvidesClient, signInOf } from "../tools/catalog.ts";
import { isRunBound } from "../engine/views.ts";
import { readableRun, type RunReader } from "../workspace/access.ts";
import { recordingReads } from "../workspace/private-reads.ts";

// Stem's review of the workspace: what could be better, read from the workspace's rows
// alone (no model), so a review costs one Job and its findings are testable. Stem only
// proposes a change for each signal; the owner approves it, or not.

const traces = tracer("assistant");

const DAY = 86_400_000;
/** A Question waiting longer than this is a signal. */
export const STALE_QUESTION_DAYS = 3;
/** A button pressed at least `RECURRING_STARTS` times at the same hour within this many days could be a schedule. */
export const RECURRING_DAYS = 14;
export const RECURRING_STARTS = 4;
/** A signal whose proposal the owner declined within this many days isn't raised again. */
export const DECLINED_DAYS = 30;

export type ReviewSignal = { key: string } & (
  | { kind: "agent-without-trigger"; agentId: string; name: string }
  | { kind: "table-not-read"; tableId: string; name: string; managersOnly?: true }
  | { kind: "tool-needs-sign-in"; toolId: string; name: string; signInPath: string }
  | { kind: "question-open"; questionId: string; runId: string; since: Date }
  | { kind: "recurring-button"; triggerId: string; agentId: string; name: string; starts: number; hour: number; timezone: string }
);

/** The hour of the day `at` is in `timezone`, 0 to 23. */
const hourIn = (timezone: string) => {
  const format = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "numeric", hourCycle: "h23" });
  return (at: Date) => Number(format.format(at));
};

/**
 * What the review finds in the owner's workspace, each signal with the ids it names and a `key`
 * that stands for it (its kind and its id): agents with no trigger; tables no agent works on but
 * those that configure the workspace and so reach every table; tools waiting for their owner to sign in;
 * Questions and Approvals open more than three days; a button started at least four times in two
 * weeks within one hour of the day in `timezone`. A signal is left out when an Approval that
 * names its key was denied in the last 30 days, whichever agent asked: the owner said no to it.
 * Questions and starts are the person's own (`id`), of the runs the reader may read (`readableRun`),
 * the Job reading for them if any (`job`): one in no conversation reads no conversation.
 */
export async function reviewSignals(
  db: Db,
  workspaceId: string,
  person: string | { id: string; job: RunReader["job"] },
  now: Date,
  timezone: string,
  provides: ProvidesClient = {},
): Promise<ReviewSignal[]> {
  const { id: personId, job } = typeof person === "string" ? { id: person, job: undefined } : person;
  return inSpan(traces, "assistant.review", {}, errorKind, async (span) => {
    const caller: TableCaller = job ? { type: "job", runId: job.runId, workspaceId } : { type: "user", userId: personId, workspaceId };
    const open = await openTables(db, caller);
    const [ownAgents, ownTables, ownTools, ownTriggers] = await Promise.all([
      db
        .select({ id: agents.id, name: agents.name, bundles: agents.bundles, dataTables: tableScope })
        .from(agents)
        .where(and(eq(agents.workspaceId, workspaceId), openAgent({ db, ownerId: personId, job })))
        .orderBy(asc(agents.name), asc(agents.id)),
      db
        .select({ ...tableMark, name: tables.name })
        .from(tables)
        .where(and(eq(tables.workspaceId, workspaceId), open))
        .orderBy(asc(tables.name), asc(tables.id)),
      db
        .select()
        .from(tools)
        .where(and(eq(tools.workspaceId, workspaceId), openAccount({ db, ownerId: personId, job })))
        .orderBy(asc(tools.name), asc(tools.id)),
      db
        .select({
          id: triggers.id,
          agentId: triggers.agentId,
          name: triggers.name,
          config: triggers.config,
          open: sql<boolean>`${openTrigger({ db, ownerId: personId, job })}`,
        })
        .from(triggers)
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(eq(agents.workspaceId, workspaceId)),
    ]);
    await tellTables(db, caller, ownTables);
    const signals: ReviewSignal[] = [];
    const triggered = new Set(ownTriggers.map((t) => t.agentId));
    for (const a of ownAgents)
      if (!triggered.has(a.id)) signals.push({ key: `agent-without-trigger:${a.id}`, kind: "agent-without-trigger", agentId: a.id, name: a.name });
    const readers = ownAgents.filter((a) => a.bundles.includes("data") && (Array.isArray(a.dataTables) || !a.bundles.includes("configure")));
    for (const { id: tableId, name, managersOnly } of ownTables)
      if (!readers.some((a) => inScope(a.dataTables, { id: tableId, managersOnly })))
        signals.push({ key: `table-not-read:${tableId}`, kind: "table-not-read", tableId, name, ...(managersOnly && { managersOnly }) });
    for (const t of ownTools) {
      if (signInOf(t, provides) === "needed")
        signals.push({
          key: `tool-needs-sign-in:${t.id}`,
          kind: "tool-needs-sign-in",
          toolId: t.id,
          name: t.name,
          signInPath: `/settings/tools?tool=${encodeURIComponent(t.id)}`,
        });
    }
    const buttons = await recurringButtons(
      db,
      workspaceId,
      personId,
      ownTriggers.filter((t) => t.open),
      now,
      timezone,
    );
    // Of the runs the reader may read: what a conversation's review tells of its person's others is recorded.
    const kept = await recordingReads({ db, job }, async (tx) => {
      const readable = readableRun({ db: tx, ownerId: personId, job });
      const stale = await tx
        .select({ q: questions, conversationId: runs.conversationId })
        .from(questions)
        .innerJoin(runs, eq(runs.id, questions.runId))
        // A consult asks no person: it is no Inbox item.
        .where(
          and(
            eq(questions.addresseeId, personId),
            eq(runs.workspaceId, workspaceId),
            readable,
            eq(questions.status, "pending"),
            ne(questions.kind, "consult"),
            lt(questions.createdAt, new Date(now.getTime() - STALE_QUESTION_DAYS * DAY)),
          ),
        )
        .orderBy(asc(questions.createdAt), asc(questions.id));
      const declined = await tx
        .select({ payload: questions.payload, answer: questions.answer, conversationId: runs.conversationId })
        .from(questions)
        .innerJoin(runs, eq(runs.id, questions.runId))
        .where(
          and(
            eq(questions.addresseeId, personId),
            eq(runs.workspaceId, workspaceId),
            eq(runs.source, "agent"),
            // The decisions the reader may see; a deleted agent's still count: its Job keeps the answer.
            readable,
            eq(questions.kind, "approval"),
            eq(questions.status, "answered"),
            gte(questions.answeredAt, new Date(now.getTime() - DECLINED_DAYS * DAY)),
          ),
        );
      const open = stale.flatMap(({ q, conversationId }) =>
        isRunBound(q)
          ? [{ conversationId, signal: { key: `question-open:${q.id}`, kind: "question-open" as const, questionId: q.id, runId: q.runId, since: q.createdAt } }]
          : [],
      );
      signals.push(...open.map((o) => o.signal), ...buttons);
      const denied = declined
        .filter((q) => q.answer?.kind === "permission" && q.answer.decision === "deny")
        .map((q) => ({ text: JSON.stringify(q.payload), conversationId: q.conversationId }));
      const value = signals.filter((s) => !denied.some((d) => d.text.includes(s.key)));
      // What the answer tells: a question it lists, or a refusal that left a signal out.
      const told = [...open.filter((o) => value.includes(o.signal)), ...denied.filter((d) => signals.some((s) => d.text.includes(s.key)))];
      return { value, from: told.map((t) => t.conversationId) };
    });
    span.setAttributes({ "dispand.review.signals": kept.length, "dispand.review.declined": signals.length - kept.length });
    return kept;
  });
}

/** Buttons whose Jobs of the last two weeks started at least four times within one hour of the day. */
async function recurringButtons(
  db: Db,
  workspaceId: string,
  personId: string,
  ownTriggers: { id: string; agentId: string; name: string; config: { kind: string; placement?: string } }[],
  now: Date,
  timezone: string,
): Promise<ReviewSignal[]> {
  const buttons = ownTriggers.filter((t) => t.config.kind === "manual" && t.config.placement === "button");
  if (buttons.length === 0) return [];
  const started = await db
    .select({ triggerId: runs.triggerId, createdAt: runs.createdAt })
    .from(runs)
    .where(
      and(
        eq(runs.ownerId, personId),
        eq(runs.workspaceId, workspaceId),
        eq(runs.source, "agent"),
        // A trigger that opened chats before it was a button: those are no presses, and private.
        isNull(runs.conversationId),
        inArray(
          runs.triggerId,
          buttons.map((b) => b.id),
        ),
        gte(runs.createdAt, new Date(now.getTime() - RECURRING_DAYS * DAY)),
      ),
    );
  const hour = hourIn(timezone);
  const signals: ReviewSignal[] = [];
  for (const b of buttons) {
    const byHour = new Map<number, number>();
    for (const r of started) if (r.triggerId === b.id) byHour.set(hour(r.createdAt), (byHour.get(hour(r.createdAt)) ?? 0) + 1);
    const [top] = [...byHour].sort(([h1, n1], [h2, n2]) => n2 - n1 || h1 - h2);
    if (top && top[1] >= RECURRING_STARTS)
      signals.push({
        key: `recurring-button:${b.id}`,
        kind: "recurring-button",
        triggerId: b.id,
        agentId: b.agentId,
        name: b.name,
        starts: top[1],
        hour: top[0],
        timezone,
      });
  }
  return signals;
}

/** A review's signals within a Job's tables: a table it may not work on isn't named to it. */
export function signalsWithin(output: unknown, scope: TableScope): unknown {
  return (output as ReviewSignal[]).filter((s) => s.kind !== "table-not-read" || inScope(scope, { id: s.tableId, managersOnly: !!s.managersOnly }));
}
