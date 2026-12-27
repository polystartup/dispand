import { ORPCError } from "@orpc/server";
import { and, eq, inArray, or, type SQL } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { questions, runs } from "../db/schema.ts";
import { EngineError, passOn } from "../engine/errors.ts";
import { isRunBound } from "../engine/views.ts";
import { errorKind } from "../log.ts";
import { message } from "../messages/index.ts";
import type { PlatformApp } from "../platform/call.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import { readableRun } from "../workspace/access.ts";
import { manages } from "../workspace/authorize.ts";
import { workspacePeopleRows } from "../workspace/people.ts";
import { type Answerer, inbox, ofWorkspace } from "./answer.ts";
import { mayReceive, reachedAt, staysPut, takeOverAfter } from "./receive.ts";

// A person moves an item that waits: its addressee passes it to a colleague, a manager takes over one that has waited a
// day. Here, whether the caller sees the item at all (NOT_FOUND otherwise); the rest is `QuestionFlow.reassign`'s.

const traces = tracer("questions");

/** The item `questionId`, of those `seen` lets the caller see; one that never moves for want of a run is refused here. */
async function itemOf({ db }: Pick<PlatformApp, "db">, questionId: string, seen: SQL | undefined) {
  const [q] = await db
    .select()
    .from(questions)
    .where(and(eq(questions.id, questionId), seen));
  if (!q) throw new ORPCError("NOT_FOUND", message("questions.notFound"));
  if (!isRunBound(q)) throw new ORPCError("BAD_REQUEST", message("questions.move.kind"));
  return q;
}

/** `QuestionFlow.reassign`, its refusals as the procedure's. */
function reassign(app: PlatformApp, questionId: string, move: Parameters<PlatformApp["engine"]["reassign"]>[1]): Promise<void> {
  return inSpan(traces, "question.reassign", { "dispand.question.reroute": move.reason }, errorKind, () =>
    app.engine.reassign(questionId, move).catch((err: unknown) => {
      if (!(err instanceof EngineError)) throw err;
      const code = { NOT_FOUND: "NOT_FOUND", NOT_PENDING: "CONFLICT", FORBIDDEN: "FORBIDDEN" }[err.code as string] ?? "BAD_REQUEST";
      throw new ORPCError(code, passOn(err));
    }),
  );
}

/** `userId` passes an item of their Inbox to `to`. */
export async function passItem(app: PlatformApp, { userId, workspaceId }: Answerer, questionId: string, to: string): Promise<void> {
  await itemOf(app, questionId, inbox(app.db, userId, workspaceId));
  await reassign(app, questionId, { by: userId, to, reason: "passed" });
}

/** `userId`, who manages the workspace, takes over an item of a run they may read, but one asked apart, which its person alone is told of (`tools/ask-later.ts`). */
export async function takeOverItem(app: PlatformApp, { userId, workspaceId }: Answerer, questionId: string): Promise<void> {
  const { db } = app;
  const readable = inArray(
    questions.runId,
    db
      .select({ id: runs.id })
      .from(runs)
      .where(readableRun({ db, ownerId: userId })),
  );
  await itemOf(app, questionId, and(ofWorkspace(db, workspaceId), or(and(readable, eq(questions.apart, false)), inbox(db, userId, workspaceId))));
  await reassign(app, questionId, { by: userId, to: userId, reason: "taken" });
}

/** The people of the workspace the item's addressee may pass it to, by name: each checked as the pass checks them (`mayReceive`). */
export async function receiversOf(app: PlatformApp, { userId, organizationId, workspaceId }: Answerer & { organizationId: string }, questionId: string) {
  const q = await itemOf(app, questionId, inbox(app.db, userId, workspaceId));
  if (q.status !== "pending") throw new ORPCError("CONFLICT", message("questions.answer.notPending"));
  const kept = await app.db.transaction((tx) => staysPut(tx, q));
  if (kept) throw new ORPCError("BAD_REQUEST", message(kept.key, kept.values));
  const out = [];
  for (const { userId: id, name, organizationRole, workspaceRole } of await workspacePeopleRows(app.db, { organizationId, workspaceId }))
    if (id !== userId && (await mayReceive(app.db, id, q))) out.push({ id, name, role: organizationRole === "owner" ? organizationRole : workspaceRole! });
  return out;
}

/**
 * For the Job's page, an item that waits on someone else than `reader`, who manages the workspace: since when it waits on
 * them (`reachedAt`, from the Audit, so nobody else is told), and whether `reader` may take it over now, as
 * `QuestionFlow.reassign` would let them (a day on, an item that may move, whether or not its addressee may still be asked).
 */
export async function waitOf(db: Db, reader: string, questionId: string): Promise<{ waitingSince?: Date; takeOver?: boolean }> {
  return db.transaction(async (tx) => {
    const [q] = await tx.select().from(questions).where(eq(questions.id, questionId));
    if (!q || !isRunBound(q) || q.status !== "pending") return {};
    const [run] = await tx.select({ workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, q.runId));
    if (!(await manages(tx, run!.workspaceId, reader))) return {};
    const since = await reachedAt(tx, run!.workspaceId, q);
    const takeOver = Date.now() - since.getTime() >= takeOverAfter.ms && !(await staysPut(tx, q)) && (await mayReceive(tx, reader, q));
    return { waitingSince: since, takeOver };
  });
}
