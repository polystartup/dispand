import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { agentIdsOf } from "../workflows/model.ts";
import { accessible } from "../access/check.ts";
import { ownersAlone } from "../access/kinds.ts";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { closedAgents, privateTo } from "../engine/problems.ts";
import { agents, schedules, tools, triggers, user, workflowVersions, workflows } from "../db/schema.ts";
import { type AccessHeldPayload, closeAccessHeld, accessAddressee, openAccessHeld, openAccessItems, retireAccessHeld } from "../spending/items.ts";
import { hasRole } from "../workspace/authorize.ts";
import { type AccessHeld, accessHeld, openAgent, openTrigger, recordedName } from "./access.ts";

// A trigger whose owner, still in the workspace, may no longer open it or its agent: its work waits (`Scheduler.room`, a schedule's
// claim), as a budget's hold keeps it, with the same caps; its owner is told once, and the item closes as a tick finds access back.

type Held = Pick<typeof triggers.$inferSelect, "id" | "name" | "kind" | "access" | "agentId" | "ownerId" | "config">;

const audited = (workspaceId: string, trigger: Held, action: "trigger.held" | "trigger.released") => ({
  workspaceId,
  ownerId: trigger.ownerId,
  actor: { type: "scheduler" as const },
  action,
  resource: { type: "trigger" as const, id: trigger.id },
  details: { agentId: trigger.agentId, triggerName: recordedName(trigger), triggerKind: trigger.kind, reason: "accessLost" as const },
});

/** Its agent's workspace, and who manages that agent's access: its owner. */
const agentOf = async (tx: Tx, agentId: string) =>
  (await tx.select({ workspaceId: agents.workspaceId, ownerId: agents.ownerId }).from(agents).where(eq(agents.id, agentId)))[0];

/** Its work waits for access: the first time, its owner's item says what they may no longer open and whom to ask, and `trigger.held`. */
export async function waitForAccess(tx: Tx, trigger: Held, held: AccessHeld, now: Date): Promise<void> {
  const agent = await agentOf(tx, trigger.agentId);
  if (!agent || !trigger.ownerId) return;
  // A poll's account: who manages its access, its owner, is whom to ask, as of an agent.
  const toolId = held === "account" ? (trigger.config as { toolId: string }).toolId : null;
  const account = toolId ? (await tx.select({ ownerId: tools.ownerId }).from(tools).where(eq(tools.id, toolId)))[0] : undefined;
  const closed =
    held === "agent"
      ? { kind: "agent" as const, id: trigger.agentId }
      : toolId
        ? { kind: "account" as const, id: toolId }
        : { kind: "trigger" as const, id: trigger.id };
  const ask = held === "agent" ? agent.ownerId : (account?.ownerId ?? null);
  const payload = { source: { kind: "trigger" as const, triggerId: trigger.id }, closed, ask, openedAt: now.toISOString() };
  if (await openAccessHeld(tx, agent.workspaceId, trigger.ownerId, payload, now)) await recordAudit(tx, audited(agent.workspaceId, trigger, "trigger.held"));
}

/** Access is back, or the trigger stands no longer: its item closes, and `trigger.released`, if it was held. Whether one closed. */
export async function accessBack(tx: Tx, trigger: Held, now: Date): Promise<boolean> {
  const agent = await agentOf(tx, trigger.agentId);
  if (!agent || !(await closeAccessHeld(tx, agent.workspaceId, { kind: "trigger", triggerId: trigger.id }, now))) return false;
  await recordAudit(tx, audited(agent.workspaceId, trigger, "trigger.released"));
  return true;
}

/** As many as a claim takes at once (`Scheduler`'s batch), so the sweep never holds a tick's claims back for long. */
const SETTLE_BATCH = 20;

/**
 * Ends the access items whose reason went while no claim visits their source: one deleted, turned off or handed to someone else, or
 * a trigger whose owner may open it and its agent again while nothing makes a claim take it (a hold set by hand, a schedule's next
 * time far off, a Take next list with nothing to pick). A batch at a time from after id `after`, each in its own transaction, its
 * trigger locked as a claim locks it (`lock`), skipped while another holds it; each addressee whose Inbox changed is told (`ended`). Where the next batch
 * starts: from the first again once all were visited.
 */
export async function settleAccessItems(
  db: Db,
  now: Date,
  lock: (tx: Tx, triggerId: string) => Promise<boolean>,
  { after = "", ended }: { after?: string; ended: (workspaceId: string, addresseeId: string) => void },
): Promise<string> {
  const batch = await openAccessItems(db, after, SETTLE_BATCH);
  for (const q of batch) {
    const { source } = q.payload as AccessHeldPayload;
    const done = await db.transaction((tx) =>
      source.kind === "trigger" ? settleTrigger(tx, source.triggerId, now, lock) : settleSchedule(tx, source.workflowId),
    );
    // Told as it commits: a later one's failure leaves none of those before it untold.
    if (done && q.addresseeId) ended(q.workspaceId, q.addresseeId);
  }
  return batch.length < SETTLE_BATCH ? "" : batch.at(-1)!.id;
}

async function settleTrigger(tx: Tx, triggerId: string, now: Date, lock: (tx: Tx, triggerId: string) => Promise<boolean>) {
  const [there] = await tx.select({ id: triggers.id }).from(triggers).where(eq(triggers.id, triggerId));
  // Deleted, its agent's deletion included, which records its end: its Audit row would show what a private one's hides.
  if (!there) return (await retireAccessHeld(tx, "trigger", [triggerId])) > 0;
  if (!(await lock(tx, triggerId))) return false;
  const [t] = await tx.select().from(triggers).where(eq(triggers.id, triggerId)).for("no key update", { skipLocked: true });
  if (!t) return false;
  // Read under its lock, which a claim's change of who it is for takes too (`openAccessHeld`).
  const addressee = await accessAddressee(tx, t.id);
  if (addressee === undefined) return false;
  // On and still theirs: closed once they may open it again.
  if (t.enabled && t.ownerId === addressee) return !(await accessHeld(tx, t)) && accessBack(tx, t, now);
  // Off, which refused what waited, or handed to someone else, told in turn if their claim finds it held.
  if (!(await retireAccessHeld(tx, "trigger", [t.id]))) return false;
  const agent = await agentOf(tx, t.agentId);
  if (agent) await recordAudit(tx, { ...audited(agent.workspaceId, t, "trigger.released"), ownerId: addressee });
  return true;
}

/** A workflow's schedule removed or turned off; one on is visited again while it waits (`ACCESS_RECHECK_MS`), which closes its item. */
async function settleSchedule(tx: Tx, workflowId: string) {
  const [s] = await tx.select({ enabled: schedules.enabled }).from(schedules).where(eq(schedules.workflowId, workflowId));
  return !s?.enabled && (await retireAccessHeld(tx, "workflow", [workflowId])) > 0;
}

/**
 * Whether a workflow's schedule waits for its person to get access back: they are still in its workspace and may no longer open the
 * workflow. Its item names who manages the workflow's access (its owner) and opens once; with access back, it closes.
 */
export async function scheduleWaits(tx: Tx, schedule: { workflowId: string; ownerId: string | null }, now: Date): Promise<boolean> {
  const [w] = await tx
    .select({
      workspaceId: workflows.workspaceId,
      ownerId: workflows.ownerId,
      access: workflows.access,
      def: workflowVersions.def,
      here: schedule.ownerId ? hasRole(tx, schedule.ownerId, workflows.workspaceId) : sql<boolean>`false`,
      opens: schedule.ownerId ? accessible("workflow", { db: tx, ownerId: schedule.ownerId }, "view") : sql<boolean>`true`,
    })
    .from(workflows)
    .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
    .where(and(eq(workflows.id, schedule.workflowId), isNull(workflows.archivedAt)));
  if (!w) return false;
  // A Private workflow whose owner left: no item, its fire refused at each time (`workflows.ownerLeft`) until they are back.
  if (ownersAlone(w) && !w.here) return false;
  const source = { kind: "workflow" as const, workflowId: schedule.workflowId };
  // The workflow itself, else an agent of the version it would run made private by someone else, as that run's check finds it.
  // Its agents held as they are until the fire, which checks them again (`runRefusal`): one made private meanwhile waits for that.
  if (w.here && w.opens)
    await tx
      .select({ id: agents.id })
      .from(agents)
      .where(inArray(agents.id, agentIdsOf(w.def)))
      .for("share");
  // Their own private agent waits on nobody else: its run is refused, as one started by hand.
  const agent = !w.here || !w.opens ? undefined : (await closedAgents(tx, w.workspaceId, w.def, privateTo(w))).find((a) => a.ownerId !== schedule.ownerId);
  const held =
    !w.here || !schedule.ownerId
      ? null
      : !w.opens
        ? { kind: "workflow" as const, id: schedule.workflowId, ask: w.ownerId }
        : agent
          ? { kind: "agent" as const, id: agent.id, ask: agent.ownerId }
          : null;
  // Audited as a schedule's other changes are, under `trigger.*` (`trigger.workflowSchedule`).
  const audit = (action: "trigger.held" | "trigger.released") =>
    recordAudit(tx, {
      workspaceId: w.workspaceId,
      ownerId: schedule.ownerId,
      actor: { type: "scheduler" },
      action,
      resource: { type: "workflow", id: schedule.workflowId },
      details: { reason: "accessLost" },
    });
  if (!held || !schedule.ownerId) {
    if (await closeAccessHeld(tx, w.workspaceId, source, now)) await audit("trigger.released");
    return false;
  }
  const { ask, ...closed } = held;
  if (await openAccessHeld(tx, w.workspaceId, schedule.ownerId, { source, closed, ask, openedAt: now.toISOString() }, now)) await audit("trigger.held");
  return true;
}

/**
 * What an access item tells `readerId`, read now: its trigger's or workflow's name, the agent's only while they may open it, and
 * whom to ask while that person may still open the workspace and the reader may know whose it is. Null for a name they may not read.
 */
export async function accessWords(db: Db | Tx, workspaceId: string, p: AccessHeldPayload, readerId: string, oversees: boolean) {
  const reader = { db, ownerId: readerId };
  const one = async (q: Promise<{ name: string }[]>) => (await q)[0]?.name ?? null;
  const name =
    p.source.kind === "trigger"
      ? await one(
          db
            .select({ name: triggers.name })
            .from(triggers)
            .where(and(eq(triggers.id, p.source.triggerId), openTrigger(reader))),
        )
      : await one(
          db
            .select({ name: workflows.name })
            .from(workflows)
            .where(and(eq(workflows.id, p.source.workflowId), accessible("workflow", reader, "view"))),
        );
  const agent =
    p.closed.kind === "agent"
      ? await one(
          db
            .select({ name: agents.name })
            .from(agents)
            .where(and(eq(agents.id, p.closed.id), openAgent(reader))),
        )
      : null;
  // Whose a private agent, workflow or account is, only to who may open it or holds Oversee now (`oversees`): anyone else is told to
  // ask a manager. An account they can't use isn't named to them (`tools/access.ts`), nor whose it is.
  const opens = p.closed.kind === "agent" ? agent !== null : p.closed.kind === "workflow" ? name !== null : p.closed.kind !== "account";
  const ask =
    p.ask && (opens || oversees)
      ? await one(
          db
            .select({ name: user.name })
            .from(user)
            .where(and(eq(user.id, p.ask), hasRole(db, p.ask, workspaceId))),
        )
      : null;
  return { name, agent, ask };
}
