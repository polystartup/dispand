import { and, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import {
  agentConsults,
  agents,
  agentSkills,
  agentTools,
  harnesses,
  pageVersions,
  skillPackages,
  skillPackageTools,
  tools,
  triggers,
  user,
  widgets,
  workflows,
  workflowVersions,
} from "../db/schema.ts";
import { agentIdsOf } from "../workflows/model.ts";
import { hasRole } from "../workspace/authorize.ts";
import { holders, type Item } from "./items.ts";
import { everyone, type CheckedKind, READ_ONLY_VIEWS } from "./kinds.ts";

// Who can't open what an item uses: the one function every refused save, proposal and start asks (`missingAccess`), over
// one map of what each kind names (`USES`), which "what uses this" reads backwards (`usedBy`).

/** The latest version of each page: what the page is. */
const latest = sql`${pageVersions.version} = (select max(v.version) from ${pageVersions} v where v.page_id = ${pageVersions.pageId})`;
/** The trigger ids a version's powers press or switch, and the agent ids whose triggers it switches. */
const pressed = sql`coalesce(${pageVersions.powers}->'startAgents', '[]'::jsonb) || coalesce(${pageVersions.powers}->'switchTriggers'->'triggers', '[]'::jsonb)`;
const switched = sql`coalesce(${pageVersions.powers}->'switchTriggers'->'agents', '[]'::jsonb)`;
/** The workflow ids a version's powers start. */
const started = sql`coalesce(${pageVersions.powers}->'startWorkflows', '[]'::jsonb)`;
/** A workflow's current version. */
const current = and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion));

/** The skills an agent carries, of its own workspace. */
const skillsOf = async (db: Db | Tx, agentId: string): Promise<Item[]> =>
  (
    await db
      .select({ id: agentSkills.packageId })
      .from(agentSkills)
      .innerJoin(agents, eq(agents.id, agentSkills.agentId))
      .innerJoin(skillPackages, and(eq(skillPackages.id, agentSkills.packageId), eq(skillPackages.workspaceId, agents.workspaceId)))
      .where(eq(agentSkills.agentId, agentId))
  ).map((r) => ({ kind: "skill" as const, id: r.id }));

/** The tool accounts an agent uses: its own, and those its skill packages of its workspace require (`agents/skills-and-tools.ts`). */
async function accountsOf(db: Db | Tx, agentId: string): Promise<Item[]> {
  const own = await db.select({ id: agentTools.toolId }).from(agentTools).where(eq(agentTools.agentId, agentId));
  const brought = await db
    .select({ id: skillPackageTools.toolId })
    .from(agentSkills)
    .innerJoin(agents, eq(agents.id, agentSkills.agentId))
    .innerJoin(skillPackages, and(eq(skillPackages.id, agentSkills.packageId), eq(skillPackages.workspaceId, agents.workspaceId)))
    .innerJoin(skillPackageTools, eq(skillPackageTools.packageId, skillPackages.id))
    .where(eq(agentSkills.agentId, agentId));
  return restrictedOf(db, [...new Set([...own, ...brought].map((r) => r.id))]);
}

/** Of these accounts, all but those open to everyone: one is missing to no one, so the walk reads no holders of it. One gone stays, missing to all. */
async function restrictedOf(db: Db | Tx, ids: string[]): Promise<Item[]> {
  if (!ids.length) return [];
  const open = new Set(
    (
      await db
        .select({ id: tools.id })
        .from(tools)
        .where(and(inArray(tools.id, ids), everyone("account")))
    ).map((r) => r.id),
  );
  return ids.filter((id) => !open.has(id)).map((id) => ({ kind: "account" as const, id }));
}

/** The tool account a poll trigger reads. */
const polledBy = sql<string | null>`case when ${triggers.kind} = 'poll' then ${triggers.config}->>'toolId' end`;

/**
 * What an item of each kind names: a trigger its agent and the account it polls; an agent its harness, those its model rule
 * names, the agents it consults by name, its tool accounts (only those not everyone may use) and its skills; a page the triggers,
 * agents and workflows its powers and forms start or switch; a CLI harness its runner; a workflow the agents its steps run. Only
 * kinds the check covers.
 */
const USES: Record<CheckedKind, (db: Db | Tx, id: string) => Promise<Item[]>> = {
  agent: async (db, id) => [
    // Its harness, and those its model rule names (a rule naming none takes what it may open as it matches: `ruleCandidates`).
    ...(await db.select({ id: agents.harnessId }).from(agents).where(eq(agents.id, id))).map((r) => ({ kind: "harness" as const, id: r.id })),
    // Only those that still exist in its workspace: a rule keeps a deleted one's id, which matches nothing (`requireRuleHarnesses`).
    ...(
      await db
        .select({ id: harnesses.id })
        .from(agents)
        .innerJoin(
          harnesses,
          and(eq(harnesses.workspaceId, agents.workspaceId), ne(harnesses.id, agents.harnessId), sql`${agents.modelRule}->'harness' ? ${harnesses.id}`),
        )
        .where(eq(agents.id, id))
    ).map((r) => ({ kind: "harness" as const, id: r.id })),
    ...(
      await db
        .select({ id: agentConsults.consultedId })
        .from(agentConsults)
        .innerJoin(agents, eq(agents.id, agentConsults.agentId))
        .where(and(eq(agentConsults.agentId, id), eq(agents.consultMode, "whitelist")))
    ).map((r) => ({ kind: "agent" as const, id: r.id })),
    ...(await accountsOf(db, id)),
    ...(await skillsOf(db, id)),
  ],
  trigger: async (db, id) => {
    const [row] = await db.select({ agentId: triggers.agentId, toolId: polledBy }).from(triggers).where(eq(triggers.id, id));
    return row ? [{ kind: "agent" as const, id: row.agentId }, ...(await restrictedOf(db, row.toolId ? [row.toolId] : []))] : [];
  },
  page: async (db, id) => {
    const [version] = await db
      .select({ triggers: sql<string[]>`${pressed}`, agents: sql<string[]>`${switched}`, workflows: sql<string[]>`${started}` })
      .from(pageVersions)
      .where(and(eq(pageVersions.pageId, id), latest));
    const forms = await db
      .select({ id: widgets.triggerId })
      .from(widgets)
      .where(and(eq(widgets.pageId, id), isNotNull(widgets.triggerId)));
    const workflowForms = await db
      .select({ id: widgets.workflowId })
      .from(widgets)
      .where(and(eq(widgets.pageId, id), isNotNull(widgets.workflowId)));
    return [
      ...[...new Set([...(version?.triggers ?? []), ...forms.map((f) => f.id!)])].map((triggerId) => ({ kind: "trigger" as const, id: triggerId })),
      ...(version?.agents ?? []).map((agentId) => ({ kind: "agent" as const, id: agentId })),
      ...[...new Set([...(version?.workflows ?? []), ...workflowForms.map((f) => f.id!)])].map((workflowId) => ({ kind: "workflow" as const, id: workflowId })),
    ];
  },
  // A CLI harness runs on its runner; a model key on nothing of the workspace's.
  harness: async (db, id) =>
    (await db.select({ id: harnesses.runnerId }).from(harnesses).where(eq(harnesses.id, id))).flatMap((r) =>
      r.id ? [{ kind: "runner" as const, id: r.id }] : [],
    ),
  runner: async () => [],
  // An account names nothing.
  account: async () => [],
  workflow: async (db, id) => {
    const [version] = await db.select({ def: workflowVersions.def }).from(workflows).innerJoin(workflowVersions, current).where(eq(workflows.id, id));
    return version ? agentIdsOf(version.def).map((agentId) => ({ kind: "agent" as const, id: agentId })) : [];
  },
  // A skill names no item the check covers.
  skill: async () => [],
};

/** The pages whose latest version names it (`condition` on its powers). */
const pagesNaming = async (db: Db | Tx, condition: ReturnType<typeof sql>): Promise<Item[]> =>
  (await db.select({ id: pageVersions.pageId }).from(pageVersions).where(and(latest, condition))).map((r) => ({ kind: "page" as const, id: r.id }));

/**
 * What names an item: the agents that consult an agent by name, its triggers, the pages that switch them and the workflows
 * whose steps run it; the pages that press or switch a trigger; the pages that start a workflow; a harness's agents; a
 * runner's harnesses; an account's agents and poll triggers.
 */
const USED_BY: Record<CheckedKind, (db: Db | Tx, id: string) => Promise<Item[]>> = {
  agent: async (db, id) => [
    ...(
      await db
        .select({ id: agentConsults.agentId })
        .from(agentConsults)
        .innerJoin(agents, eq(agents.id, agentConsults.agentId))
        .where(and(eq(agentConsults.consultedId, id), eq(agents.consultMode, "whitelist")))
    ).map((r) => ({ kind: "agent" as const, id: r.id })),
    ...(await db.select({ id: triggers.id }).from(triggers).where(eq(triggers.agentId, id))).map((r) => ({ kind: "trigger" as const, id: r.id })),
    ...(await pagesNaming(db, sql`${switched} ? ${id}`)),
    ...(
      await db
        .select({ id: workflows.id })
        .from(workflows)
        .innerJoin(workflowVersions, current)
        .where(sql`jsonb_path_exists(${workflowVersions.def}, '$.**.agentId ? (@ == $id)', jsonb_build_object('id', ${id}::text))`)
    ).map((r) => ({ kind: "workflow" as const, id: r.id })),
  ],
  trigger: async (db, id) => [
    ...(await pagesNaming(db, sql`${pressed} ? ${id}`)),
    ...(await db.selectDistinct({ id: widgets.pageId }).from(widgets).where(eq(widgets.triggerId, id))).map((r) => ({ kind: "page" as const, id: r.id })),
  ],
  // Nothing names a page.
  page: async () => [],
  harness: async (db, id) =>
    (
      await db
        .select({ id: agents.id })
        .from(agents)
        .where(or(eq(agents.harnessId, id), sql`${agents.modelRule}->'harness' ? ${id}`))
    ).map((r) => ({ kind: "agent" as const, id: r.id })),
  runner: async (db, id) =>
    (await db.select({ id: harnesses.id }).from(harnesses).where(eq(harnesses.runnerId, id))).map((r) => ({ kind: "harness" as const, id: r.id })),
  // The agents that use an account, by their own tools or their skill packages', and the triggers that poll it.
  account: async (db, id) => {
    const own = await db.select({ id: agentTools.agentId }).from(agentTools).where(eq(agentTools.toolId, id));
    const brought = await db
      .selectDistinct({ id: agentSkills.agentId })
      .from(skillPackageTools)
      .innerJoin(skillPackages, eq(skillPackages.id, skillPackageTools.packageId))
      .innerJoin(agentSkills, eq(agentSkills.packageId, skillPackages.id))
      .innerJoin(agents, and(eq(agents.id, agentSkills.agentId), eq(agents.workspaceId, skillPackages.workspaceId)))
      .where(eq(skillPackageTools.toolId, id));
    const polls = await db
      .select({ id: triggers.id })
      .from(triggers)
      .where(sql`${polledBy} = ${id}`);
    return [
      ...[...new Set([...own, ...brought].map((r) => r.id))].map((agentId) => ({ kind: "agent" as const, id: agentId })),
      ...polls.map((r) => ({ kind: "trigger" as const, id: r.id })),
    ];
  },
  workflow: async (db, id) => [
    ...(await pagesNaming(db, sql`${started} ? ${id}`)),
    ...(await db.selectDistinct({ id: widgets.pageId }).from(widgets).where(eq(widgets.workflowId, id))).map((r) => ({ kind: "page" as const, id: r.id })),
  ],
  // The agents that carry it.
  skill: async (db, id) =>
    (await db.select({ id: agentSkills.agentId }).from(agentSkills).where(eq(agentSkills.packageId, id))).map((r) => ({ kind: "agent" as const, id: r.id })),
};

const key = (i: Item) => `${i.kind}:${i.id}`;

/** Everything an item uses, following the agents it runs or consults: each visited once, the item itself left out. */
export const usesOf = (db: Db | Tx, item: Item): Promise<Item[]> => walk(db, item, USES, new Map([[key(item), item]]));

/** What uses an item, directly or through what uses that: each visited once. */
export const usedBy = (db: Db | Tx, item: Item): Promise<Item[]> => walk(db, item, USED_BY, new Map([[key(item), item]]));

async function walk(db: Db | Tx, from: Item, next: typeof USES, seen: Map<string, Item>): Promise<Item[]> {
  const queue = [from];
  const found: Item[] = [];
  for (let at = queue.shift(); at; at = queue.shift()) {
    for (const item of await next[at.kind](db, at.id)) {
      if (seen.has(key(item))) continue;
      seen.set(key(item), item);
      found.push(item);
      queue.push(item);
    }
  }
  return found;
}

/**
 * Who of `people` can't view what the item uses, and which of its uses each lacks: `people` defaults to everyone who can view
 * the item now. An item is left out when nobody misses it. Read-only people never miss what they don't use: an agent or a trigger
 * (`READ_ONLY_VIEWS`). Read in the caller's transaction, as it stands there.
 */
export async function missingAccess(db: Db | Tx, workspaceId: string, item: Item, people?: string[]): Promise<{ people: string[]; items: Item[] }> {
  const users = people ?? (await holders(db, workspaceId, item, "view"));
  const missing = new Set<string>();
  const items: Item[] = [];
  const uses = await usesOf(db, item);
  const working =
    uses.some((used) => !READ_ONLY_VIEWS.includes(used.kind)) && users.length
      ? new Set(
          (
            await db
              .select({ id: user.id })
              .from(user)
              .where(and(inArray(user.id, users), hasRole(db, user.id, workspaceId)))
          ).map((r) => r.id),
        )
      : new Set<string>();
  for (const used of uses) {
    const viewers = new Set(await holders(db, workspaceId, used, "view"));
    const lacking = users.filter((u) => !viewers.has(u) && (READ_ONLY_VIEWS.includes(used.kind) || working.has(u)));
    if (!lacking.length) continue;
    items.push(used);
    for (const u of lacking) missing.add(u);
  }
  return { people: [...missing].sort((a, b) => Number(a > b) - Number(a < b)), items };
}
