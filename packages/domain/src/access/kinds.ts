import { type Column, not, type SQL, sql } from "drizzle-orm";
import { accessGrants, type AccessKind, type AccessLevel, agents, triggers } from "../db/schema.ts";

// The kinds the shared check covers, and whether everyone may see an item of one. It imports the schema alone: modules
// build SQL with it as they load (record names, `triggers/access.ts`), before the check's own imports could be ready.

/** Where a kind keeps its access and owner, which workspace an item is in, and what Workspace gives everyone of it. */
type Kind = { table: typeof agents | typeof triggers; workspaceId: Column | SQL; gives: AccessLevel; named: SQL };

export const KINDS = {
  agent: { table: agents, workspaceId: agents.workspaceId, gives: "edit", named: sql`'agent'` },
  trigger: {
    table: triggers,
    workspaceId: sql`(select ${agents.workspaceId} from ${agents} where ${agents.id} = ${triggers.agentId})`,
    gives: "edit",
    named: sql`'trigger'`,
  },
} satisfies Partial<Record<AccessKind, Kind>>;

/** The kinds this check covers so far: the others still keep their own (`access/readers.test.ts`). */
export type CheckedKind = keyof typeof KINDS;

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
