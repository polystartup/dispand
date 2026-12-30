import { servedProtocol } from "@dispand/runner-protocol";
import { and, count, eq, inArray, isNull, lt, not, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import {
  agents,
  agentSkills,
  agentTools,
  harnesses,
  polls,
  questions,
  runners,
  runs,
  skillPackageTools,
  stepRuns,
  tools,
  triggers,
  user,
} from "../db/schema.ts";
import { idleChat, queuedStep } from "../engine/discovery.ts";
import { NEEDS_SIGN_IN_POLL } from "../engine/scheduler.ts";
import { ACTIVE_STEP } from "../engine/step-status.ts";
import { type RunReader, readableRun } from "../workspace/access.ts";
import type { RunnerHub } from "../runners/hub.ts";
import { errorKind } from "../log.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import { openAgent, openTrigger } from "../triggers/access.ts";
import { openAccount } from "../tools/access.ts";
import { type Access, hasRole } from "../workspace/authorize.ts";

// The Inbox's Stuck group: work that can't go on by itself and won't fail on its own, worked out at each read, so an item
// leaves by itself once its cause is gone. Nothing is stored for it.

const traces = tracer("questions");

/**
 * The tools of the workspace whose sign-in stopped working (`oauth_status` `reauthorize`), for whoever signed each in and for
 * the workspace's managers, by name, each with how many agents and triggers use it, and who signed it in and when
 * (by name, while they may still open the workspace).
 */
export function lostSignIns(db: Db, readerId: string, { workspaceId, role }: Pick<Access, "workspaceId" | "role">) {
  return inSpan(traces, "questions.lost_sign_ins", {}, errorKind, async (span) => {
    const manages = role === "owner" || role === "manager";
    // Given the tool, or a skill that requires it (its every holder gets it).
    const agentsOf = sql`select count(distinct a.agent_id) from (${db
      .select({ agent_id: agentTools.agentId })
      .from(agentTools)
      .where(eq(agentTools.toolId, tools.id))} union ${db
      .select({ agent_id: agentSkills.agentId })
      .from(agentSkills)
      .innerJoin(skillPackageTools, eq(skillPackageTools.packageId, agentSkills.packageId))
      .where(eq(skillPackageTools.toolId, tools.id))}) a where a.agent_id in (${db
      .select({ id: agents.id })
      .from(agents)
      .where(openAgent({ db, ownerId: readerId }))})`;
    const triggersOf = db
      .select({ n: count() })
      .from(triggers)
      .where(and(sql`${triggers.config}->>'toolId' = ${tools.id}`, openTrigger({ db, ownerId: readerId })));
    const rows = await db
      .select({
        id: tools.id,
        name: tools.name,
        signedInAt: tools.signedInAt,
        signedInBy: user.name,
        agents: sql<number>`(${agentsOf})`.mapWith(Number),
        triggers: sql<number>`(${triggersOf})`.mapWith(Number),
      })
      .from(tools)
      .leftJoin(user, and(eq(user.id, tools.signedInBy), hasRole(db, tools.signedInBy, tools.workspaceId)))
      .where(
        and(
          eq(tools.workspaceId, workspaceId),
          eq(tools.auth, "oauth"),
          eq(tools.oauthStatus, "reauthorize"),
          manages ? undefined : eq(tools.signedInBy, readerId),
          // Only one they can use: signing in again takes it.
          openAccount({ db, ownerId: readerId }),
        ),
      )
      .orderBy(tools.name, tools.id);
    span.setAttribute("dispand.stuck.sign_ins", rows.length);
    return rows;
  });
}

/** Of `toolIds`, those `lostSignIns` lists for the reader: a setup's step for one of them is left to the Stuck group. */
export async function lostAmong(db: Db, readerId: string, access: Pick<Access, "workspaceId" | "role">, toolIds: string[]) {
  if (!toolIds.length) return new Set<string>();
  const manages = access.role === "owner" || access.role === "manager";
  const rows = await db
    .select({ id: tools.id })
    .from(tools)
    .where(
      and(
        inArray(tools.id, toolIds),
        eq(tools.workspaceId, access.workspaceId),
        eq(tools.auth, "oauth"),
        eq(tools.oauthStatus, "reauthorize"),
        manages ? undefined : eq(tools.signedInBy, readerId),
        // Only one they can use: signing in again takes it.
        openAccount({ db, ownerId: readerId }),
      ),
    );
  return new Set(rows.map((r) => r.id));
}

/** How long a runner holds work back before it is stuck: a restart or a short network loss stays out of the Inbox. */
export const HELD_FOR_MS = 15 * 60_000;

/** A step's runner is its session's, or its harness's (joined) while it waits to start (a session it had before isn't reopened there). */
const stepRunner = sql`case when ${stepRuns.status} = 'pending' then ${harnesses.runnerId} else coalesce(${stepRuns.runnerId}, ${harnesses.runnerId}) end`;
/** A step of an open Job (joined) that goes on only with its runner: not a chat whose turn ended, which waits for nobody. */
const needsRunner = and(
  notInArray(runs.status, ["succeeded", "failed"]),
  // Queued for one of its harness's slots too.
  or(inArray(stepRuns.status, ACTIVE_STEP), queuedStep),
  not(idleChat!),
  // One that waits for a person's answer waits for them, not the runner (once answered, it does).
  sql`not exists (select 1 from ${questions} where ${questions.stepRunId} = ${stepRuns.id} and ${questions.status} = 'pending')`,
  isNull(runners.revokedAt),
);

/** The name of a runner that isn't connected while a step of the run needs it, as its page says; null for none. */
export async function awaitedRunner(db: Db, hub: Pick<RunnerHub, "isOnline">, runId: string): Promise<string | null> {
  const rows = await db
    .selectDistinct({ id: runners.id, name: runners.name })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .leftJoin(harnesses, eq(harnesses.id, stepRuns.harnessId))
    .innerJoin(runners, eq(runners.id, stepRunner))
    .where(and(eq(runs.id, runId), needsRunner))
    .orderBy(runners.name, runners.id);
  return rows.find((r) => !hub.isOnline(r.id))?.name ?? null;
}

/**
 * For the workspace's managers, the runners that hold work back: not connected (offline, or refused for its protocol
 * version) for `HELD_FOR_MS` or more while open Jobs have a step on them (a chat whose turn ended waits for nobody), each with
 * how many of those Jobs the reader may read (only those: how much private work there is isn't said), and since when (its
 * last disconnection, or its pairing if it never connected). None for anyone else.
 */
export function heldRunners(reader: RunReader, hub: Pick<RunnerHub, "isOnline">, { workspaceId, role }: Pick<Access, "workspaceId" | "role">) {
  const { db } = reader;
  return inSpan(traces, "questions.held_runners", {}, errorKind, async (span) => {
    if (role !== "owner" && role !== "manager") return [];
    const since = sql<Date>`coalesce(${runners.lastSeenAt}, ${runners.createdAt})`.mapWith(runners.createdAt);
    const rows = await db
      .select({
        id: runners.id,
        name: runners.name,
        since,
        protocolVersion: runners.protocolVersion,
        jobs: sql<number>`count(distinct case when ${readableRun(reader)} then ${runs.id} end)`.mapWith(Number),
      })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .leftJoin(harnesses, eq(harnesses.id, stepRuns.harnessId))
      .innerJoin(runners, eq(runners.id, stepRunner))
      .where(and(eq(runs.workspaceId, workspaceId), eq(runners.workspaceId, workspaceId), needsRunner, lt(since, new Date(Date.now() - HELD_FOR_MS))))
      .groupBy(runners.id)
      .orderBy(runners.name, runners.id);
    const held = rows
      .filter((r) => !hub.isOnline(r.id))
      .map(({ protocolVersion, ...r }) => ({ ...r, refused: protocolVersion !== null && !servedProtocol(protocolVersion) }));
    span.setAttribute("dispand.stuck.runners", held.length);
    return held;
  });
}

/** How many polls in a row failed or were skipped before a poll is stuck: one or two is a server's bad minute. */
export const POLLS_MISSED = 3;

/**
 * The enabled polls of the workspace whose last `POLLS_MISSED` polls failed or were skipped, for the trigger's person (who
 * last saved it) and the workspace's managers, by name: whether all of them failed (rather than some skipped), and when the
 * last one was.
 */
export function failingPolls(db: Db, readerId: string, { workspaceId, role }: Pick<Access, "workspaceId" | "role">) {
  return inSpan(traces, "questions.failing_polls", {}, errorKind, async (span) => {
    const manages = role === "owner" || role === "manager";
    // Its latest polls that came to something (`calling` is one under way).
    const last = sql`(select ${polls.status} as status, ${polls.at} as at from ${polls} where ${polls.triggerId} = ${triggers.id}
      and ${polls.status} <> 'calling' order by ${polls.at} desc limit ${POLLS_MISSED})`;
    const missed = sql<number>`(select count(*) from ${last} l where l.status in ('failed', 'skipped'))`.mapWith(Number);
    // Skipped for its tool's lost sign-in, which the reader has as its own item (`lostSignIns`): that one says what to do.
    const lastMessage = sql`(select ${polls.message} from ${polls} where ${polls.triggerId} = ${triggers.id} and ${polls.status} <> 'calling' order by ${polls.at} desc limit 1)`;
    const signInListed = sql`exists (select 1 from ${tools} where ${tools.id} = ${triggers.config}->>'toolId' and ${tools.oauthStatus} = 'reauthorize'
      ${manages ? sql`` : sql`and ${tools.signedInBy} = ${readerId}`})`;
    const rows = await db
      .select({
        id: triggers.id,
        name: triggers.name,
        agentId: triggers.agentId,
        failed: sql<boolean>`(select count(*) from ${last} l where l.status = 'failed') = ${POLLS_MISSED}`,
        at: sql<Date>`(select max(l.at) from ${last} l)`.mapWith(polls.at),
      })
      .from(triggers)
      .innerJoin(agents, eq(agents.id, triggers.agentId))
      .where(
        and(
          eq(agents.workspaceId, workspaceId),
          eq(triggers.kind, "poll"),
          eq(triggers.enabled, true),
          manages ? undefined : eq(triggers.ownerId, readerId),
          openTrigger({ db, ownerId: readerId }),
          sql`${missed} = ${POLLS_MISSED}`,
          sql`not (${lastMessage} is not distinct from ${NEEDS_SIGN_IN_POLL} and ${signInListed})`,
        ),
      )
      .orderBy(triggers.name, triggers.id);
    span.setAttribute("dispand.stuck.polls", rows.length);
    return rows;
  });
}
