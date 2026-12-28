import { and, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { recordAudits } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { runs, toolEffects, tools, user } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { canonical } from "../platform/canonical.ts";
import type { SecretBox } from "../secrets.ts";
import { emitLog, meter } from "../telemetry/index.ts";
import { notHeld } from "../workspace/gate.ts";

const counts = meter("tools");

/**
 * The record of a Job's calls that may change something (`tool_effects`): `calling` committed before the call goes out,
 * then `done` or `failed` once its server answered, or `uncertain` when no answer came to go by (it timed out, its
 * connection was lost after it was sent, its server said it may have acted). A call still `calling` when its process
 * is gone becomes `uncertain` too (`uncertainCalls`). Read-only actions get no row: a lost answer changes nothing.
 */
export type Effect = { id: string };

/** What tells the same call again: its tool, its action and its input, keyed with the server's secret so the row holds nothing of the input. */
export const inputHash = (secrets: SecretBox, toolId: string, action: string, args: Record<string, unknown>) =>
  secrets.mac("tool effect", canonical([toolId, action, args]));

/**
 * Records a call about to go out, committed before it does, in its Job's workspace; none for a Job that doesn't exist
 * (nothing would show it). `connection`: the process making it (`CloudRunner.connection`). `ownUserId`: whose private
 * account it is made with, if it is (`signInFor`): only they are told of it.
 */
export async function startEffect(
  db: Db,
  secrets: SecretBox,
  call: { runId: string; toolId: string; action: string; args: Record<string, unknown>; connection: string | null; ownUserId: string | null },
): Promise<Effect | undefined> {
  const id = newId("eff");
  const hash = inputHash(secrets, call.toolId, call.action, call.args);
  const [made] = await db
    .insert(toolEffects)
    .select(
      db
        .select({
          id: sql<string>`${id}`.as("id"),
          workspaceId: runs.workspaceId,
          runId: runs.id,
          toolId: sql<string>`${call.toolId}`.as("tool_id"),
          action: sql<string>`${call.action}`.as("action"),
          inputHash: sql<string>`${hash}`.as("input_hash"),
          state: sql<"calling">`'calling'`.as("state"),
          connection: sql<string | null>`${call.connection}::text`.as("connection"),
          ownUserId: sql<string | null>`${call.ownUserId}::text`.as("own_user_id"),
          startedAt: sql<Date>`now()`.as("started_at"),
          settledAt: sql<Date | null>`null::timestamptz`.as("settled_at"),
        })
        .from(runs)
        .where(eq(runs.id, call.runId)),
    )
    .returning({ id: toolEffects.id });
  return made;
}

/**
 * Settles a call as its answer says, unless a recovery already took it as `uncertain` (its process was taken for gone):
 * that stays, for the agent or a person to settle. Counted by state.
 */
export async function settleEffect(db: Db, effect: Effect, state: "done" | "failed" | "uncertain"): Promise<void> {
  // With its Audit row, in one transaction: an uncertain call never goes without it.
  const settled = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(toolEffects)
      .set({ state, settledAt: state === "uncertain" ? null : new Date() })
      .where(and(eq(toolEffects.id, effect.id), eq(toolEffects.state, "calling")))
      .returning({ id: toolEffects.id });
    if (row && state === "uncertain") await recordUncertain(tx, [row.id]);
    return row;
  });
  if (settled) counts.counter("dispand.tool.effects").add(1, { "dispand.tool.effect": state });
}

/**
 * The calls still `calling` among `which` become `uncertain`: their process is gone, and with it their answer. Each
 * leaves its Audit row (`tool.uncertain`). Gives how many.
 */
export async function uncertainCalls(db: Db, which?: SQL): Promise<number> {
  const marked = await db.transaction(async (tx) => {
    const rows = await tx
      .update(toolEffects)
      .set({ state: "uncertain" })
      .where(and(eq(toolEffects.state, "calling"), which))
      .returning({ id: toolEffects.id });
    if (rows.length)
      await recordUncertain(
        tx,
        rows.map((m) => m.id),
      );
    return rows.length;
  });
  if (!marked) return 0;
  counts.counter("dispand.tool.effects").add(marked, { "dispand.tool.effect": "uncertain" });
  emitLog("tools", "warn", "tool calls left without an answer", { "dispand.count": marked });
  return marked;
}

/**
 * For processes that share one database: the calls of a process that is gone (its `connection`, as
 * `releaseReservationsOf` frees its reservations) become `uncertain`.
 */
export const uncertainCallsOf = (db: Db, connection: string) =>
  // A held workspace's stay as they are until its release, which marks them (`Engine.redrainReleased`).
  uncertainCalls(db, and(eq(toolEffects.connection, connection), notHeld(toolEffects.workspaceId)));

/** One `tool.uncertain` row per call: the Job, the tool and the action, never the input. */
async function recordUncertain(db: Db | Tx, ids: string[]) {
  const rows = await db
    .select({ e: toolEffects, ownerId: runs.ownerId, agentId: runs.agentId, toolName: tools.name, own: user.id })
    .from(toolEffects)
    .innerJoin(runs, eq(runs.id, toolEffects.runId))
    .leftJoin(tools, eq(tools.id, toolEffects.toolId))
    .leftJoin(user, eq(user.id, toolEffects.ownUserId))
    .where(inArray(toolEffects.id, ids));
  await recordAudits(
    db,
    rows.map(({ e, ownerId, agentId, toolName, own }) => ({
      workspaceId: e.workspaceId,
      // One with a person's private account is theirs alone (`audit/list.ts` `ownRows`), as on the Job page.
      ownerId: own ?? ownerId,
      actor: { type: "job" as const, runId: e.runId },
      agentId,
      jobId: e.runId,
      action: "tool.uncertain" as const,
      resource: { type: "tool" as const, id: e.toolId },
      details: { toolId: e.toolId, ...(toolName ? { toolName } : {}), action: e.action, ...(e.ownUserId ? { scope: "person" } : {}) },
    })),
  );
}

/**
 * A Job's calls whose outcome is unknown, oldest first, as `reader` may be told of them: the Job page's line (`runs.get`).
 * One made with a person's private account is theirs alone, as its result was (`InstalledTools.stillPrivate`).
 */
export const uncertainOf = (db: Db | Tx, runId: string, reader: string | null) =>
  db
    .select({ id: toolEffects.id, toolId: toolEffects.toolId, action: toolEffects.action, startedAt: toolEffects.startedAt, toolName: tools.name })
    .from(toolEffects)
    .leftJoin(tools, eq(tools.id, toolEffects.toolId))
    .where(
      and(
        eq(toolEffects.runId, runId),
        eq(toolEffects.state, "uncertain"),
        reader === null ? isNull(toolEffects.ownUserId) : or(isNull(toolEffects.ownUserId), eq(toolEffects.ownUserId, reader)),
      ),
    )
    .orderBy(toolEffects.startedAt, sql`${toolEffects.id}`);
