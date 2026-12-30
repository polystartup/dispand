import { and, count, eq, isNull, max, min, type SQL, sql } from "drizzle-orm";
import { opensWorkflow, recordedWorkflowName } from "../workflows/names.ts";
import { recordAudit } from "../audit/record.ts";
import type { Db } from "../db/client.ts";
import { agents, eventFires, events, pollItems, schedules, triggers, user, workflows, workspaces } from "../db/schema.ts";
import { deferredEventFire, deferredPollItem, dueSchedule, dueTriggerTime, pollFull } from "../engine/discovery.ts";
import { notJob, permittedTo } from "../rpc/context.ts";
import { closeAutomationsHeld, openAutomationsHeld } from "../spending/items.ts";
import type { WhatWaits } from "../spending/waits.ts";
import { latestFireBetween, nextFireAfter } from "../workflows/schedule.ts";
import { openTrigger, recordedNameSql, type TriggerReader } from "../triggers/access.ts";
import { hasRole } from "./authorize.ts";
import { refuseHeld } from "./gate.ts";

// The automations hold (`workspace/gate.ts`): a manager puts on hold everything of the workspace that starts by itself, and
// releases it; what waits meanwhile, as the banner counts it and "See what waits" lists it.

/** Whether trigger `triggers` would start a Job for event `events`, not matched yet: `watches` in `engine/scheduler.ts` as a condition, less its own agent's writes. */
const watched = sql`${triggers.config}->>'tableId' = ${events.tableId}
  and coalesce(${triggers.config}->'take', 'null') = 'null'
  and ${triggers.config}->'operations' @> to_jsonb(${events.operation})
  and (${events.operation} <> 'updated' or ${triggers.config}->'fields' is null
    or exists (select 1 from jsonb_array_elements(${triggers.config}->'fields') field where ${events.changedFieldIds} @> field))
  and ${events.actorAgentId} is distinct from ${triggers.agentId}`;

/**
 * What a workspace's enabled triggers and schedules have waiting, by trigger, oldest first: a schedule is one, however many times it missed.
 * Of the triggers `open` to the reader (`openTrigger`) alone, and the workflows `openFlow` to them (`opensWorkflow`): nothing of another
 * person's private one, to who manages the workspace either.
 */
export async function automationsWait(
  db: Db,
  workspaceId: string,
  open: SQL,
  openFlow: SQL,
  now = new Date(),
): Promise<Pick<WhatWaits, "items"> & Required<Pick<WhatWaits, "schedules">>> {
  const ours = and(eq(agents.workspaceId, workspaceId), eq(triggers.enabled, true), open);
  // Private names as records leave them (`recordedNameSql`): the reader's own come back where they are told (`privateTriggers`).
  const of = { triggerId: triggers.id, name: recordedNameSql, n: count() };
  const polled = await db
    .select({ ...of, first: min(pollItems.firstSeen), last: max(pollItems.firstSeen) })
    .from(pollItems)
    .innerJoin(triggers, eq(triggers.id, pollItems.triggerId))
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(ours, deferredPollItem))
    .groupBy(triggers.id);
  // Changes matched before the hold, past a cap or behind a Job, then those since, which wait unmatched.
  const deferred = await db
    .select({ ...of, first: min(eventFires.createdAt), last: max(eventFires.createdAt) })
    .from(eventFires)
    .innerJoin(triggers, eq(triggers.id, eventFires.triggerId))
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(ours, deferredEventFire))
    .groupBy(triggers.id);
  const changed = await db
    .select({ ...of, first: min(events.createdAt), last: max(events.createdAt) })
    .from(events)
    .innerJoin(agents, eq(agents.workspaceId, events.workspaceId))
    .innerJoin(triggers, and(eq(triggers.agentId, agents.id), eq(triggers.kind, "primitive")))
    .where(and(ours, isNull(events.processedAt), watched))
    .groupBy(triggers.id);
  const items = new Map<string, WhatWaits["items"][number]>();
  for (const [rows, kind] of [
    [polled, "pollItems"],
    [[...deferred, ...changed], "tableChanges"],
  ] as const)
    for (const { triggerId, name, n, first, last } of rows) {
      const at = items.get(triggerId) ?? {
        triggerId,
        name,
        pollItems: 0,
        tableChanges: 0,
        firstSeen: first!,
        lastSeen: last!,
        pollItemIds: [],
        tableChangeIds: [],
      };
      at[kind] += n;
      if (first! < at.firstSeen) at.firstSeen = first!;
      if (last! > at.lastSeen) at.lastSeen = last!;
      items.set(triggerId, at);
    }
  return {
    items: [...items.values()].sort((a, b) => a.firstSeen.getTime() - b.firstSeen.getTime()),
    schedules: await schedulesMissed(db, workspaceId, now, open, openFlow),
  };
}

/** What the banner counts at most: past it, it says so and reads no more. */
export const MAX_COUNTED = 1000;

/**
 * How many items and changes wait (`automationsWait`'s, one more than `MAX_COUNTED` at most) and since when the oldest does, of the triggers
 * `open` to the reader (`openTrigger`), all when none given.
 * Every open page asks: each kind is read oldest first, by its index, until there are enough, whatever waits beyond. Changes are
 * read up to there before they are matched, so those no trigger watches count too: `partial`, more of them may wait unread.
 */
export const waitingCounted = (workspaceId: string, open: SQL = sql`true`) => {
  const enough = MAX_COUNTED + 1;
  const ours = sql`select ${triggers.id} from ${triggers} join ${agents} on ${agents.id} = ${triggers.agentId}
    where ${agents.workspaceId} = ${workspaceId} and ${triggers.enabled} and ${open}`;
  return sql`with unmatched as materialized (
    select ${events.createdAt}, ${events.tableId}, ${events.operation}, ${events.changedFieldIds}, ${events.actorAgentId} from ${events}
    where ${events.workspaceId} = ${workspaceId} and ${events.processedAt} is null order by ${events.createdAt} limit ${enough})
  select count(*)::int as n, (extract(epoch from min(at)) * 1000)::float8 as oldest,
    (select count(*) from unmatched) >= ${enough} as partial from (select at from (
    (select ${pollItems.firstSeen} as at from ${pollItems} where ${deferredPollItem} and ${pollItems.triggerId} in (${ours}) order by at limit ${enough})
    union all
    (select ${eventFires.createdAt} as at from ${eventFires} where ${deferredEventFire} and ${eventFires.triggerId} in (${ours}) order by at limit ${enough})
    union all
    (select ${events.createdAt} as at from unmatched ${events}
      cross join lateral (select 1 from ${triggers} join ${agents} on ${agents.id} = ${triggers.agentId}
        where ${agents.workspaceId} = ${workspaceId} and ${triggers.enabled} and ${triggers.kind} = 'primitive' and ${watched} and ${open} offset 0) watching)
  ) waiting order by at limit ${enough}) counted`;
};

/** The enabled schedules (of the triggers `open` and the workflows `openFlow` to a reader, when given) with a time missed since they were last looked at, and the first one, since when each waits: due alone isn't enough, as a budget's change makes every one due (`BudgetHolds.budgetChanged`). */
async function schedulesMissed(db: Db, workspaceId: string, now: Date, open?: SQL, openFlow?: SQL): Promise<NonNullable<WhatWaits["schedules"]>> {
  const due = [
    ...(await db
      .select({ id: triggers.id, name: recordedNameSql, config: triggers.config, checked: triggers.lastCheckedAt })
      .from(triggers)
      .innerJoin(agents, eq(agents.id, triggers.agentId))
      .where(and(eq(agents.workspaceId, workspaceId), dueTriggerTime(db, "schedule", now), open))),
    ...(await db
      .select({
        id: workflows.id,
        name: recordedWorkflowName,
        config: { cron: schedules.cron, timezone: schedules.timezone },
        checked: schedules.lastCheckedAt,
      })
      .from(schedules)
      .innerJoin(workflows, eq(workflows.id, schedules.workflowId))
      .where(and(eq(workflows.workspaceId, workspaceId), isNull(workflows.archivedAt), dueSchedule(db, now), openFlow))),
  ];
  const missed = due.flatMap(({ id, name, config, checked }) => {
    if (!("cron" in config) || !checked) return [];
    try {
      if (!latestFireBetween(config.cron, config.timezone, checked, now)) return [];
      return [{ id, name, since: nextFireAfter(config.cron, config.timezone, checked) }];
    } catch {
      // Its times can't be read now: the scheduler starts nothing for it either, and logs it (`dueTimes`).
      return [];
    }
  });
  return missed.sort((a, b) => a.since.getTime() - b.since.getTime());
}

/** What every page of a workspace whose automations are on hold says: since when, who held them, how much waits, and the polls that stopped reading. All null while they aren't. */
export async function automationsHold(db: Db, workspaceId: string, reader: TriggerReader, now = new Date()) {
  const [row] = await db
    .select({ at: workspaces.automationsHeldAt, by: user.name })
    .from(workspaces)
    // By name while they may still open the workspace, as whoever closed a notice (`answererOf`).
    .leftJoin(user, and(eq(user.id, workspaces.automationsHeldBy), hasRole(db, user.id, workspaceId)))
    .where(eq(workspaces.id, workspaceId));
  if (!row?.at) return { automationsHeldAt: null, automationsHeldBy: null, waiting: null };
  const [counted] = (
    (await db.execute(waitingCounted(workspaceId, openTrigger(reader)))) as unknown as {
      rows: { n: number; oldest: number | null; partial: boolean }[];
    }
  ).rows;
  const missed = await schedulesMissed(db, workspaceId, now, openTrigger(reader), opensWorkflow(reader));
  const stopped = await db
    .select({ name: triggers.name })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    // By name only those the reader may open (`openTrigger`): a private trigger's, or a private agent's, are its owner's.
    .where(and(eq(agents.workspaceId, workspaceId), eq(triggers.kind, "poll"), eq(triggers.enabled, true), openTrigger(reader), pollFull))
    .orderBy(triggers.name);
  const since = [...(counted!.oldest === null ? [] : [counted!.oldest]), ...missed.map((s) => s.since.getTime())];
  const count = counted!.n + missed.length;
  return {
    automationsHeldAt: row.at,
    automationsHeldBy: row.by,
    waiting: {
      count: Math.min(count, MAX_COUNTED),
      /** More wait than it counts. */
      more: count > MAX_COUNTED,
      /** It counts fewer, but read only the oldest changes: more may wait, and since longer than `oldest`. */
      atLeast: counted!.partial && count <= MAX_COUNTED,
      oldest: since.length ? new Date(Math.min(...since)) : null,
      stoppedPolls: stopped.map((t) => t.name),
    },
  };
}

/**
 * Holds or releases every automation of the workspace, for a person who manages it, with one notice to the other managers. Refused
 * while the workspace itself is held, read again under its row's lock. Asked again, it changes and records nothing. Released, the next tick's
 * claims take what waited, as after a trigger's own hold: never `released_at`, whose re-drain would cut what ran on meanwhile as a restart does.
 */
const setAutomationsHeld = (hold: boolean) =>
  permittedTo("budgets")
    .use(notJob)
    .handler(async ({ context }) => {
      const { workspaceId } = context.access;
      const userId = context.actorId;
      const now = context.now?.() ?? new Date();
      const changed = await context.db.transaction(async (tx) => {
        const here = eq(workspaces.id, workspaceId);
        const [found] = await tx.select({ at: workspaces.automationsHeldAt }).from(workspaces).where(here).for("no key update");
        await refuseHeld(tx, here);
        if (!!found?.at === hold) return false;
        await tx
          .update(workspaces)
          .set(hold ? { automationsHeldAt: now, automationsHeldBy: userId } : { automationsHeldAt: null, automationsHeldBy: null })
          .where(here);
        await recordAudit(tx, {
          workspaceId,
          ownerId: userId,
          actor: { type: "user", userId },
          action: hold ? "workspace.automationsHeld" : "workspace.automationsReleased",
          resource: { type: "workspace", id: workspaceId },
          details: {},
        });
        await (hold ? openAutomationsHeld : closeAutomationsHeld)(tx, workspaceId, userId, now);
        return true;
      });
      if (changed) context.engine.questionChanged(workspaceId);
      return { held: hold };
    });

export const automations = { holdAutomations: setAutomationsHeld(true), releaseAutomations: setAutomationsHeld(false) };
