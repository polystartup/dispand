import { and, eq, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { audit } from "../db/schema.ts";
import type { TableScope } from "../platform/bundles.ts";
import { readableRun, type RunReader } from "../workspace/access.ts";
import type { AuditAction, AuditResult } from "./model.ts";
import { closedAccount, jobView, ownRows, readableRows, RESTRICTED_ITEM } from "./list.ts";

/**
 * Audit rows counted by what they record: the action, how it ended, and the details that tell
 * what it was about (a platform tool and its table, an agent's tool and its action, a question's
 * kind and its answer, a memory's scope). Ids, names, kinds and counts only, as the rows hold.
 */
export type AuditGroup = {
  /** The Job the rows are of, if any. */
  jobId: string | null;
  action: AuditAction;
  result: AuditResult;
  /** A platform call's tool (`rows_create`). */
  tool: string | null;
  tableId: string | null;
  /** An agent's tool (`tool.call`), its name then and the action called. */
  toolId: string | null;
  toolName: string | null;
  toolAction: string | null;
  questionKind: string | null;
  decision: string | null;
  scope: string | null;
  /** Why a call was refused (`callPlatformTool`). */
  reason: string | null;
  /** Whether the call ran from an approved item, or asked for one (its row names the proposal). */
  proposed: boolean;
  n: number;
  /** The sum of their `items` (how many rows a delete removed), a row without it counting as one. */
  items: number;
};

const detail = (key: string) => sql<string | null>`${audit.details}->>${key}`;

/**
 * The rows of `workspaceId` that `where` names, grouped (`AuditGroup`), as their reader may see
 * them: the rows `listAudit` would list them (another's private memory left out, and for a Job the
 * rows of runs it can't read and of tables outside `tables`). A Job's page reads its own rows this
 * way (`where`: its `jobId`); anything else that counts what a Job did reads the same.
 */
export async function groupedAudit(
  db: Db | Tx,
  viewer: { id: string; job?: RunReader["job"] },
  workspaceId: string,
  where: SQL,
  tables?: TableScope,
): Promise<AuditGroup[]> {
  const reader = { db: db as Db, ownerId: viewer.id, job: viewer.job };
  // An account the viewer can't use: its name and the action called held back, as the Audit list does (`heldBack`).
  const held = (value: SQL<string | null>) => sql<string | null>`case when ${closedAccount(reader, workspaceId)} then ${RESTRICTED_ITEM} else ${value} end`;
  return (
    db
      .select({
        jobId: audit.jobId,
        action: audit.action,
        result: audit.result,
        tool: detail("tool"),
        tableId: detail("tableId"),
        toolId: detail("toolId"),
        toolName: held(detail("toolName")),
        toolAction: held(detail("action")),
        questionKind: detail("questionKind"),
        decision: detail("decision"),
        scope: detail("scope"),
        reason: detail("reason"),
        proposed: sql<boolean>`${audit.details} ? 'proposalId'`,
        n: sql<number>`count(*)::int`,
        items: sql<number>`sum(coalesce((${audit.details}->>'items')::int, 1))::int`,
      })
      .from(audit)
      .where(
        and(
          eq(audit.workspaceId, workspaceId),
          where,
          ...jobView(tables, workspaceId),
          ownRows(viewer.id, !!viewer.job),
          viewer.job ? readableRows(readableRun(reader)!) : undefined,
        ),
      )
      // By position: the details' expressions hold a parameter each, which the database wouldn't match twice.
      .groupBy(sql`1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13`)
  );
}
