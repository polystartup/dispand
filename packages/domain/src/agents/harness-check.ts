import { openToAllAt } from "../access/kinds.ts";
import { ORPCError } from "@orpc/server";
import { and, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { accessible, type Caller as CheckCaller } from "../access/check.ts";
import type { Db, Tx } from "../db/client.ts";
import { harnesses, runners } from "../db/schema.ts";
import type { Effort } from "../harnesses/model.ts";
import { message } from "../messages/index.ts";
import type { ModelRule } from "../models/match.ts";

/**
 * The harness, with the runner it runs on (none for a cloud harness), while `viewer` may have work run on it (`accessible`);
 * `shared`: only one that serves everyone's work, a Private one being its owner's alone (`runners/serves.ts`).
 */
export async function requireHarness(
  db: Db | Tx,
  workspaceId: string,
  harnessId: string,
  viewer: CheckCaller,
  { effort, shared = false }: { effort?: Effort | null; shared?: boolean } = {},
) {
  const [row] = await db
    .select({ kind: harnesses.kind, runnerId: harnesses.runnerId })
    .from(harnesses)
    .where(
      and(
        eq(harnesses.id, harnessId),
        eq(harnesses.workspaceId, workspaceId),
        accessible("harness", viewer, "view"),
        // A CLI harness, only on a runner the viewer may have work run on, not unpaired.
        or(
          isNull(harnesses.runnerId),
          exists(
            db
              .select({ one: sql`1` })
              .from(runners)
              .where(and(eq(runners.id, harnesses.runnerId), isNull(runners.revokedAt), accessible("runner", viewer, "view"))),
          ),
        ),
        shared
          ? and(
              openToAllAt(harnesses.access),
              or(
                isNull(harnesses.runnerId),
                exists(
                  db
                    .select({ one: sql`1` })
                    .from(runners)
                    .where(and(eq(runners.id, harnesses.runnerId), openToAllAt(runners.access))),
                ),
              ),
            )
          : undefined,
      ),
    );
  if (!row) throw new ORPCError("NOT_FOUND", message("agent.harnessNotFound"));
  if (effort && row.kind === "openai-compatible") throw new ORPCError("BAD_REQUEST", message("agent.effortUnavailable"));
  return row;
}

/**
 * Refuses a rule that names a harness of the workspace `viewer` may not have work run on: a Private one is its owner's to name.
 * One since deleted stays named, as a rename keeps the tag.
 */
export async function requireRuleHarnesses(db: Db | Tx, workspaceId: string, rule: ModelRule | null | undefined, viewer: CheckCaller, shared = false) {
  if (!rule?.harness.length) return;
  // `shared` (Stem): only ones that serve everyone's work, on a runner that does.
  const open = shared
    ? sql`(${openToAllAt(harnesses.access)} and (${harnesses.runnerId} is null or exists (select 1 from ${runners} where ${runners.id} = ${harnesses.runnerId} and ${openToAllAt(runners.access)} and ${runners.revokedAt} is null)))`
    : and(
        accessible("harness", viewer, "view"),
        or(
          isNull(harnesses.runnerId),
          exists(
            db
              .select({ one: sql`1` })
              .from(runners)
              .where(and(eq(runners.id, harnesses.runnerId), isNull(runners.revokedAt), accessible("runner", viewer, "view"))),
          ),
        ),
      );
  const [closed] = await db
    .select({ id: harnesses.id })
    .from(harnesses)
    .where(and(inArray(harnesses.id, rule.harness), eq(harnesses.workspaceId, workspaceId), sql`(${open}) is not true`))
    .limit(1);
  if (closed) throw new ORPCError("NOT_FOUND", message("agent.harnessNotFound"));
}
