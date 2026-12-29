import { and, desc, eq, inArray, isNull, not, notLike, or, sql, type SQL } from "drizzle-orm";
import { recordAudits } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { questions, runs, toolEffects, tools, user } from "../db/schema.ts";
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

/**
 * The owner of a private account's call whose person isn't here (gone before an export, or not yet in after a move, until they
 * accept: `imports/join.ts`): no reader is them, so it stays told to nobody else, as a deleted person's call does.
 */
export const OWNER_AWAY = "away";

/**
 * Who may be told of a call and settle it: one made with a person's private account is theirs alone (nobody's while they are away,
 * `OWNER_AWAY`, or once they are gone), any other whoever reads its Job. `reader`: a person, or null for a Job, which is nobody. The
 * one rule the Job page and its stream, the Questions asked about calls, their answers, `settle_call` and an import follow.
 */
export const mayKnow = (call: { ownUserId: string | null }, reader: string | null) => call.ownUserId === null || call.ownUserId === reader;

/** `mayKnow` on `tool_effects`. */
const knownTo = (reader: string | null) =>
  reader === null ? isNull(toolEffects.ownUserId) : or(isNull(toolEffects.ownUserId), eq(toolEffects.ownUserId, reader));

/** Those of `questionIds` asked about a call `reader` may not know of (`mayKnow`): never shown to them. */
export async function askedAboutOthers(db: Db | Tx, questionIds: string[], reader: string | null): Promise<Set<string>> {
  if (!questionIds.length) return new Set();
  const rows = await db
    .select({ id: toolEffects.questionId })
    .from(toolEffects)
    .where(and(inArray(toolEffects.questionId, questionIds), not(knownTo(reader)!)));
  return new Set(rows.map((r) => r.id!));
}

/**
 * What tells the same call again: its tool, its action and its input, keyed with the server's secret so the row holds nothing of
 * the input. After the key that made it (`keyMark`): one made under another key tells nothing (`startEffect`).
 */
export const inputHash = (secrets: SecretBox, toolId: string, action: string, args: Record<string, unknown>) =>
  `${keyMark(secrets)}:${secrets.mac("tool effect", canonical([toolId, action, args]))}`;

/** Which key the install's fingerprints are made under now: none of them says anything of an input. */
const keyMark = (secrets: SecretBox) => secrets.mac("tool effect key", "").slice(0, 8);

/**
 * What stops the same call from going out again: one whose outcome is unknown, or that a person chose not to make again, or the
 * same call under way (so "do it again" lets one out, however many come at once).
 */
export const BLOCKING = ["calling", "uncertain", "declined"] as const;

/**
 * Records a call about to go out, committed before it does, in its Job's workspace; none for a Job that doesn't exist
 * (nothing would show it). `connection`: the process making it (`CloudRunner.connection`). `ownUserId`: whose private
 * account it is made with, if it is (`signInFor`): only they are told of it. `callId`, `stepRunId`: the cloud agent's call
 * or the Tool step it is for. Refused (`blocked`, the call that stops it) while the same call of the same Job is `uncertain`
 * or `declined`: checked under the Job's lock in the transaction that writes the row, so two calls can't both pass. `target`: where
 * it goes and as which account (`targetMark`), kept with its input's fingerprint. A Tool step's call made again on a person's word
 * (its last one `notHappened`) goes only where that one went, with the same account: otherwise it is refused (`changed`), and that
 * one is unknown again, for its person to say what came of it.
 */
export async function startEffect(
  db: Db,
  secrets: SecretBox,
  call: {
    runId: string;
    toolId: string;
    action: string;
    args: Record<string, unknown>;
    connection: string | null;
    ownUserId: string | null;
    target: string;
    callId?: string;
    stepRunId?: string;
    /** Read-only as its tool lists it now: no record is made, but one an earlier listing made still blocks it. */
    readOnly?: boolean;
  },
): Promise<Effect | { blocked: typeof toolEffects.$inferSelect } | { changed: Effect } | undefined> {
  const id = newId("eff");
  const hash = inputHash(secrets, call.toolId, call.action, call.args);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('dispand.tool_effects'), hashtext(${call.runId}))`);
    const [blocked] = await tx
      .select()
      .from(toolEffects)
      .where(
        and(
          eq(toolEffects.runId, call.runId),
          eq(toolEffects.toolId, call.toolId),
          eq(toolEffects.action, call.action),
          // Or one made under another key (the install's secret rotated since) or that a workspace's move brought (none here): any
          // call of its action is it, maybe.
          or(
            eq(toolEffects.inputHash, hash),
            sql`starts_with(${toolEffects.inputHash}, ${`${hash}:`})`,
            notLike(toolEffects.inputHash, `${keyMark(secrets)}:%`),
          ),
          inArray(toolEffects.state, [...BLOCKING]),
        ),
      )
      .orderBy(desc(toolEffects.startedAt))
      .limit(1);
    if (blocked) return { blocked };
    const [last] = call.stepRunId
      ? await tx.select().from(toolEffects).where(eq(toolEffects.stepRunId, call.stepRunId)).orderBy(desc(toolEffects.startedAt)).limit(1)
      : [];
    if (last?.state === "notHappened" && (last.ownUserId !== call.ownUserId || last.inputHash !== `${hash}:${call.target}`)) {
      await tx.update(toolEffects).set({ state: "uncertain", questionId: null, settledBy: null, settledAt: null }).where(eq(toolEffects.id, last.id));
      await recordUncertain(tx, [last.id]);
      return { changed: { id: last.id } };
    }
    if (call.readOnly) return undefined;
    const [made] = await tx
      .insert(toolEffects)
      .select(
        tx
          .select({
            id: sql<string>`${id}`.as("id"),
            workspaceId: runs.workspaceId,
            runId: runs.id,
            toolId: sql<string>`${call.toolId}`.as("tool_id"),
            action: sql<string>`${call.action}`.as("action"),
            inputHash: sql<string>`${`${hash}:${call.target}`}`.as("input_hash"),
            state: sql<"calling">`'calling'`.as("state"),
            connection: sql<string | null>`${call.connection}::text`.as("connection"),
            ownUserId: sql<string | null>`${call.ownUserId}::text`.as("own_user_id"),
            callId: sql<string | null>`${call.callId ?? null}::text`.as("call_id"),
            stepRunId: sql<string | null>`${call.stepRunId ?? null}::text`.as("step_run_id"),
            questionId: sql<string | null>`null::text`.as("question_id"),
            settledBy: sql<string | null>`null::text`.as("settled_by"),
            startedAt: sql<Date>`now()`.as("started_at"),
            settledAt: sql<Date | null>`null::timestamptz`.as("settled_at"),
          })
          .from(runs)
          .where(eq(runs.id, call.runId)),
      )
      .returning({ id: toolEffects.id });
    return made;
  });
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
export async function uncertainCalls(db: Db | Tx, which?: SQL, changed?: (runId: string) => void): Promise<number> {
  const rows = await db.transaction(async (tx) => {
    const rows = await tx
      .update(toolEffects)
      .set({ state: "uncertain" })
      .where(and(eq(toolEffects.state, "calling"), which))
      .returning({ id: toolEffects.id, runId: toolEffects.runId });
    if (rows.length)
      await recordUncertain(
        tx,
        rows.map((m) => m.id),
      );
    return rows;
  });
  const marked = rows.length;
  if (!marked) return 0;
  // An open Job page shows it at once (`Engine.effectsChanged`).
  for (const runId of new Set(rows.map((r) => r.runId))) changed?.(runId);
  counts.counter("dispand.tool.effects").add(marked, { "dispand.tool.effect": "uncertain" });
  emitLog("tools", "warn", "tool calls left without an answer", { "dispand.count": marked });
  return marked;
}

/**
 * For processes that share one database: the calls of a process that is gone (its `connection`, as
 * `releaseReservationsOf` frees its reservations) become `uncertain`. `changed`: told each Job marked, to tell its open pages
 * (`Engine.effectsChanged`).
 */
export const uncertainCallsOf = (db: Db, connection: string, changed?: (runId: string) => void) =>
  // A held workspace's stay as they are until its release, which marks them (`Engine.redrainReleased`).
  uncertainCalls(db, and(eq(toolEffects.connection, connection), notHeld(toolEffects.workspaceId)), changed);

/** One `tool.uncertain` row per call: the Job, the tool and the action, never the input. */
export async function recordUncertain(db: Db | Tx, ids: string[]) {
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
    .select({
      id: toolEffects.id,
      toolId: toolEffects.toolId,
      action: toolEffects.action,
      startedAt: toolEffects.startedAt,
      toolName: tools.name,
      // Its Question while it can still be answered: one ended with its step or run asks nobody any more.
      questionId: questions.id,
    })
    .from(toolEffects)
    .leftJoin(tools, eq(tools.id, toolEffects.toolId))
    .leftJoin(questions, and(eq(questions.id, toolEffects.questionId), eq(questions.status, "pending")))
    .where(and(eq(toolEffects.runId, runId), eq(toolEffects.state, "uncertain"), knownTo(reader)))
    .orderBy(toolEffects.startedAt, sql`${toolEffects.id}`);
