import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, isNotNull, not, or, sql } from "drizzle-orm";
import { z } from "zod";
import { agentAccessChanged, countAgentAccess, mayBePrivate } from "../agents/access.ts";
import { stemChange } from "../agents/builtin.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { ownershipChanges } from "../runners/grants.ts";
import type { AuditAction, AuditResource } from "../audit/model.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  ACCESS_KINDS,
  ACCESS_LEVELS,
  accessGrants,
  BUILTIN_TEAMS,
  type AccessLevel,
  agents,
  harnesses,
  type Permission,
  runners,
  schedules,
  skillPackages,
  teamMembers,
  workspaceMembers,
  teams as teamsTable,
  triggers,
  user,
  workflows,
  workflowVersions,
  workspaces,
} from "../db/schema.ts";
import { refuseWorkflow } from "../data/managers-only.ts";
import { lockConsults } from "../engine/consults.ts";
import type { Out } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { message } from "../messages/index.ts";
import { type Admitted, allowed, holds, type InitialContext, memberProcedure, notJob } from "../rpc/context.ts";
import { onStem } from "../skills/stem.ts";
import { canonicalJson, takesItems } from "../triggers/model.ts";
import { isChat, usesPrivate } from "../triggers/private-use.ts";
import { updateIn } from "../triggers/procedures.ts";
import { personOfCall } from "../runners/grants.ts";
import { refuseChange, triggerTables } from "../data/managers-only.ts";
import { recordedName } from "../triggers/access.ts";
import { canRead, hasRole } from "../workspace/authorize.ts";
import { managesOrMember, workspacePeopleRows } from "../workspace/people.ts";
import { ensureBuiltinTeams } from "../workspace/permissions.ts";
import { teamPeople } from "../workspace/teams.ts";
import { WIDENING } from "../harnesses/procedures.ts";
import type { Caller } from "./check.ts";
import { grantsOf, hasLevel, holders, type Item, itemRow, organizationOwner, ownerNow, type Setting, versionOf, type Grant } from "./items.ts";
import { byListAt, type CheckedKind, everyone, KINDS, ownersAloneAt, READ_ONLY_VIEWS, restricted } from "./kinds.ts";
import { missingAccess, usedBy } from "./missing.ts";
import { agentIdsOf } from "../workflows/model.ts";
import { type Notes, notesOf } from "./notes.ts";
import { fixedAccount } from "../tools/access.ts";
import { isRestricted, opensFrom, openToAll } from "./settings.ts";

// "Who has access" on an item: what it is, who may do what with it, what a change would do, and the change itself. A person's
// own acts: no Job reaches them (`notJob`), and an agent changes access only through a proposal, once a kind takes one.

const SETTINGS = ["private", "workspace", "custom"] as const;
const Subject = z.union([
  z.object({ userId: z.string().min(1).max(64) }),
  z.object({ teamId: z.string().min(1).max(64) }),
  z.object({ everyone: z.literal(true) }),
]);
const GrantInput = z.object({ subject: Subject, level: z.enum(ACCESS_LEVELS) });
const ItemInput = z.object({ kind: z.enum(ACCESS_KINDS), id: z.string().min(1).max(64) });
const Change = ItemInput.extend({ access: z.enum(SETTINGS), grants: z.array(GrantInput).max(200) });
// A change and a second one saved with it (`with`: the way out a refusal offered), of another item.
const twoItems = <T extends { kind: string; id: string; with?: { kind: string; id: string } }>(input: T) =>
  !input.with || input.with.kind !== input.kind || input.with.id !== input.id;
// `takeOver`: the caller becomes the first item's owner, as `set` has it: what that drops is counted with the rest.
const Check = Change.extend({ with: Change.optional(), takeOver: z.boolean().optional() }).refine(twoItems, "The second change is of another item.");
// Each change, with the version its check gave it (`checksOf`): a save that checks otherwise now is `changed`.
const Save = Change.extend({ version: z.string().max(64) });
type ChangeInput = z.infer<typeof Change>;

/**
 * The settings `set` accepts for each kind, which `get` tells the dialog: none, while a kind can't be changed. A kind's own
 * PR fills its list, with its refused saves, its Audit row and its tests. The one list both read.
 */
// Private, Workspace or Custom, as each kind takes. A runner's and a harness's: their owner's own, or the workspace's (`HELD`).
export const SETTINGS_OF: Record<CheckedKind, readonly Setting[]> = {
  agent: ["private", "workspace", "custom"],
  trigger: ["private", "workspace", "custom"],
  page: ["private", "workspace", "custom"],
  runner: ["private", "workspace"],
  harness: ["private", "workspace"],
  // A tool's shared account: Workspace, and Custom once it opens, never Private.
  account: ["workspace"],
  workflow: ["private", "workspace", "custom"],
  skill: ["private", "workspace"],
};

/**
 * The settings an item may take: its kind's, but only Workspace for Stem or a plugin's agent (`mayBePrivate`), never Custom for a
 * plugin's trigger, which its plugin updates for the workspace (`fromPlugin`), nor Private for a trigger with no person to be private
 * to, nor for a plugin's skill, the built-in one or one Stem carries; none for a conversation's trigger, where whoever writes uses their own access.
 */
async function settingsOf(db: Db | Tx, workspaceId: string, item: Item): Promise<readonly Setting[]> {
  const all = SETTINGS_OF[item.kind];
  // A tool of private accounts, a runner's or a plugin's never changes.
  if (item.kind === "account") return (await fixedAccount(db, item.id)) ? [] : all;
  if (item.kind === "agent") {
    const [agent] = await db.select({ builtIn: agents.builtIn, pluginId: agents.pluginId }).from(agents).where(eq(agents.id, item.id));
    return agent && !mayBePrivate(agent) ? ["workspace"] : all;
  }
  if (item.kind === "skill") {
    // A plugin's skill and the built-in one are the workspace's, and so is one Stem carries, which is managed as Stem.
    const [pkg] = await db
      .select({ builtIn: skillPackages.builtIn, pluginId: skillPackages.pluginId })
      .from(skillPackages)
      .where(eq(skillPackages.id, item.id));
    return pkg && (pkg.builtIn || pkg.pluginId !== null || (await onStem(db, item.id))) ? ["workspace"] : all;
  }
  if (item.kind !== "trigger") return all;
  const [trigger] = await db
    .select({ ownerId: triggers.ownerId, config: triggers.config, pluginId: triggers.pluginId })
    .from(triggers)
    .where(eq(triggers.id, item.id));
  if (!trigger) return all;
  if (isChat(trigger.config)) return [];
  const person = trigger.ownerId !== null && (await ownerNow(db, workspaceId, trigger.ownerId))?.userId === trigger.ownerId;
  // Private or Custom stands only while it has a person as owner (`standing`); a plugin's is never Custom.
  return all.filter((s) => (s === "workspace" || person) && (s !== "custom" || trigger.pluginId === null));
}

/** Whether an agent or a trigger came from a plugin: the dialog says why it is never Custom. */
async function fromPlugin(db: Db | Tx, item: Item): Promise<boolean> {
  if (item.kind !== "agent" && item.kind !== "trigger") return false;
  const { table } = KINDS[item.kind];
  const [row] = await db.select({ pluginId: table.pluginId }).from(table).where(eq(table.id, item.id));
  return !!row?.pluginId;
}

/** A trigger that reads its owner's private account, to anyone else: only they change who has access to it (`privateUseAfter`), so the dialog is read-only. */
async function ownersAlone(db: Db | Tx, item: Item, actorId: string): Promise<boolean> {
  if (item.kind !== "trigger") return false;
  const [trigger] = await db
    .select({ ownerId: triggers.ownerId, agentId: triggers.agentId, config: triggers.config })
    .from(triggers)
    .where(eq(triggers.id, item.id));
  return !!trigger && trigger.ownerId !== actorId && (await usesPrivate(db, trigger.agentId, trigger.config));
}

/** Whether a trigger is open to the workspace on an agent that isn't, or on a list on a Private agent, whose Jobs start for nobody. */
const triggerOnPrivate = async (db: Db | Tx, id: string) =>
  (
    await db
      .select({ id: triggers.id })
      .from(triggers)
      .where(
        and(
          eq(triggers.id, id),
          or(
            and(everyone("trigger"), sql`not exists (select 1 from ${agents} where ${agents.id} = ${triggers.agentId} and ${everyone("agent")})`),
            and(byListAt(triggers.access), sql`exists (select 1 from ${agents} where ${agents.id} = ${triggers.agentId} and ${ownersAloneAt(agents.access)})`),
          ),
        ),
      )
  ).length > 0;

/**
 * The agents a change leaves an item open to everyone on while they aren't: a trigger's own, or its steps' for a workflow.
 * Such an item would start nothing, not even for its owner (`runIssues`).
 */
/** Whether a save opens an item to anyone new by its setting: to Workspace, or out of Private to a list, which starts nothing on a private agent either. */
const widensFrom = (from: string, to: string) => (isRestricted({ access: from }) && openToAll({ access: to })) || opensFrom(from, to);

async function closedAgentsOf(db: Db | Tx, item: Item): Promise<string[]> {
  if (item.kind === "trigger") {
    if (!(await triggerOnPrivate(db, item.id))) return [];
    const [trigger] = await db.select({ agentId: triggers.agentId }).from(triggers).where(eq(triggers.id, item.id));
    return trigger ? [trigger.agentId] : [];
  }
  if (item.kind !== "workflow") return [];
  const [open] = await db
    .select({ def: workflowVersions.def })
    .from(workflows)
    .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
    // Workspace or Custom: either takes only agents everyone may open, a Private one its owner's own too (`privateTo`).
    .where(and(eq(workflows.id, item.id), not(ownersAloneAt(workflows.access))));
  const ids = open ? agentIdsOf(open.def) : [];
  if (!ids.length) return [];
  const rows = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(inArray(agents.id, ids), restricted("agent")));
  return rows.map((r) => r.id).sort();
}

/** Refuses a setting the item doesn't take, saying why when it has its own reason: a plugin's agent stays the workspace's. */
async function refuseSetting(db: Db | Tx, workspaceId: string, item: Item, access: Setting): Promise<void> {
  if ((await settingsOf(db, workspaceId, item)).includes(access)) return;
  if (access !== "workspace" && (await fromPlugin(db, item)))
    throw new ORPCError("BAD_REQUEST", message(item.kind === "agent" ? "access.pluginAgent" : "access.pluginTrigger"));
  if (item.kind === "skill" && access === "private" && (await onStem(db, item.id))) throw new ORPCError("BAD_REQUEST", message("access.onStem"));
  throw new ORPCError("BAD_REQUEST", message("access.fixed"));
}

/** The Audit action of a change to who has access to an item: a trigger's is written by its one path (`updateIn`). */
const AUDITED: Record<CheckedKind, AuditAction | null> = {
  agent: "agent.accessChanged",
  trigger: null,
  page: "page.accessChanged",
  runner: "workspace.runnerAccessChanged",
  harness: "harness.updated",
  account: "tool.accessChanged",
  workflow: "workflow.accessChanged",
  skill: "skill.accessChanged",
};

/** A Private workflow's schedule, given to the workflow's owner when it is someone else's, recorded as a save of its schedule records it. */
async function scheduleToOwner(tx: Tx, context: Context, workflowId: string): Promise<void> {
  const [before] = await tx
    .select({ ownerId: schedules.ownerId, workspaceKey: schedules.workspaceKey, to: workflows.ownerId })
    .from(schedules)
    .innerJoin(workflows, eq(workflows.id, schedules.workflowId))
    .where(and(eq(workflows.id, workflowId), eq(workflows.access, "private"), sql`${schedules.ownerId} is distinct from ${workflows.ownerId}`));
  if (!before) return;
  const own = { ownerId: before.to, workspaceKey: true };
  await tx.update(schedules).set(own).where(eq(schedules.workflowId, workflowId));
  const details = ownershipChanges(before, own);
  await recordAudit(tx, { ...calledBy(context), action: "trigger.workflowSchedule", resource: { type: "workflow", id: workflowId }, details });
}

/** Whether the caller may change the item's access. */
async function mayChangeAccess(context: Context, db: Db | Tx, item: Item): Promise<boolean> {
  // A skill Stem carries is managed as Stem: by whoever may change the workspace's settings.
  if (item.kind === "skill" && (await onStem(db, item.id))) return holds({ ...context, db }, "settings");
  return hasLevel(callerOf(context, db), context.access.workspaceId, item, "manage");
}

/**
 * What serves work, held by whoever added it (a runner's machine, a harness's key or runner): who sees their name, and the
 * permission it takes to share one with the workspace. Its owner never changes here: taken over or handed to another,
 * the holder would not be its owner (`runners/serves.ts`).
 */
const HELD: Partial<Record<CheckedKind, Permission>> = { runner: "runners", harness: "harnesses" };

type Context = InitialContext & Admitted;
const callerOf = (context: Context, db: Db | Tx = context.db): Caller => ({ db, ownerId: context.actorId });
const notFound = () => new ORPCError("NOT_FOUND", message("access.notFound"));
const checked = (kind: string): kind is CheckedKind => Object.hasOwn(KINDS, kind);

/**
 * An item's version, which a save names: never a fingerprint of who added what serves work (`HELD`), whose owner never
 * changes here, so a member can't find it among the directory's ids.
 */
const versionFor = (kind: CheckedKind, row: { access: Setting; ownerId: string | null }, grants: Grant[]) =>
  versionOf(row.access, HELD[kind] ? null : row.ownerId, grants);

/**
 * Refused when a save leaves what serves work unusable by those it is for, read after the save is applied, whoever it
 * lets in: a Workspace harness, or another person's, on a Private runner, which serves its owner alone (a runner made Private takes its harnesses
 * with it, in the same save, `with`, or they move first; a harness made Workspace needs a Workspace runner), or Stem on a
 * Private harness, which never serves it (`runners/serves.ts`). A runner made Workspace with a harness in a mode wider than
 * Default on it takes Manage harnesses, as a move there does (`refuseWider`). Both sides are held first (`lockServing`).
 */
async function refuseMismatch(context: Context, tx: Tx, item: Item) {
  if (item.kind !== "runner" && item.kind !== "harness") return;
  if (item.kind === "runner") {
    const [wide] = await tx
      .select({ id: harnesses.id })
      .from(harnesses)
      .innerJoin(runners, eq(runners.id, harnesses.runnerId))
      .where(
        and(eq(runners.id, item.id), eq(runners.access, "workspace"), inArray(harnesses.permissionMode, WIDENING as ("acceptEdits" | "bypassPermissions")[])),
      )
      .limit(1);
    if (wide && !(await managesOrMember(tx, context.actorId, context.access, "harnesses"))) throw new ORPCError("FORBIDDEN", message("harness.modeManagers"));
  }
  const [wider] = await tx
    .select({ id: harnesses.id })
    .from(harnesses)
    .innerJoin(runners, eq(runners.id, harnesses.runnerId))
    .where(
      and(
        eq(item.kind === "runner" ? runners.id : harnesses.id, item.id),
        eq(runners.access, "private"),
        or(eq(harnesses.access, "workspace"), sql`${harnesses.ownerId} is distinct from ${runners.ownerId}`),
      ),
    )
    .limit(1);
  if (wider) throw new ORPCError("BAD_REQUEST", message(item.kind === "runner" ? "access.privateRunnerHarness" : "harness.privateRunner"));
  const [stem] = await tx
    .select({ id: agents.id })
    .from(agents)
    // Its own harness, or one its rule names (`requireRuleHarnesses`): either must serve everyone's work.
    .innerJoin(harnesses, or(eq(harnesses.id, agents.harnessId), sql`(${agents.modelRule} -> 'harness') @> jsonb_build_array(${harnesses.id})`))
    .leftJoin(runners, eq(runners.id, harnesses.runnerId))
    .where(
      and(
        eq(agents.builtIn, "assistant"),
        eq(item.kind === "runner" ? runners.id : harnesses.id, item.id),
        sql`(${harnesses.access} = 'private' or ${runners.access} = 'private')`,
      ),
    )
    .limit(1);
  if (stem) throw new ORPCError("BAD_REQUEST", message("access.stemHarness"));
}

/**
 * Holds the runners a save touches, each named or under a harness it names, in id order, then the named runners' harnesses: before
 * the save locks or writes any item, so every save and preview takes them in one order and two of them go one after the other
 * (`refuseMismatch` reads each as the other left it). A harness's edit holds its runners first too (`harnesses.update`).
 */
async function lockServing(tx: Tx, items: Item[]) {
  const named = items.filter((i) => i.kind === "runner").map((i) => i.id);
  const keyed = items.filter((i) => i.kind === "harness").map((i) => i.id);
  const under = keyed.length ? await tx.select({ runnerId: harnesses.runnerId }).from(harnesses).where(inArray(harnesses.id, keyed)) : [];
  const ids = [...new Set([...named, ...under.flatMap((h) => (h.runnerId ? [h.runnerId] : []))])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (ids.length) await tx.select({ id: runners.id }).from(runners).where(inArray(runners.id, ids)).orderBy(asc(runners.id)).for("update");
  if (named.length) await tx.select({ id: harnesses.id }).from(harnesses).where(inArray(harnesses.runnerId, named)).orderBy(asc(harnesses.id)).for("update");
}

/** Who registered a runner or harness, while they work in the workspace; else nobody. */
async function registrant(db: Db | Tx, workspaceId: string, ownerId: string | null) {
  if (!ownerId) return null;
  const [found] = await db
    .select({ userId: user.id, name: user.name })
    .from(user)
    .where(and(eq(user.id, ownerId), hasRole(db, user.id, workspaceId)));
  return found ?? null;
}

/** Refused unless the caller may give the item `access`: sharing what serves work with the workspace takes its permission (`HELD`). */
async function mayGive(context: Context, db: Db | Tx, kind: CheckedKind, access: Setting, takeOver: boolean) {
  const permission = HELD[kind];
  if (!permission) return;
  if (takeOver) throw new ORPCError("BAD_REQUEST", message("access.fixed"));
  // Their role read again in `db`, the save's transaction: one just taken away shares nothing.
  if (access !== "private" && !(await managesOrMember(db, context.actorId, context.access, permission)))
    throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
}

/**
 * A Workspace model key made Private loses its key (`set`): without Manage harnesses its owner can't remove that key
 * themselves (`harnesses/procedures.ts`), nor so take it from the workspace. Shared again, a provider that needs a key
 * gets its own first (`cloudRefusal`): never a Workspace harness that can't run. Read in `db`, the save's transaction.
 */
async function refuseKeyTaken(context: Context, db: Db | Tx, item: Item, access: Setting) {
  if (item.kind !== "harness") return;
  const [row] = await db
    .select({ access: harnesses.access, type: harnesses.type, kind: harnesses.kind, sealed: harnesses.apiKeySealed })
    .from(harnesses)
    .where(eq(harnesses.id, item.id));
  if (row?.type !== "cloud" || row.access === access) return;
  if (access !== "private" && row.sealed === null && row.kind !== "openai-compatible") throw new ORPCError("BAD_REQUEST", message("access.keyFirst"));
  if (access === "private" && row.sealed !== null && !(await managesOrMember(db, context.actorId, context.access, "harnesses")))
    throw new ORPCError("FORBIDDEN", message("access.keyStays"));
}

/** The item, while the caller may open it: anything else, of another workspace or none, is the same "not found". */
async function opened(context: Context, db: Db | Tx, input: { kind: string; id: string }) {
  if (!checked(input.kind)) throw notFound();
  const item: Item = { kind: input.kind, id: input.id };
  const { workspaceId } = context.access;
  // Read and checked in one statement: the row as the caller may see it, or none.
  const row = await itemRow(db, workspaceId, item, callerOf(context, db));
  if (!row) throw notFound();
  return { item, row };
}

/** Names of people by id, in the order given. */
async function namesOf(db: Db | Tx, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, ids));
  return ids.flatMap((id) => rows.filter((r) => r.id === id).map((r) => r.name));
}

/** A few names and how many more: what a dialog shows of a list of people. */
const SHOWN = 5;
async function someOf(db: Db | Tx, ids: string[]) {
  return { names: await namesOf(db, ids.slice(0, SHOWN)), others: Math.max(0, ids.length - SHOWN) };
}

/**
 * Of `ids`, whom the caller may already name through `access.directory` and the item's list (`named`), and whom a built-in
 * team whose people the directory doesn't give lets in (`counted`, with those teams): Managers the managers and the
 * organization's owner, Members the members (`custom` in `check.ts`). On an item open to the workspace everyone is named; else
 * who the list names, a custom team's people, the Admins (anyone may see who they are), and the caller. Counted whether or not
 * they are named too, so that naming someone never tells their role.
 */
async function listable(context: Context, tx: Tx, item: Item, ids: string[]) {
  const { workspaceId } = context.access;
  const grants = await grantsOf(tx, workspaceId, item);
  const row = await itemRow(tx, workspaceId, item);
  if (!ids.length || (row && openToAll(row)) || grants.some((g) => "everyone" in g.subject)) return { named: ids, counted: [], teams: [] };
  const teamIds = grants.flatMap((g) => ("teamId" in g.subject ? [g.subject.teamId] : []));
  const rows = !teamIds.length
    ? []
    : await tx
        .select({ id: teamsTable.id, builtin: teamsTable.builtin, userId: teamMembers.userId })
        .from(teamsTable)
        .leftJoin(teamMembers, eq(teamMembers.teamId, teamsTable.id))
        .where(inArray(teamsTable.id, teamIds));
  const owner = (await organizationOwner(tx, workspaceId))?.userId;
  const named = new Set([context.actorId, ...grants.flatMap((g) => ("userId" in g.subject ? [g.subject.userId] : []))]);
  for (const r of rows) if (r.userId && (!r.builtin || r.builtin === "admins")) named.add(r.userId);
  if (owner && rows.some((r) => r.builtin === "admins")) named.add(owner);
  const roles = await tx
    .select({ userId: workspaceMembers.userId, role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), inArray(workspaceMembers.userId, ids)));
  const roleOf = (id: string) => (id === owner ? "owner" : roles.find((r) => r.userId === id)?.role);
  const lets = (builtin: string | null, id: string) =>
    builtin === "managers" ? ["manager", "owner"].includes(roleOf(id) ?? "") : builtin === "members" && roleOf(id) === "member";
  const hidden = [...new Map(rows.filter((r) => r.builtin === "managers" || r.builtin === "members").map((r) => [r.id, r.builtin])).entries()];
  const counted = ids.filter((id) => hidden.some(([, builtin]) => lets(builtin, id)));
  const teams = hidden.filter(([, builtin]) => counted.some((id) => lets(builtin, id))).map(([id]) => id);
  return { named: ids.filter((id) => named.has(id)), counted, teams };
}

/**
 * Whether a list names a built-in team (Managers, Members, Admins): whom it lets in follows the roles, which the dialog never
 * shows (`access.directory` gives those teams without their people), so whom a change around it takes out is counted, not named.
 */
async function namesRoles(db: Db | Tx, grants: Grant[]): Promise<boolean> {
  const ids = grants.flatMap((g) => ("teamId" in g.subject ? [g.subject.teamId] : []));
  if (!ids.length) return false;
  const [one] = await db
    .select({ id: teamsTable.id })
    .from(teamsTable)
    .where(and(inArray(teamsTable.id, ids), isNotNull(teamsTable.builtin)))
    .limit(1);
  return !!one;
}

const get = memberProcedure
  .use(notJob)
  .input(ItemInput)
  .handler(async ({ input, context }) => {
    const { db } = context;
    const { workspaceId } = context.access;
    const { item, row } = await opened(context, db, input);
    const grants = await grantsOf(db, workspaceId, item);
    // What serves work stays its registrant's: named while they may open the workspace, never someone in their place.
    const found = HELD[item.kind] ? await registrant(db, workspaceId, row.ownerId) : await ownerNow(db, workspaceId, row.ownerId);
    // Who added what serves work is shown to them, and to who oversees the workspace, alone.
    const sees = !HELD[item.kind] || found?.userId === context.actorId || (await allowed(context, "oversee"));
    const owner = sees ? found : null;
    const permission = HELD[item.kind];
    const all = (await ownersAlone(db, item, context.actorId)) ? [] : await settingsOf(db, workspaceId, item);
    // Without the kind's permission, only Private is theirs to give (`mayGive`): offered while it is still the workspace's.
    const shares = !permission || (await managesOrMember(db, context.actorId, context.access, permission));
    const settings = shares ? all : row.access === "private" ? [] : all.filter((s) => s === "private" || s === row.access);
    const [workspace] = await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, workspaceId));
    return {
      version: versionFor(item.kind, row, grants),
      name: row.name,
      owner: owner ? { userId: owner.userId, name: owner.name } : null,
      // Kept from the caller, whatever became of them: the dialog then says nothing of an owner.
      ownerHidden: !sees,
      access: row.access,
      gives: KINDS[item.kind].gives,
      settings: [...settings],
      // A plugin's agent or trigger: the dialog says why it is never Custom.
      fromPlugin: await fromPlugin(db, item),
      grants,
      manage: await mayChangeAccess(context, db, item),
      you: context.actorId,
      workspace: workspace?.name ?? "",
    };
  });

/**
 * Everyone who can open the workspace and its teams, by name: what a list may name. No e-mail, no role but read-only. The built-in
 * teams apart (`builtins`, named by the page), without their people: who is a manager isn't the directory's to say.
 */
const directory = memberProcedure.use(notJob).handler(async ({ context }) => {
  const { db, access } = context;
  await db.transaction((tx) => ensureBuiltinTeams(tx, access.workspaceId));
  const people = await workspacePeopleRows(db, access, canRead(db, user.id, access.workspaceId));
  const teamRows = await db
    .select({ teamId: teamsTable.id, name: teamsTable.name, builtin: teamsTable.builtin })
    .from(teamsTable)
    .where(eq(teamsTable.workspaceId, access.workspaceId))
    .orderBy(asc(sql`lower(${teamsTable.name})`));
  const members = await teamPeople(db, access.workspaceId);
  return {
    people: people.map((p) => ({ userId: p.userId, name: p.name, readOnly: p.organizationRole !== "owner" && p.workspaceRole === "reader" })),
    teams: teamRows.flatMap(({ teamId, name, builtin }) =>
      builtin ? [] : [{ teamId, name, people: members.filter((m) => m.id === teamId).map((m) => m.userId) }],
    ),
    builtins: BUILTIN_TEAMS.flatMap((builtin) => {
      const row = teamRows.find((t) => t.builtin === builtin);
      return row ? [{ teamId: row.teamId, builtin }] : [];
    }),
  };
});

/** Thrown to roll back a transaction that only tried a change, with what it found. */
class Tried<T> extends Error {
  constructor(readonly found: T) {
    super("tried");
  }
}

/** Runs `work` in a transaction that is never kept, and returns what it found. */
async function tried<T>(db: Db | Tx, work: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    await db.transaction(async (tx) => {
      throw new Tried(await work(tx));
    });
  } catch (error) {
    if (error instanceof Tried) return error.found as T;
    throw error;
  }
  throw new Error("unreachable");
}

/**
 * Refuses a list that names anyone but the workspace's: a team of the workspace, built-in ones included, and a person who can
 * open it, the organization's owner included; a read-only person at View alone; each once.
 */
async function checkSubjects(tx: Tx, workspaceId: string, kind: CheckedKind, grants: Grant[]): Promise<void> {
  const keys = grants.map(({ subject: s }) => ("userId" in s ? `u:${s.userId}` : "teamId" in s ? `t:${s.teamId}` : "everyone"));
  if (new Set(keys).size < keys.length) throw new ORPCError("BAD_REQUEST", message("access.namedTwice"));
  const teamIds = grants.flatMap(({ subject: s }) => ("teamId" in s ? [s.teamId] : []));
  if (teamIds.length) {
    const found = await tx
      .select({ id: teamsTable.id })
      .from(teamsTable)
      .where(and(eq(teamsTable.workspaceId, workspaceId), inArray(teamsTable.id, teamIds)));
    if (found.length < teamIds.length) throw new ORPCError("BAD_REQUEST", message("access.notOfWorkspace"));
  }
  for (const { subject: s, level } of grants) {
    if (!("userId" in s)) continue;
    const [here] = await tx
      .select({ reads: sql<boolean>`${canRead(tx, s.userId, workspaceId)}`, edits: sql<boolean>`${hasRole(tx, s.userId, workspaceId)}` })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    if (!here?.reads) throw new ORPCError("BAD_REQUEST", message("access.notOfWorkspace"));
    // Read-only people view tables and pages at most, and use no agent or trigger: named in a team, they just don't count (`accessible`).
    if (!here.edits && !READ_ONLY_VIEWS.includes(kind)) throw new ORPCError("BAD_REQUEST", message("access.readOnlyNone"));
    if (!here.edits && level !== "view") throw new ORPCError("BAD_REQUEST", message("access.readOnlyViews"));
  }
}

/** Writes a setting and list on an item, in the caller's transaction. Each subject must be of the workspace (`checkSubjects`). */
async function apply(tx: Tx, workspaceId: string, item: Item, access: Setting, grants: Grant[]): Promise<void> {
  if (!SETTINGS_OF[item.kind].includes(access)) throw new ORPCError("BAD_REQUEST", message("access.fixed"));
  if (access === "custom") await checkSubjects(tx, workspaceId, item.kind, grants);
  const { table } = KINDS[item.kind];
  // Made Private, an item whose owner is gone becomes the one of whoever owns it now (`ownerNow`): private to nobody, nobody could open it.
  // Never what serves work (`HELD`): its owner holds it.
  const [row] = access === "private" && !HELD[item.kind] ? await tx.select({ ownerId: table.ownerId }).from(table).where(eq(table.id, item.id)) : [];
  const owner = row ? { ownerId: (await ownerNow(tx, workspaceId, row.ownerId))?.userId ?? row.ownerId } : {};
  await tx
    .update(table)
    .set({ access: access as never, ...owner })
    .where(eq(table.id, item.id));
  await writeList(tx, workspaceId, item, access, grants);
}

/**
 * A Custom trigger's list, changed without its setting: checked as any list, and of one that uses its owner's private account, their
 * own to change, as its setting is (`privateUseAfter`). Recorded in the Audit, as its setting's changes are (`updateIn`).
 */
async function triggerListChanged(tx: Tx, context: Context, item: Item, grants: Grant[]): Promise<void> {
  const { workspaceId } = context.access;
  await checkSubjects(tx, workspaceId, item.kind, grants);
  const [row] = await tx.select().from(triggers).where(eq(triggers.id, item.id));
  if (!row) throw new ORPCError("NOT_FOUND", message("access.notFound"));
  await refuseChange(tx, context, { agentIds: [row.agentId], tableIds: triggerTables(row.config, row.doneWhen) });
  // Stem's, open to others, runs for them: its list is changed as its setting is (`refuseStemTrigger`).
  const stem = await stemChange(tx, workspaceId, context.actorId, row.agentId);
  if (stem) throw new ORPCError("FORBIDDEN", message(stem.key, stem.values));
  if (row.ownerId !== personOfCall(context) && (await usesPrivate(tx, row.agentId, row.config)))
    throw new ORPCError("FORBIDDEN", message("triggers.ownAccess"));
  if (versionOf("custom", null, await grantsOf(tx, workspaceId, item)) === versionOf("custom", null, grants)) return;
  await writeList(tx, workspaceId, item, "custom", grants);
  await recordAudit(tx, {
    ...calledBy(context),
    action: "trigger.accessChanged",
    resource: { type: "trigger", id: item.id },
    details: { agentId: row.agentId, triggerName: recordedName(row), access: "custom" },
  });
}

/** Writes an item's list: none but for Custom. A trigger's setting is written by its own path (`updateIn`), then its list here. */
async function writeList(tx: Tx, workspaceId: string, item: Item, access: Setting, grants: Grant[]): Promise<void> {
  await tx.delete(accessGrants).where(and(eq(accessGrants.workspaceId, workspaceId), eq(accessGrants.itemType, item.kind), eq(accessGrants.itemId, item.id)));
  if (access !== "custom" || !grants.length) return;
  await tx.insert(accessGrants).values(
    grants.map((g) => ({
      id: newId("grant"),
      workspaceId,
      itemType: item.kind,
      itemId: item.id,
      userId: "userId" in g.subject ? g.subject.userId : null,
      teamId: "teamId" in g.subject ? g.subject.teamId : null,
      everyone: "everyone" in g.subject,
      level: g.level,
    })),
  );
}

/** Of `items`, those the caller may open by name and kind, and how many others: never the name of one they can't open. */
async function shown(context: Context, db: Db | Tx, items: Item[]) {
  const { workspaceId } = context.access;
  const open: { kind: CheckedKind; id: string; name: string; manage: boolean; manager: string | null }[] = [];
  let restricted = 0;
  // In one order whatever the walk's: a check reads the same twice (`checksOf`).
  for (const item of items.toSorted((a, b) => Number(`${a.kind}:${a.id}` > `${b.kind}:${b.id}`) - Number(`${a.kind}:${a.id}` < `${b.kind}:${b.id}`))) {
    const row = await itemRow(db, workspaceId, item, callerOf(context, db));
    if (!row) {
      restricted++;
      continue;
    }
    const manage = await hasLevel(callerOf(context, db), workspaceId, item, "manage");
    open.push({ ...item, name: row.name, manage, manager: manage ? null : ((await ownerNow(db, workspaceId, row.ownerId))?.name ?? null) });
  }
  return { open, restricted };
}

/**
 * The dialog's checked state for every item a save writes, the one place it is read: for each, what its change would do, tried
 * with all of them in a transaction that is never kept, who would lose View, what uses it and would stop working for some of its
 * people, how many agents and workflows would stop changing it (a table's), whether the caller would lose Manage, what its save
 * would answer, and what its kind says (`notesOf`); and the version of all that with the item and its change. `set` reads it
 * again under its locks and refuses a save checked otherwise. Names only people and what the caller may open; the rest are counted.
 */
async function checksOf(context: Context, tx: Tx, changes: ChangeInput[], takenOver?: { kind: string; id: string }) {
  const { workspaceId } = context.access;
  const read = [];
  for (const change of changes) {
    const { item, row } = await opened(context, tx, change);
    // Refused as `set` refuses it, before anything is written: only its manager tries a change, and only one `set` would take.
    await refuseSetting(tx, workspaceId, item, change.access);
    if (!(await mayChangeAccess(context, tx, item))) throw new ORPCError("FORBIDDEN", message("access.notManager"));
    await mayGive(context, tx, item.kind, change.access, false);
    await refuseKeyTaken(context, tx, item, change.access);
    const taken = takenOver?.kind === change.kind && takenOver.id === change.id;
    // What uses it, with who each already misses: the change stops it only for people it newly misses.
    const missedBefore = new Map<Item, Set<string>>();
    for (const user of await usedBy(tx, item)) missedBefore.set(user, new Set((await missingAccess(tx, workspaceId, user)).people));
    read.push({
      change,
      missedBefore,
      item,
      // What a trigger's refusal on a private agent is for: a save that opens it, or takes it over.
      widens: widensFrom(row.access, change.access) || taken,
      version: versionFor(item.kind, row, await grantsOf(tx, workspaceId, item)),
      before: await holders(tx, workspaceId, item, "view"),
      // Its list names a built-in team, before or after: who loses access is counted alone.
      byRole:
        (row.access === "custom" && (await namesRoles(tx, await grantsOf(tx, workspaceId, item)))) ||
        (change.access === "custom" && (await namesRoles(tx, change.grants))),
      // Never who registered what serves work (`HELD`): its dialog names them to few (`get`).
      owner: HELD[item.kind] ? null : await ownerNow(tx, workspaceId, row.ownerId),
      notes: await notesOf(tx, { workspaceId, actorId: context.actorId }, item, {
        from: row.access,
        to: change.access,
        takeOver: taken,
      }),
    });
  }
  // Tried in the order `set` locks them, whatever the request's: a preview never holds one row a save waits on while waiting on another.
  const locking = read.toSorted((a, b) => `${a.item.kind}:${a.item.id}`.localeCompare(`${b.item.kind}:${b.item.id}`));
  await lockServing(
    tx,
    locking.map(({ item }) => item),
  );
  for (const { item, change } of locking) await apply(tx, workspaceId, item, change.access, change.grants);
  for (const { item } of locking) await refuseMismatch(context, tx, item);
  const checks = [];
  for (const { change, item, version, before, owner, notes, widens, missedBefore, byRole } of read) {
    const after = new Set(await holders(tx, workspaceId, item, "view"));
    const stopping: Item[] = [];
    for (const [user, missed] of missedBefore) if ((await missingAccess(tx, workspaceId, user)).people.some((id) => !missed.has(id))) stopping.push(user);
    const { open, restricted } = await shown(context, tx, stopping);
    const check = {
      ...item,
      losing: byRole
        ? { names: [], others: before.filter((id) => !after.has(id)).length }
        : await someOf(
            tx,
            before.filter((id) => !after.has(id)),
          ),
      using: { names: open.map((o) => o.name), restricted },
      stopChanging: 0,
      selfLosesManage: !(await hasLevel(callerOf(context, tx), workspaceId, item, "manage")),
      // Made Private by someone else, it is private to whoever owns it, not to them.
      privateTo: change.access === "private" && owner && owner.userId !== context.actorId ? owner.name : null,
      // What its save would answer, said as the setting is chosen: nothing is saved then.
      refused: await refusalOf(context, tx, item, before, widens),
      notes: notes satisfies Notes,
    };
    const hash = createHash("sha256")
      .update(canonicalJson([version, change.access, change.grants, check]))
      .digest("base64url");
    checks.push({ ...check, version: hash.slice(0, 22) });
  }
  return checks;
}

/** The checked state of a change, and of the second one saved with it (`with`): each item's, the change's first. */
const preview = memberProcedure
  .use(notJob)
  .input(Check)
  .handler(async ({ input, context }) => ({
    items: await tried(context.db, (tx) => checksOf(context, tx, [input, ...(input.with ? [input.with] : [])], input.takeOver ? input : undefined)),
  }));

type Refused = {
  people: { names: string[]; others: number };
  /** How many more a built-in team lets in, whose people the caller can't list: counted, some of them perhaps named too. */
  counted?: number;
  missing: z.infer<typeof Subject>[];
  items: { kind: CheckedKind; id: string; name: string; manage: boolean; manager: string | null }[];
  restricted: number;
  fit: { access: Setting; grants: Grant[] };
};
type Saved = { version: string } | { changed: true } | { refused: Refused };

/**
 * Why a change just applied in `tx` is refused, or null: people it lets in (those holding View now and not `before`) can't open
 * what the item uses. Its ways out: the setting that fits (Custom without them, or Private for an item that takes no Custom), and
 * giving them what they lack. A trigger or a workflow opened on an agent still private, with nobody let in, would start nothing,
 * not even for its owner: refused the same way, its agents named (`closedAgentsOf`).
 */
async function refusalOf(context: Context, tx: Tx, item: Item, before: string[], widens: boolean): Promise<Refused | null> {
  const { workspaceId } = context.access;
  const added = (await holders(tx, workspaceId, item, "view")).filter((id) => !before.includes(id));
  const missing = added.length ? await missingAccess(tx, workspaceId, item, added) : { people: [], items: [] };
  // A trigger or a workflow on a private agent, as a save opens it or takes it over: one left as it is, or narrowed, is saved.
  // Whoever else it would let in: a private agent leaves Private as the one fit.
  const closed = !widens ? [] : await closedAgentsOf(tx, item);
  if (!missing.people.length && !closed.length) return null;
  const { open, restricted } = await shown(context, tx, closed.length ? closed.map((id) => ({ kind: "agent" as const, id })) : missing.items);
  const after = await holders(tx, workspaceId, item, "view");
  // Someone the caller can't list is counted, never named: the way out gives the team that lets them in, and the fit leaves them out.
  const list = await listable(context, tx, item, missing.people);
  const kept = await listable(
    context,
    tx,
    item,
    after.filter((id) => !missing.people.includes(id)),
  );
  const grants = kept.named.map((userId) => ({ subject: { userId }, level: "view" as AccessLevel }));
  return {
    people: await someOf(tx, list.named),
    ...(list.counted.length ? { counted: list.counted.length } : {}),
    missing: [...list.named.map((userId) => ({ userId })), ...list.teams.map((teamId) => ({ teamId }))],
    items: open,
    restricted,
    // Nobody missing (a trigger on a private agent): Private, as a list naming its owner alone would start nothing either.
    fit:
      !closed.length && (await settingsOf(tx, workspaceId, item)).includes("custom")
        ? { access: "custom" as const, grants }
        : { access: "private" as const, grants: [] },
  };
}

/** A workflow's current definition. */
async function currentDef(tx: Tx, workflowId: string) {
  const [row] = await tx
    .select({ def: workflowVersions.def })
    .from(workflowVersions)
    .innerJoin(workflows, and(eq(workflows.id, workflowVersions.workflowId), eq(workflows.currentVersion, workflowVersions.version)))
    .where(eq(workflows.id, workflowId));
  return row!.def;
}

/**
 * Changes who has access to an item, and with it, in the same transaction, a second one (`with`: the way out a refusal offered),
 * each checked for Manage and locked in a fixed order. Refused, nothing written, when someone it lets in can't open what the
 * item uses: who, what, and the setting that would fit. `takeOver`: the caller becomes its owner. A changed item is `changed`.
 * The one path that changes an agent's or a trigger's: each kind's own rules go with it (`agentAccessChanged`, `updateIn`).
 */
const set = memberProcedure
  .use(notJob)
  .input(Save.extend({ takeOver: z.boolean().default(false), with: Save.optional() }).refine(twoItems, "The second save is of another item."))
  .handler(async ({ input, context }): Promise<Saved> => {
    const { workspaceId } = context.access;
    const saves = [input, ...(input.with ? [input.with] : [])].sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
    const now = (context.now ?? (() => new Date()))();
    // What goes once the change commits: the Jobs and consults it ends, and every open Inbox, as whose items are changes.
    const out: Out[] = [];
    let moved = false;
    const agentsTo: Setting[] = [];
    try {
      const saved = await context.db.transaction(async (tx): Promise<Saved> => {
        const items: { item: Item; before: string[]; from: Setting; ownerId: string | null }[] = [];
        // Refused before any lock: an item the caller can't open, or whose access they don't manage, is never locked.
        for (const save of saves) {
          const { item } = await opened(context, tx, save);
          await refuseSetting(tx, workspaceId, item, save.access);
          await mayGive(context, tx, item.kind, save.access, input.takeOver && save === input);
          await refuseKeyTaken(context, tx, item, save.access);
          if (!(await mayChangeAccess(context, tx, item))) throw new ORPCError("FORBIDDEN", message("access.notManager"));
        }
        // Before any row lock, as every change of what an agent may consult takes it (`lockConsults`).
        if (saves.some((save) => save.kind === "agent")) await lockConsults(tx, workspaceId);
        // What serves work first, in one order (`lockServing`), then each item in the saves' order, as a preview takes them.
        await lockServing(
          tx,
          saves.map((save) => ({ kind: save.kind as CheckedKind, id: save.id })),
        );
        for (const save of saves) {
          const { table } = KINDS[save.kind as CheckedKind];
          // A workflow's schedule before it, in the order its own changes lock them (`lockSchedule`): its schedule moves below.
          if (save.kind === "workflow") await tx.select({ id: schedules.workflowId }).from(schedules).where(eq(schedules.workflowId, save.id)).for("update");
          await tx.select({ id: table.id }).from(table).where(eq(table.id, save.id)).for("update");
          const { item, row } = await opened(context, tx, save);
          // Locked, as it is now: a trigger made a conversation's meanwhile takes none.
          await refuseSetting(tx, workspaceId, item, save.access);
          if (!(await mayChangeAccess(context, tx, item))) throw new ORPCError("FORBIDDEN", message("access.notManager"));
          items.push({ item, before: await holders(tx, workspaceId, item, "view"), from: row.access, ownerId: row.ownerId });
        }
        // Checked again, locked, as the dialog checked it: anything it said that is otherwise now, and the save is `changed`.
        const checks = await tried(tx, (sp) => checksOf(context, sp, saves, input.takeOver ? input : undefined));
        if (checks.some((check, i) => check.version !== saves[i]!.version)) return { changed: true };
        const main = items.find((i) => i.item.kind === input.kind && i.item.id === input.id)!.item;
        const isMain = (item: Item) => item.kind === main.kind && item.id === main.id;
        for (const save of saves) {
          const { item, from } = items.find((i) => i.item.kind === save.kind && i.item.id === save.id)!;
          const { notes } = checks[saves.indexOf(save)]!;
          if (item.kind === "trigger") {
            // Its own path, with its rules: what its private period took goes, and the owner alone opens the use of their accounts.
            // As it is, nothing: which accounts it may use is its own page's to change (`allowAccount`).
            const takeOver = input.takeOver && isMain(item) ? { takeOver: true as const } : {};
            if (from !== save.access || "takeOver" in takeOver) {
              if (!SETTINGS_OF.trigger.includes(save.access)) throw new ORPCError("BAD_REQUEST", message("access.fixed"));
              if (save.access === "custom") await checkSubjects(tx, workspaceId, item.kind, save.grants);
              const { access } = save;
              // Opened for the accounts its check named, and refused if more items wait than it said would go (`refuseMoreWaiting`):
              // as it opens, or as a poll whose account's use it ends starts from the present (`resetsPoll`).
              const accounts = notes.accounts?.map(({ tool, signIn }) => ({ tool, signIn }));
              const [kind] = await tx.select({ kind: triggers.kind }).from(triggers).where(eq(triggers.id, item.id));
              // As it is taken over too: what its check counted, of a poll of the owner's private account or a private one.
              const counted = (opensFrom(from, access) && takesItems(kind!.kind)) || notes.resetsPoll || notes.takenDrops;
              const expected = counted ? (notes.drops?.waiting ?? 0) : undefined;
              const updated = await updateIn(tx, context, { id: item.id, access, accounts, expected, ...takeOver }, now, { managed: true });
              moved = updated.moves || moved;
              out.push(...updated.settle);
              await writeList(tx, workspaceId, item, save.access, save.grants);
            } else if (save.access === "custom") await triggerListChanged(tx, context, item, save.grants);
            continue;
          }
          await apply(tx, workspaceId, item, save.access, save.grants);
          // As any change of a workflow: one that reaches a table only managers open is a manager's to change (`refuseWorkflow`).
          if (item.kind === "workflow") await refuseWorkflow(tx, context, await currentDef(tx, item.id), null);
          // A model key made Private loses its key: a Private one is always a key its owner typed, their money (`ledger.ts`), never
          // one the workspace pays for that stayed behind. Made Workspace, it keeps it: its owner shares it.
          if (item.kind === "harness" && from === "workspace" && save.access === "private")
            await tx
              .update(harnesses)
              .set({ apiKeySealed: null })
              .where(and(eq(harnesses.id, item.id), eq(harnesses.type, "cloud")));
          if (item.kind !== "agent") continue;
          out.push(...(await agentAccessChanged(tx, context, item.id, from, save.access)));
          if (from !== save.access) agentsTo.push(save.access);
        }
        // Read again as written: the dialog's check, in a savepoint, kept none of its locks.
        for (const save of saves) await refuseMismatch(context, tx, { kind: save.kind as CheckedKind, id: save.id });
        if (input.takeOver && main.kind !== "trigger")
          await tx.update(KINDS[main.kind].table).set({ ownerId: context.actorId }).where(eq(KINDS[main.kind].table.id, main.id));
        // A Private workflow's schedule is its owner's, whoever set it: moved with it, on the workspace's key until they take it over.
        for (const { item } of items) if (item.kind === "workflow") await scheduleToOwner(tx, context, item.id);
        // Only what the save adds counts: people it lets in, each checked against what the item uses.
        for (const { item, before, from } of items) {
          const to = saves.find((s) => s.kind === item.kind && s.id === item.id)!.access;
          const refused = await refusalOf(context, tx, item, before, widensFrom(from, to) || (input.takeOver && isMain(item)));
          // Nothing of the save is kept.
          if (refused) throw new Tried<Saved>({ refused });
        }
        const row = (await itemRow(tx, workspaceId, main))!;
        // Each change, as who made it, once nothing refused it; a save that changed nothing writes none, but a Custom one, whose list
        // may have (names are read when shown).
        for (const { item, before, from, ownerId } of items) {
          const action = AUDITED[item.kind];
          const access = saves.find((s) => s.kind === item.kind && s.id === item.id)!.access;
          const taken = input.takeOver && isMain(item) && ownerId !== context.actorId ? { userId: context.actorId } : {};
          if (!action || (from === access && access !== "custom" && !("userId" in taken))) continue;
          // Who a list let in and took out; Private and Workspace say who already.
          const after = access === "custom" || from === "custom" ? await holders(tx, workspaceId, item, "view") : before;
          const added = after.filter((id) => !before.includes(id));
          const removed = before.filter((id) => !after.includes(id));
          const people =
            after === before
              ? {}
              : {
                  peopleAdded: added.length,
                  peopleRemoved: removed.length,
                  ...(added.length ? { addedUserIds: added } : {}),
                  ...(removed.length ? { removedUserIds: removed } : {}),
                };
          // A runner's row is the workspace's, as its other changes are (`workspace.runner*`).
          const resource =
            item.kind === "runner"
              ? { type: "workspace" as const, id: workspaceId }
              : { type: item.kind === "account" ? ("tool" as const) : (item.kind as AuditResource), id: item.id };
          const runner = item.kind === "runner" ? { runnerId: item.id } : {};
          await recordAudit(tx, { ...calledBy(context), action, resource, details: { access, ...taken, ...people, ...runner } });
        }
        return { version: versionFor(main.kind, row, await grantsOf(tx, workspaceId, main)) };
      });
      context.engine.settled(out);
      for (const to of agentsTo) countAgentAccess(to);
      if (moved || agentsTo.length) context.engine.questionChanged(workspaceId);
      // A skill narrowed leaves the live sessions of whoever can no longer open it (`engine/tooling.ts`).
      if (saves.some((save) => save.kind === "skill")) await context.engine.narrowWorkspaceSessions(workspaceId, context.db);
      return saved;
    } catch (error) {
      if (error instanceof Tried) return error.found as Saved;
      throw error;
    }
  });

export const access = { get, directory, preview, set };
