import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { recordAudit, type calledBy } from "../audit/record.ts";
import type { Db } from "../db/client.ts";
import { agents, messages, runs, setupSteps } from "../db/schema.ts";
import { lockRun } from "../engine/step-rows.ts";
import { errorKind } from "../log.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { agentNameFor } from "../triggers/access.ts";
import { readableIds, readableRun } from "../workspace/access.ts";
import type { Access } from "../workspace/authorize.ts";
import type { PlatformApp } from "./call.ts";
import { type Readiness, readinessOf } from "./readiness.ts";
import { nextStep } from "./setup-next.ts";
import { heldRunners, lostAmong } from "../questions/stuck.ts";

// A person's setups in the Inbox: one entry per conversation of theirs that waits for them (`nextStep`), worked out from
// the setup at each read, so it can't disagree with its card. Stored: only when they said "Not now".

const traces = tracer("platform");
const counts = meter("platform");

type SetupEntry = { runId: string; agent: { id: string; name: string }; at: Date; setup: Readiness };

/**
 * The setups of `ownerId`'s conversations in the workspace that wait for them, the latest first: what the Inbox lists and the
 * bell counts. Not one whose person said "Not now", nor one its agent can't go on with (deleted, or the conversation's content removed).
 */
export function setupsWaiting(
  app: Pick<PlatformApp, "db" | "tools"> & { hub: Pick<PlatformApp["hub"], "isOnline"> },
  ownerId: string,
  { workspaceId, role }: Pick<Access, "workspaceId" | "role">,
): Promise<SetupEntry[]> {
  return inSpan(traces, "platform.setups_waiting", {}, errorKind, async (span) => {
    const cards = await setupCards(app.db, ownerId, workspaceId);
    const setups = await readinessOf(
      app,
      workspaceId,
      cards.map((c) => c.runId),
      ownerId,
    );
    const manages = role === "owner" || role === "manager";
    const signIns = [...setups.values()].flatMap((r) => r.steps.flatMap((st) => ("toolId" in st && st.kind === "tool-sign-in" ? [st.toolId] : [])));
    // What the Stuck group lists for this reader (`questions/stuck.ts`), a sign-in that stopped working or a runner that holds
    // work back, is its item there: its step is left out here.
    const lost = await lostAmong(app.db, ownerId, { workspaceId, role }, signIns);
    const askRunner = [...setups.values()].some((r) => r.steps.some((st) => "runnerId" in st && st.runnerId !== undefined));
    const held = new Set(askRunner ? (await heldRunners({ db: app.db, job: undefined, ownerId }, app.hub, { workspaceId, role })).map((r) => r.id) : []);
    const stuck = (st: Readiness["steps"][number]) =>
      ("toolId" in st && st.kind === "tool-sign-in" && lost.has(st.toolId)) || ("runnerId" in st && st.runnerId !== undefined && held.has(st.runnerId));
    const left = cards
      .map((c) => {
        const setup = setups.get(c.runId)!;
        const steps = setup.steps.filter((st) => !stuck(st));
        return { ...c, setup: steps.length === setup.steps.length ? setup : { ...setup, steps } };
      })
      .filter((c) => nextStep(c.setup, manages));
    // Several statements: asked again after the last one, as `stillReadable` does for one run.
    const readable = await readableIds(
      { db: app.db, ownerId },
      left.map((c) => c.runId),
    );
    const waiting = left.filter((c) => readable.has(c.runId));
    span.setAttribute("dispand.setup.waiting", waiting.length);
    return waiting;
  });
}

/**
 * `ownerId`'s conversations in the workspace with a setup card, not put off nor emptied, each with when it last asked, the
 * latest first. Their cards are found through their own index (`messages_setup_card_idx`): each count reads them, never
 * every message of the person's conversations.
 */
export function setupCards(db: Db, ownerId: string, workspaceId: string) {
  const asked = db
    .select({ at: sql`max(${setupSteps.createdAt})` })
    .from(setupSteps)
    .where(eq(setupSteps.runId, runs.id));
  const at = sql<Date>`greatest(${messages.createdAt}, (${asked}))`.mapWith(messages.createdAt);
  return (
    db
      .select({ runId: runs.id, agent: { id: agents.id, name: agentNameFor({ db, ownerId }) }, at })
      .from(runs)
      .innerJoin(agents, eq(agents.id, runs.agentId))
      // Its card: one per conversation (`addSetupCard`).
      .innerJoin(messages, and(eq(messages.runId, runs.id), eq(messages.role, "tool"), sql`${messages.result}->>'kind' = 'setup'`))
      .where(
        and(
          eq(runs.workspaceId, workspaceId),
          eq(runs.ownerId, ownerId),
          eq(runs.conversationId, runs.id),
          isNull(runs.contentRemovedAt),
          isNull(runs.setupPostponedAt),
          readableRun({ db, ownerId }),
        ),
      )
      .orderBy(desc(at), desc(runs.id))
  );
}

/** "Not now": takes the setup of `runId` out of its person's Inbox and bell, until its agent asks for something new (`setupAsksAgain`). */
export async function postponeSetup(app: Pick<PlatformApp, "db" | "engine">, caller: ReturnType<typeof calledBy>, runId: string): Promise<void> {
  await app.db.transaction(async (tx) => {
    // With the agent's own steps in order: one it asks for after this brings the setup back.
    await lockRun(tx, runId);
    const [changed] = await tx
      .update(runs)
      .set({ setupPostponedAt: new Date() })
      .where(and(eq(runs.id, runId), isNull(runs.setupPostponedAt)))
      .returning({ id: runs.id });
    // Said already, from another window.
    if (!changed) return;
    await recordAudit(tx, { ...caller, jobId: runId, action: "conversation.setupPostponed", resource: { type: "job", id: runId } });
    counts.counter("dispand.setup.postponed").add(1);
  });
  app.engine.attentionChanged(caller.workspaceId, caller.ownerId);
}

/** The agent asks its person for something new in this setup: it is in their Inbox again, whatever they said before. */
export async function setupAsksAgain(db: Pick<PlatformApp["db"], "update">, runId: string): Promise<void> {
  await db
    .update(runs)
    .set({ setupPostponedAt: null })
    .where(and(eq(runs.id, runId), isNotNull(runs.setupPostponedAt)));
}
