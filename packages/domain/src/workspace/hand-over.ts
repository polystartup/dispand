import { ORPCError } from "@orpc/server";
import { retireAccessHeld } from "../spending/items.ts";
import { and, count, desc, eq, inArray, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { byListAt } from "../access/kinds.ts";
import { beforeRemoval } from "../agents/audit.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { refuseChange, refuseWorkflow, triggerTables } from "../data/managers-only.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  accessGrants,
  agents,
  harnesses,
  pages,
  pageVersions,
  runners,
  runs,
  schedules,
  triggers,
  widgets,
  workflows,
  workflowVersions,
} from "../db/schema.ts";
import { inScope } from "../db/scope.ts";
import { lockConsults } from "../engine/consults.ts";
import type { Engine } from "../engine/engine.ts";
import { lockAgents, lockTriggers } from "../engine/step-rows.ts";
import type { Out } from "../engine/views.ts";
import { message } from "../messages/index.ts";
import { forgetConflicts } from "../plugins/conflicts.ts";
import { deleteTriggers } from "../spending/kept.ts";
import { isBuilt } from "../pages/built.ts";
import { tableIdsOf as tablesOfPowers } from "../pages/powers.ts";
import { privateUse } from "../triggers/private-use.ts";
import { authorize } from "./authorize.ts";
import { can } from "./permissions.ts";
import { holdPeople } from "./teams.ts";

// What a removed person owned, as their access ends: handed to someone who stays, themselves included, or their private items
// deleted and the rest taken by whoever removes them. Each kind with an owner (`access/kinds.ts`: agents, triggers and workflows)
// and the schedules they set (a Private workflow's goes with it), and pages; their conversations stay theirs. Other kinds join as
// they get an owner who decides their access. An item not open to the workspace (Private, or Custom) is handed over only by someone
// who oversees private items; only a Private one is deleted: deleting, a Custom one goes to the remover with its list, so none is left
// with an owner who is gone.
// Their Private runners and harnesses are never handed over: they serve their own work alone, and end with a removal
// (`endPrivateServing`), counted here for its question; made Read-only, they keep them, serving nothing.
// Their private items are touched only by someone who oversees private items, each deleted as its own delete is allowed; and an
// item is handed over only as the remover may change it. The others stay as they were, the private ones closed and stopped, and are
// counted left. A removal is never refused for them.

/** The choice: every item to `to`, or the private ones deleted and the others to whoever removes them. */
export const HandOver = z.union([z.strictObject({ to: z.string().min(1) }), z.strictObject({ deletePrivate: z.literal(true) })]);
export type HandOver = z.infer<typeof HandOver>;

/** What a hand-over did in a workspace, for the removal's Audit row; `left…`: what it left with the person, the private ones closed. */
export type HandedOver = {
  handOver: "to" | "delete";
  to: string;
  agents: number;
  triggers: number;
  schedules: number;
  pages: number;
  workflows: number;
  deletedAgents: number;
  deletedTriggers: number;
  deletedPages: number;
  deletedWorkflows: number;
  leftAgents: number;
  leftTriggers: number;
  leftWorkflows: number;
  leftSchedules: number;
  leftPages: number;
  /** Of those left, the private ones a remover without Oversee couldn't touch, and the Custom ones: the others name a table the remover may not open. */
  leftPrivateAgents: number;
  leftPrivateTriggers: number;
  leftPrivatePages: number;
  leftPrivateWorkflows: number;
  leftCustomAgents: number;
  leftCustomTriggers: number;
  leftCustomPages: number;
  leftCustomWorkflows: number;
};

/** Who removes the person: they take what isn't handed to someone else. */
type Remover = { engine: Engine; actorId: string };
type Here = Remover & { access: { workspaceId: string } };

/**
 * Who a hand-over holds (`holdPeople`), before any of their items, as every path holds a person before their rows: the one
 * leaving and the one who takes what they own, who can't be removed meanwhile. A path that holds before it hands over holds
 * these, all at once.
 */
export const handOverPeople = (from: string, choice: HandOver | undefined, actorId: string) => [
  ...new Set([from, ...(choice ? ["to" in choice ? choice.to : actorId] : [])]),
];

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
  await holdPeople(tx, handOverPeople(from, choice, remover.actorId), "alone");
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
        const deleted =
          oversees && "deletePrivate" in choice
            ? await deletePrivate(tx, here, from, out)
            : { agents: 0, triggers: 0, pages: 0, workflows: 0, busyWorkflows: 0 };
        // Deleting the private ones, the remover takes the Custom ones too: their lists stay as they are.
        const given = await giveAway(tx, here, { from, to, withPrivate: oversees && "to" in choice, withCustom: oversees });
        const left = await stillTheirs(tx, workspaceId, from);
        return {
          handOver: "to" in choice ? ("to" as const) : ("delete" as const),
          to,
          ...given,
          deletedAgents: deleted.agents,
          deletedTriggers: deleted.triggers,
          deletedPages: deleted.pages,
          deletedWorkflows: deleted.workflows,
          leftAgents: left.agents,
          leftTriggers: left.triggers,
          leftWorkflows: left.workflows,
          leftSchedules: left.schedules,
          leftPages: left.pages,
          // Whoever oversees tried the private ones too: what stayed of them names a table they may not open.
          leftPrivateAgents: oversees ? 0 : left.privateAgents,
          leftPrivateTriggers: oversees ? 0 : left.privateTriggers,
          leftPrivatePages: oversees ? 0 : left.privatePages,
          // Private ones with a run going stay, closed as any left private item, never as naming a managers-only table.
          leftPrivateWorkflows: oversees ? deleted.busyWorkflows : left.privateWorkflows,
          leftCustomAgents: oversees ? 0 : left.customAgents,
          leftCustomTriggers: oversees ? 0 : left.customTriggers,
          leftCustomPages: oversees ? 0 : left.customPages,
          leftCustomWorkflows: oversees ? 0 : left.customWorkflows,
        };
      }),
    );
  }
  return done;
}

/** A workflow's current version, joined to it. */
const currentOf = and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion));

/**
 * Gives `to` what `from` owns in the workspace that the remover may change: its Workspace agents, triggers, workflows and schedules,
 * `withCustom` its Custom ones, each with its list, and `withPrivate` all of them, each trigger as a take-over gives it (`handTrigger`). None that names a table the remover may not open
 * (`refuseChange`, `refuseWorkflow`): those stay, counted left. On the workspace's key: none spends its new owner's subscription until
 * they take it over (`ownershipAfter`). Their private use already ended with their access (`endPersonSignIns`).
 */
async function giveAway(tx: Tx, here: Here, { from, to, withPrivate, withCustom }: { from: string; to: string; withPrivate: boolean; withCustom: boolean }) {
  const { workspaceId } = here.access;
  // Which of theirs go: all, all but the Private ones, or the Workspace ones.
  const which = (access: typeof agents.access | typeof triggers.access | typeof pages.access | typeof workflows.access) =>
    withPrivate ? undefined : withCustom ? ne(access, "private") : eq(access, "workspace");
  // Loaded when used: its module imports the removal paths that import this one.
  const { handTrigger } = await import("../triggers/procedures.ts");
  const ownAgents = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.ownerId, from), which(agents.access)));
  const agentIds: string[] = [];
  for (const { id } of ownAgents) if (await allows(refuseChange(tx, here, { agentIds: [id] }))) agentIds.push(id);
  if (agentIds.length) await tx.update(agents).set({ ownerId: to }).where(inArray(agents.id, agentIds));
  // Held as a take-over holds it: a webhook's delivery falls wholly before or after the change of owner.
  const there = tx.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId));
  const reach = and(eq(triggers.ownerId, from), inArray(triggers.agentId, there), which(triggers.access));
  await lockTriggers(tx, reach);
  const theirs = await tx
    .select({ id: triggers.id, agentId: triggers.agentId, config: triggers.config, doneWhen: triggers.doneWhen })
    .from(triggers)
    .where(reach);
  let handed = 0;
  for (const t of theirs)
    if (await allows(refuseChange(tx, here, { agentIds: [t.agentId], tableIds: triggerTables(t.config, t.doneWhen) }))) {
      await handTrigger(tx, here, t.id, to, new Date());
      handed++;
    }
  await lockTheirSchedules(tx, workspaceId, from);
  const ownFlows = await tx
    .select({ id: workflows.id, def: workflowVersions.def })
    .from(workflows)
    .innerJoin(workflowVersions, currentOf)
    .where(and(eq(workflows.workspaceId, workspaceId), eq(workflows.ownerId, from), isNull(workflows.archivedAt), which(workflows.access)))
    // Locked as `access.set` locks it: one made Private meanwhile is read as it is now, and stays with its owner. A Custom one goes with its list.
    .for("update", { of: workflows });
  const workflowIds: string[] = [];
  for (const { id, def } of ownFlows) if (await allows(refuseWorkflow(tx, here, def, null))) workflowIds.push(id);
  if (workflowIds.length) await tx.update(workflows).set({ ownerId: to }).where(inArray(workflows.id, workflowIds));
  // A Private workflow's schedule is its owner's alone: it moves with the workflow, or stays with it.
  const ownSchedules = await tx
    .select({ id: schedules.workflowId, def: workflowVersions.def })
    .from(schedules)
    .innerJoin(workflows, eq(workflows.id, schedules.workflowId))
    .innerJoin(workflowVersions, currentOf)
    .where(
      and(
        eq(schedules.ownerId, from),
        eq(workflows.workspaceId, workspaceId),
        or(
          withCustom ? ne(workflows.access, "private") : eq(workflows.access, "workspace"),
          workflowIds.length ? inArray(workflows.id, workflowIds) : sql`false`,
        ),
      ),
    );
  const flowIds: string[] = [];
  for (const { id, def } of ownSchedules) if (await allows(refuseWorkflow(tx, here, def, null))) flowIds.push(id);
  if (flowIds.length) await tx.update(schedules).set({ ownerId: to, workspaceKey: true }).where(inArray(schedules.workflowId, flowIds));
  const pageIds: string[] = [];
  for (const page of await pagesOf(tx, workspaceId, from, which(pages.access)))
    if (await allows(refuseChange(tx, here, { agentIds: [], tableIds: page.tableIds }))) pageIds.push(page.id);
  if (pageIds.length) await tx.update(pages).set({ ownerId: to }).where(inArray(pages.id, pageIds));
  return { agents: agentIds.length, triggers: handed, workflows: workflowIds.length, schedules: flowIds.length, pages: pageIds.length };
}

/** `from`'s pages in the workspace, those `only` takes if given, each with the tables its widgets show; locked, as a page's own change locks it. */
async function pagesOf(tx: Tx, workspaceId: string, from: string, only?: SQL) {
  const rows = await tx
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.workspaceId, workspaceId), eq(pages.ownerId, from), only))
    .for("update");
  const ids = rows.map((r) => r.id);
  const shown = ids.length ? await tx.select({ pageId: widgets.pageId, tableId: widgets.tableId }).from(widgets).where(inArray(widgets.pageId, ids)) : [];
  // A built page names its tables in its latest powers.
  const built = ids.length
    ? await tx
        .selectDistinctOn([pageVersions.pageId], { pageId: pageVersions.pageId, powers: pageVersions.powers })
        .from(pageVersions)
        .where(inArray(pageVersions.pageId, ids))
        .orderBy(pageVersions.pageId, desc(pageVersions.version))
    : [];
  return ids.map((id) => ({
    id,
    tableIds: [
      ...shown.flatMap((w) => (w.pageId === id && w.tableId ? [w.tableId] : [])),
      ...built.flatMap((v) => (v.pageId === id ? tablesOfPowers(v.powers) : [])),
    ],
  }));
}

/** How many agents, triggers, workflows, schedules and pages `from` still owns in the workspace: left as they were, the private ones closed and stopped, the Custom ones open to their lists. */
async function stillTheirs(tx: Tx, workspaceId: string, from: string) {
  const there = tx.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId));
  const [a] = await tx
    .select({
      n: count(),
      closed: count(sql`case when ${agents.access} = 'private' then 1 end`),
      listed: count(sql`case when ${byListAt(agents.access)} then 1 end`),
    })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.ownerId, from)));
  const [t] = await tx
    .select({
      n: count(),
      closed: count(sql`case when ${triggers.access} = 'private' then 1 end`),
      listed: count(sql`case when ${byListAt(triggers.access)} then 1 end`),
    })
    .from(triggers)
    .where(and(inArray(triggers.agentId, there), eq(triggers.ownerId, from)));
  const [w] = await tx
    .select({
      n: count(),
      closed: count(sql`case when ${workflows.access} = 'private' then 1 end`),
      listed: count(sql`case when ${byListAt(workflows.access)} then 1 end`),
    })
    .from(workflows)
    .where(and(eq(workflows.workspaceId, workspaceId), eq(workflows.ownerId, from), isNull(workflows.archivedAt)));
  const [s] = await tx
    .select({ n: count() })
    .from(schedules)
    .innerJoin(workflows, eq(workflows.id, schedules.workflowId))
    .where(and(eq(schedules.ownerId, from), eq(workflows.workspaceId, workspaceId)));
  const [p] = await tx
    .select({
      n: count(),
      closed: count(sql`case when ${pages.access} = 'private' then 1 end`),
      listed: count(sql`case when ${byListAt(pages.access)} then 1 end`),
    })
    .from(pages)
    .where(and(eq(pages.workspaceId, workspaceId), eq(pages.ownerId, from)));
  return {
    ...{ agents: a!.n, triggers: t!.n, workflows: w!.n, schedules: s!.n, pages: p!.n },
    ...{ privateAgents: a!.closed, privateTriggers: t!.closed, privateWorkflows: w!.closed, privatePages: p!.closed },
    ...{ customAgents: a!.listed, customTriggers: t!.listed, customPages: p!.listed, customWorkflows: w!.listed },
  };
}

/** Whether `check` lets the remover make the change: a refusal leaves the item as it is. */
const allows = (check: Promise<void>) =>
  check.then(
    () => true,
    (error: unknown) => (error instanceof ORPCError ? false : Promise.reject(error)),
  );

/**
 * Deletes `from`'s private agents (with their triggers), private triggers, private pages and private workflows in the workspace that the
 * remover may delete as their own deletes allow: none that names a table the remover may not open (`refuseChange`, `refuseWorkflow`), nor
 * a trigger that came with a plugin, which goes with it for everyone, nor a workflow with a run going. The rest stay. The remover oversees
 * private items.
 */
async function deletePrivate(tx: Tx, here: Here, from: string, out: Out[]) {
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
  // Their private pages, each with its list, as its own delete takes it (`pages.delete`).
  const pageIds: string[] = [];
  for (const page of await pagesOf(tx, workspaceId, from, eq(pages.access, "private")))
    if (await allows(refuseChange(tx, here, { agentIds: [], tableIds: page.tableIds }))) pageIds.push(page.id);
  const built = pageIds.length
    ? await tx
        .select({ id: pages.id })
        .from(pages)
        .where(and(inArray(pages.id, pageIds), isBuilt))
    : [];
  if (pageIds.length) {
    await tx.delete(pages).where(inArray(pages.id, pageIds));
    await tx
      .delete(accessGrants)
      .where(and(eq(accessGrants.workspaceId, workspaceId), eq(accessGrants.itemType, "page"), inArray(accessGrants.itemId, pageIds)));
  }
  for (const { id } of built) await recordAudit(tx, { ...by, action: "page.deleted", resource: { type: "page", id } });
  const flows = await deletePrivateWorkflows(tx, here, from);
  return { agents: agentIds.length, triggers: gone.length, pages: pageIds.length, workflows: flows.deleted, busyWorkflows: flows.busy };
}

/**
 * `from`'s workflows' schedules, and the schedules they set on others' workflows, locked before the workflows, in the order a
 * workflow's own changes lock them (`lockSchedule`): one made Private meanwhile is read with its schedule its owner's.
 */
async function lockTheirSchedules(tx: Tx, workspaceId: string, from: string) {
  await tx
    .select({ id: schedules.workflowId })
    .from(schedules)
    .innerJoin(workflows, eq(workflows.id, schedules.workflowId))
    .where(and(eq(workflows.workspaceId, workspaceId), or(eq(workflows.ownerId, from), eq(schedules.ownerId, from))))
    .for("update", { of: schedules });
}

/** Deletes (archives) `from`'s private workflows the remover may delete, as `workflows.delete` does: its schedule and widgets go, its runs stay. */
async function deletePrivateWorkflows(tx: Tx, here: Here, from: string): Promise<{ deleted: number; busy: number }> {
  await lockTheirSchedules(tx, here.access.workspaceId, from);
  const theirs = await tx
    .select({ id: workflows.id, def: workflowVersions.def })
    .from(workflows)
    .innerJoin(workflowVersions, currentOf)
    .where(and(eq(workflows.workspaceId, here.access.workspaceId), eq(workflows.ownerId, from), eq(workflows.access, "private"), isNull(workflows.archivedAt)))
    .for("update", { of: workflows });
  if (!theirs.length) return { deleted: 0, busy: 0 };
  // Read once they are locked, as `workflows.delete` does: a run that started meanwhile is seen, and keeps its workflow.
  const going = await tx
    .selectDistinct({ id: runs.workflowId })
    .from(runs)
    .where(
      and(
        inArray(
          runs.workflowId,
          theirs.map((w) => w.id),
        ),
        inArray(runs.status, ["running", "waiting"]),
      ),
    );
  const busy = new Set(going.map((r) => r.id));
  const ids: string[] = [];
  for (const { id, def } of theirs) if (!busy.has(id) && (await allows(refuseWorkflow(tx, here, def, null)))) ids.push(id);
  if (ids.length) {
    await tx.update(workflows).set({ archivedAt: new Date() }).where(inArray(workflows.id, ids));
    await tx.delete(schedules).where(inArray(schedules.workflowId, ids));
    await retireAccessHeld(tx, "workflow", ids);
    await tx.delete(widgets).where(inArray(widgets.workflowId, ids));
  }
  // By id alone: a Private workflow's name is its owner's.
  for (const id of ids)
    await recordAudit(tx, { ...calledBy(here), action: "workflow.deleted", resource: { type: "workflow", id }, details: { access: "private" } });
  return { deleted: ids.length, busy: busy.size };
}

/** What a removal left with the person, by reason. */
export type Left = {
  /** Private ones, closed and stopped: only someone who oversees private items hands them over. */
  private: { agents: number; triggers: number; pages: number; workflows: number };
  /** Custom ones, open to their lists still: only someone who oversees private items hands them over. */
  custom: { agents: number; triggers: number; pages: number; workflows: number };
  /** Ones that name a table only managers open: a manager takes them over. */
  restricted: { agents: number; triggers: number; workflows: number; schedules: number; pages: number };
};

/** What a removal tells its caller it left with the person, by reason and kind, across its workspaces: never which, nor their names. Nothing without a choice. */
export function leftOf(handed: Iterable<HandedOver | undefined>): { left: Left } | Record<string, never> {
  const all = [...handed].filter((h): h is HandedOver => h !== undefined);
  if (!all.length) return {};
  const sum = (key: `left${string}` & keyof HandedOver) => all.reduce((n, h) => n + h[key], 0);
  const closed = {
    agents: sum("leftPrivateAgents"),
    triggers: sum("leftPrivateTriggers"),
    pages: sum("leftPrivatePages"),
    workflows: sum("leftPrivateWorkflows"),
  };
  const listed = { agents: sum("leftCustomAgents"), triggers: sum("leftCustomTriggers"), pages: sum("leftCustomPages"), workflows: sum("leftCustomWorkflows") };
  return {
    left: {
      private: closed,
      custom: listed,
      restricted: {
        agents: sum("leftAgents") - closed.agents - listed.agents,
        triggers: sum("leftTriggers") - closed.triggers - listed.triggers,
        workflows: sum("leftWorkflows") - closed.workflows - listed.workflows,
        schedules: sum("leftSchedules"),
        pages: sum("leftPages") - closed.pages - listed.pages,
      },
    },
  };
}

/** By access: open to the workspace, Private, and open to a list (Custom, which a deletion of the private ones hands over). */
type ByAccess = { workspace: number; private: number; custom: number };

/** What a person owns in some workspaces, by kind and access, for the removal's question: counts alone, never names. */
export type Owned = {
  agents: ByAccess;
  triggers: ByAccess;
  workflows: ByAccess;
  schedules: number;
  pages: ByAccess;
  /** Their triggers that use a tool of private accounts: handed over, each waits until its new owner allows their own account. */
  waiting: ByAccess;
  /** Their conversations nobody else reads: they stop and stay closed. */
  conversations: number;
  /** Their Private runners and harnesses, which serve their own work alone: unpaired and deleted with a removal (`endPrivateServing`); Read-only, kept and serving nothing (`servedFor`). */
  runners: number;
  harnesses: number;
};

const ZERO: ByAccess = { workspace: 0, private: 0, custom: 0 };
const plus = (a: ByAccess, b: ByAccess): ByAccess => ({ workspace: a.workspace + b.workspace, private: a.private + b.private, custom: a.custom + b.custom });

const NONE: Owned = {
  agents: ZERO,
  triggers: ZERO,
  workflows: ZERO,
  schedules: 0,
  pages: ZERO,
  waiting: ZERO,
  conversations: 0,
  runners: 0,
  harnesses: 0,
};

/** What `userId` owns in `workspaceIds` (`Owned`), each workspace read in its own scope, as `readerId`. */
export async function ownedBy(
  db: Db | Tx,
  { organizationId, workspaceIds, readerId }: { organizationId: string; workspaceIds: string[]; readerId: string },
  userId: string,
): Promise<Owned> {
  let all = NONE;
  for (const workspaceId of workspaceIds) {
    const here = await inScope({ userId: readerId, organizationId, workspaceId }, () => ownedIn(db, workspaceId, userId));
    all = {
      agents: plus(all.agents, here.agents),
      triggers: plus(all.triggers, here.triggers),
      workflows: plus(all.workflows, here.workflows),
      schedules: all.schedules + here.schedules,
      pages: plus(all.pages, here.pages),
      waiting: plus(all.waiting, here.waiting),
      conversations: all.conversations + here.conversations,
      runners: all.runners + here.runners,
      harnesses: all.harnesses + here.harnesses,
    };
  }
  return all;
}

async function ownedIn(db: Db | Tx, workspaceId: string, userId: string): Promise<Owned> {
  const there = db.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId));
  const byAccess = (rows: { access: string; n: number }[]): ByAccess => ({
    workspace: rows.find((r) => r.access === "workspace")?.n ?? 0,
    private: rows.find((r) => r.access === "private")?.n ?? 0,
    custom: rows.find((r) => r.access === "custom")?.n ?? 0,
  });
  const ownAgents = await db
    .select({ access: agents.access, n: count() })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.ownerId, userId)))
    .groupBy(agents.access);
  const theirs = and(inArray(triggers.agentId, there), eq(triggers.ownerId, userId));
  const ownTriggers = await db.select({ access: triggers.access, n: count() }).from(triggers).where(theirs).groupBy(triggers.access);
  // Each that uses a tool of private accounts now: handed over, it waits until its new owner allows theirs.
  const waiting = { ...ZERO };
  for (const t of await db.select().from(triggers).where(theirs)) if ((await privateUse(db, t)).any) waiting[t.access]++;
  const ownFlows = await db
    .select({ access: workflows.access, n: count() })
    .from(workflows)
    .where(and(eq(workflows.workspaceId, workspaceId), eq(workflows.ownerId, userId), isNull(workflows.archivedAt)))
    .groupBy(workflows.access);
  const flows = db.select({ id: workflows.id }).from(workflows).where(eq(workflows.workspaceId, workspaceId));
  const [scheduled] = await db
    .select({ n: count() })
    .from(schedules)
    .where(and(eq(schedules.ownerId, userId), inArray(schedules.workflowId, flows)));
  const ownPages = await db
    .select({ access: pages.access, n: count() })
    .from(pages)
    .where(and(eq(pages.workspaceId, workspaceId), eq(pages.ownerId, userId)))
    .groupBy(pages.access);
  const [conversations] = await db
    .select({ n: count() })
    .from(runs)
    .where(and(eq(runs.workspaceId, workspaceId), eq(runs.ownerId, userId), eq(runs.conversationId, runs.id), isNull(runs.sharedAt)));
  const [ownRunners] = await db
    .select({ n: count() })
    .from(runners)
    .where(and(eq(runners.workspaceId, workspaceId), eq(runners.ownerId, userId), eq(runners.access, "private"), isNull(runners.revokedAt)));
  const [ownHarnesses] = await db
    .select({ n: count() })
    .from(harnesses)
    .where(and(eq(harnesses.workspaceId, workspaceId), eq(harnesses.ownerId, userId), eq(harnesses.access, "private")));
  return {
    agents: byAccess(ownAgents),
    triggers: byAccess(ownTriggers),
    workflows: byAccess(ownFlows),
    schedules: scheduled?.n ?? 0,
    pages: byAccess(ownPages),
    waiting,
    conversations: conversations?.n ?? 0,
    runners: ownRunners?.n ?? 0,
    harnesses: ownHarnesses?.n ?? 0,
  };
}
