import { ORPCError } from "@orpc/server";
import { and, eq, inArray, or } from "drizzle-orm";
import { z } from "zod";
import { beforeRemoval } from "../agents/audit.ts";
import { calledBy } from "../audit/record.ts";
import { refuseChange, triggerTables } from "../data/managers-only.ts";
import type { Tx } from "../db/client.ts";
import { agents, schedules, triggers, workflows } from "../db/schema.ts";
import { inScope } from "../db/scope.ts";
import { lockConsults } from "../engine/consults.ts";
import type { Engine } from "../engine/engine.ts";
import { lockAgents, lockTriggers } from "../engine/step-rows.ts";
import type { Out } from "../engine/views.ts";
import { message } from "../messages/index.ts";
import { forgetConflicts } from "../plugins/conflicts.ts";
import { deleteTriggers } from "../spending/kept.ts";
import { authorize } from "./authorize.ts";
import { can } from "./permissions.ts";

// What a removed person owned, as their access ends: handed to someone who stays, themselves included, or their private items
// deleted and the rest taken by whoever removes them. Each kind with an owner (`access/kinds.ts`: agents and triggers) and the
// schedules they set; their conversations stay theirs. Other kinds join as they get an owner who decides their access.
// Their private items are touched only by someone who oversees private items, each deleted as its own delete is allowed; the
// others stay closed and stopped, as they were, and are counted left. A removal is never refused for them.

/** The choice: every item to `to`, or the private ones deleted and the others to whoever removes them. */
export const HandOver = z.union([z.strictObject({ to: z.string().min(1) }), z.strictObject({ deletePrivate: z.literal(true) })]);
export type HandOver = z.infer<typeof HandOver>;

/** What a hand-over did in a workspace, for the removal's Audit row; `leftAgents` and `leftTriggers`: private ones it left closed. */
export type HandedOver = {
  handOver: "to" | "delete";
  to: string;
  agents: number;
  triggers: number;
  schedules: number;
  deletedAgents: number;
  deletedTriggers: number;
  leftAgents: number;
  leftTriggers: number;
};

/** Who removes the person: they take what isn't handed to someone else. */
type Remover = { engine: Engine; actorId: string };
type Here = Remover & { access: { workspaceId: string } };

/**
 * Hands over what `from` owns in `workspaceIds` as `choice` says, in the removal's transaction, before its access ends; each workspace
 * in its own scope. Whoever takes them keeps a role other than Read-only in every one of them, and isn't `from`. Gives what it did by
 * workspace; `out` gets what the engine reports once committed.
 */
export async function handOver(
  tx: Tx,
  remover: Remover,
  { organizationId, workspaceIds, from, choice }: { organizationId: string; workspaceIds: string[]; from: string; choice: HandOver },
  out: Out[],
): Promise<Map<string, HandedOver>> {
  const to = "to" in choice ? choice.to : remover.actorId;
  // Whoever takes them stays: a manager removing themselves names someone else.
  for (const workspaceId of workspaceIds)
    if (to === from || !(await authorize(tx, to, organizationId, workspaceId))) throw new ORPCError("BAD_REQUEST", message("workspace.handOverRecipient"));
  const done = new Map<string, HandedOver>();
  for (const workspaceId of workspaceIds) {
    const here: Here = { ...remover, access: { workspaceId } };
    done.set(
      workspaceId,
      await inScope({ userId: remover.actorId, organizationId, workspaceId }, async () => {
        const oversees = await can(tx, workspaceId, remover.actorId, "oversee");
        const deleted = oversees && "deletePrivate" in choice ? await deletePrivate(tx, here, from, out) : { agents: 0, triggers: 0 };
        const given = await giveAway(tx, here, { from, to, withPrivate: oversees && "to" in choice });
        const left = await stillTheirs(tx, workspaceId, from);
        return {
          handOver: "to" in choice ? ("to" as const) : ("delete" as const),
          to,
          ...given,
          deletedAgents: deleted.agents,
          deletedTriggers: deleted.triggers,
          leftAgents: left.agents,
          leftTriggers: left.triggers,
        };
      }),
    );
  }
  return done;
}

/**
 * Gives `to` what `from` owns in the workspace: its Workspace agents and triggers and its schedules, and, `withPrivate`, its private ones,
 * each private trigger as a take-over gives it (`handPrivateTrigger`). On the workspace's key: none spends its new owner's subscription
 * until they take it over (`ownershipAfter`). Their private use already ended with their access (`endPersonSignIns`).
 */
async function giveAway(tx: Tx, here: Here, { from, to, withPrivate }: { from: string; to: string; withPrivate: boolean }) {
  const { workspaceId } = here.access;
  // Loaded when used: its module imports the removal paths that import this one.
  const { handPrivateTrigger } = await import("../triggers/procedures.ts");
  const given = await tx
    .update(agents)
    .set({ ownerId: to })
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.ownerId, from), withPrivate ? undefined : eq(agents.access, "workspace")))
    .returning({ id: agents.id });
  // Held as every change of a trigger takes it.
  const there = tx.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId));
  const held = await lockTriggers(tx, and(eq(triggers.ownerId, from), inArray(triggers.agentId, there)), "no key update");
  const theirs = held.length
    ? await tx
        .select({ id: triggers.id, access: triggers.access })
        .from(triggers)
        .where(
          inArray(
            triggers.id,
            held.map((t) => t.id),
          ),
        )
    : [];
  const open = theirs.filter((t) => t.access === "workspace").map((t) => t.id);
  if (open.length) await tx.update(triggers).set({ ownerId: to, workspaceKey: true }).where(inArray(triggers.id, open));
  const closed = withPrivate ? theirs.filter((t) => t.access === "private") : [];
  for (const { id } of closed) await handPrivateTrigger(tx, here, id, to, new Date());
  const flows = tx.select({ id: workflows.id }).from(workflows).where(eq(workflows.workspaceId, workspaceId));
  const scheduled = await tx
    .update(schedules)
    .set({ ownerId: to, workspaceKey: true })
    .where(and(eq(schedules.ownerId, from), inArray(schedules.workflowId, flows)))
    .returning({ id: schedules.workflowId });
  return { agents: given.length, triggers: open.length + closed.length, schedules: scheduled.length };
}

/** How many private agents and triggers `from` still owns in the workspace: left closed and stopped, as they were. */
async function stillTheirs(tx: Tx, workspaceId: string, from: string) {
  const there = tx.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId));
  const ownAgents = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.ownerId, from), eq(agents.access, "private")));
  const ownTriggers = await tx
    .select({ id: triggers.id })
    .from(triggers)
    .where(and(inArray(triggers.agentId, there), eq(triggers.ownerId, from), eq(triggers.access, "private")));
  return { agents: ownAgents.length, triggers: ownTriggers.length };
}

/** Whether `check` lets the remover make the change: a refusal leaves the item as it is. */
const allows = (check: Promise<void>) =>
  check.then(
    () => true,
    (error: unknown) => (error instanceof ORPCError ? false : Promise.reject(error)),
  );

/**
 * Deletes `from`'s private agents (with their triggers) and private triggers in the workspace that the remover may delete as their own
 * deletes allow: none that names a table the remover may not open (`refuseChange`), nor a trigger that came with a plugin, which goes
 * with it for everyone. The rest stay. The remover oversees private items.
 */
async function deletePrivate(tx: Tx, here: Here, from: string, out: Out[]): Promise<{ agents: number; triggers: number }> {
  const { workspaceId } = here.access;
  const by = calledBy(here);
  const { recordTrigger } = await import("../triggers/procedures.ts");
  // First, as the deletion takes it, then the agents, then theirs and every trigger of those agents: held before any is read as private.
  await lockConsults(tx, workspaceId);
  const privateAgents = (await lockAgents(tx, and(eq(agents.workspaceId, workspaceId), eq(agents.ownerId, from), eq(agents.access, "private")))).map(
    (a) => a.id,
  );
  const there = tx.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId));
  const reach = or(
    and(inArray(triggers.agentId, there), eq(triggers.ownerId, from)),
    privateAgents.length ? inArray(triggers.agentId, privateAgents) : undefined,
  );
  await lockTriggers(tx, reach);
  const rows = await tx
    .select({
      id: triggers.id,
      agentId: triggers.agentId,
      name: triggers.name,
      kind: triggers.kind,
      access: triggers.access,
      pluginId: triggers.pluginId,
      config: triggers.config,
      doneWhen: triggers.doneWhen,
    })
    .from(triggers)
    .where(reach);
  const agentIds: string[] = [];
  for (const id of privateAgents) {
    const tableIds = rows.filter((t) => t.agentId === id).flatMap((t) => triggerTables(t.config, t.doneWhen));
    if (await allows(refuseChange(tx, here, { agentIds: [id], tableIds }))) agentIds.push(id);
  }
  const going: typeof rows = [];
  for (const t of rows)
    if (
      t.access === "private" &&
      !privateAgents.includes(t.agentId) &&
      t.pluginId === null &&
      (await allows(refuseChange(tx, here, { agentIds: [t.agentId], tableIds: triggerTables(t.config, t.doneWhen) })))
    )
      going.push(t);
  if (agentIds.length) {
    const recordLoss = await beforeRemoval(tx, { agents: agentIds });
    await forgetConflicts(
      tx,
      rows.filter((t) => agentIds.includes(t.agentId)).map((t) => t.id),
    );
    out.push(...(await here.engine.deleteAgents(tx, by, agentIds)));
    await recordLoss(by);
  }
  const gone = await deleteTriggers(
    tx,
    workspaceId,
    going.map((t) => t.id),
  );
  for (const t of gone) await recordTrigger(tx, here, "trigger.deleted", { ...going.find((g) => g.id === t.id)!, ...t });
  return { agents: agentIds.length, triggers: gone.length };
}

/** What a removal tells its caller it left closed, by kind, across its workspaces: never which, nor their names. Nothing without a choice. */
export function leftOf(handed: Iterable<HandedOver | undefined>): { left: { agents: number; triggers: number } } | Record<string, never> {
  const all = [...handed].filter((h): h is HandedOver => h !== undefined);
  if (!all.length) return {};
  return { left: { agents: all.reduce((n, h) => n + h.leftAgents, 0), triggers: all.reduce((n, h) => n + h.leftTriggers, 0) } };
}
