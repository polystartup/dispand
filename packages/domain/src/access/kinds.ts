import { type Column, not, type SQL, sql } from "drizzle-orm";
import { accessGrants, type AccessKind, type AccessLevel, agents, harnesses, pages, runners, skillPackages, tools, triggers, workflows } from "../db/schema.ts";

// The kinds the shared check covers, and whether everyone may see an item of one. It imports the schema alone: modules
// build SQL with it as they load (record names, `triggers/access.ts`), before the check's own imports could be ready.

/** Where a kind keeps its access, owner and name, which workspace an item is in, and what Workspace gives everyone of it. */
type Kind = {
  table: typeof agents | typeof triggers | typeof pages | typeof runners | typeof harnesses | typeof workflows | typeof tools | typeof skillPackages;
  name: Column;
  workspaceId: Column | SQL;
  gives: AccessLevel;
  named: SQL;
};

export const KINDS = {
  agent: { table: agents, name: agents.name, workspaceId: agents.workspaceId, gives: "edit", named: sql`'agent'` },
  trigger: {
    table: triggers,
    name: triggers.name,
    workspaceId: sql`(select ${agents.workspaceId} from ${agents} where ${agents.id} = ${triggers.agentId})`,
    gives: "edit",
    named: sql`'trigger'`,
  },
  page: { table: pages, name: pages.title, workspaceId: pages.workspaceId, gives: "edit", named: sql`'page'` },
  // A runner, and a harness (a model key, or a CLI on a runner): View is having work run on it; editing takes the permission.
  // A revoked runner is in no workspace: nobody opens it again.
  runner: {
    table: runners,
    name: runners.name,
    workspaceId: sql`(case when ${runners.revokedAt} is null then ${runners.workspaceId} end)`,
    gives: "view",
    named: sql`'runner'`,
  },
  harness: { table: harnesses, name: harnesses.name, workspaceId: harnesses.workspaceId, gives: "view", named: sql`'harness'` },
  workflow: { table: workflows, name: workflows.name, workspaceId: workflows.workspaceId, gives: "edit", named: sql`'workflow'` },
  // A tool's shared account: Workspace gives everyone the use of it; editing it takes more (`tools/access.ts`).
  account: { table: tools, name: tools.name, workspaceId: tools.workspaceId, gives: "view", named: sql`'account'` },
  skill: { table: skillPackages, name: skillPackages.name, workspaceId: skillPackages.workspaceId, gives: "edit", named: sql`'skill'` },
} satisfies Partial<Record<AccessKind, Kind>>;

/** The kinds a Read-only person may view, at most: they use no agent, trigger, runner or harness (tables keep their own check). */
export const READ_ONLY_VIEWS: readonly CheckedKind[] = ["page"];

/** The kinds this check covers so far: the others still keep their own (`access/readers.test.ts`). */
export type CheckedKind = keyof typeof KINDS;

/** The kinds a run keeps as its limits (`limits.ts`): the agents, triggers, pages, shared tool accounts and skills a Job uses, and the workflow a run is of. Each other kind says why not (`limits.test.ts`). */
export const LIMITED = ["agent", "trigger", "page", "account", "workflow", "skill"] as const satisfies readonly CheckedKind[];
export type LimitedKind = (typeof LIMITED)[number];

/**
 * Whether everyone who can open the workspace may view an item of `kind`: Workspace, or Custom with everyone on its list.
 * What its name, its counts and what others may use of it go by. No db: it embeds in any statement.
 */
export function everyone(kind: CheckedKind): SQL {
  const { table, workspaceId, named } = KINDS[kind];
  // Literals, no parameters: the same text twice in one statement (a `select distinct` ordered by it) is one expression.
  const listed = sql`exists (select 1 from ${accessGrants} where ${accessGrants.workspaceId} = ${workspaceId} and ${accessGrants.itemType} = ${named} and ${accessGrants.itemId} = ${table.id} and ${accessGrants.everyone})`;
  return sql`(${table.access} = 'workspace' or (${table.access} = 'custom' and ${listed}))`;
}

/** Restricted: not everyone may view it (`everyone`). */
export const restricted = (kind: CheckedKind): SQL => not(everyone(kind));

// The setting alone, with no list read, for rows already in hand (`settings.ts`, which the web app shares) and filters on one column.
export { byList, isRestricted, openToAll, ownersAlone } from "./settings.ts";

/** The same questions of an `access` column. Literals, as `everyone`: the same text twice in one statement is one expression. */
export const openToAllAt = (access: Column): SQL => sql`(${access} = 'workspace')`;
export const restrictedAt = (access: Column): SQL => sql`(${access} <> 'workspace')`;
export const ownersAloneAt = (access: Column): SQL => sql`(${access} = 'private')`;
export const byListAt = (access: Column): SQL => sql`(${access} = 'custom')`;
