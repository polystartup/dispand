import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { ORPCError } from "@orpc/server";
import { and, eq, exists, is, ne, not, or, type SQL, sum } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";
import * as schema from "../db/schema.ts";
import type { Db, Tx } from "../db/client.ts";
import { inScope, isSharedBySeveral, SYSTEM } from "../db/scope.ts";
import { requireConfirmed } from "../exports/confirm.ts";
import { alone } from "../exports/start.ts";
import { errorKind } from "../log.ts";
import { type Message, message, SayError } from "../messages/index.ts";
import { type InitialContext, orgOwnerProcedure, saidError } from "../rpc/context.ts";
import { runnerCommand } from "../runners/procedures.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { ownedWorkspace } from "../workspace/authorize.ts";
import { refuseHeld } from "../workspace/gate.ts";
import type { Into } from "./ids.ts";
import { accountsIn } from "./people.ts";
import { type ImportReview, type Receiving, type Refused, reviewArchive } from "./review.ts";
import { stagePart, discard, MAX_PART_BYTES, receivedOf, roomFor, stagedArchive, type Staging } from "./staged.ts";

// An organization's owner uploads an encrypted archive into one of its workspaces, and reads what loading it would do. Nothing of the
// workspace is written here: the file waits in the install's store as it came, encrypted, and the passphrase is asked for by what reads it.
// What loads it is in `run.ts`.

const traces = tracer("workspace");
const imported = meter("workspace").counter("dispand.workspace.imports", {
  description: "Parts of uploaded archives, reviews and loads of them, and what was held given back, by how each ended",
});

/** Counts how a step of an import ended: refused is what its person was told why. */
export async function counted<T>(
  step: "part" | "review" | "run" | "join",
  work: () => Promise<T>,
  resultOf: (done: T) => "ok" | "refused" = () => "ok",
): Promise<T> {
  const add = (result: "ok" | "refused" | "failed") => imported.add(1, { "dispand.import.step": step, "dispand.result": result });
  try {
    const done = await work();
    add(resultOf(done));
    return done;
  } catch (err) {
    add(err instanceof SayError || err instanceof ORPCError ? "refused" : "failed");
    throw err;
  }
}

export type Asked = Pick<InitialContext, "db" | "authDb" | "auth" | "files" | "exportsDir"> & { ownerId: string; access: { organizationId: string } };
export const Target = z.object({ workspaceId: z.string().min(1) });

/** Where parts wait, and where this process reads the file, a piece at a time and encrypted. */
export async function stagingOf({ db, files, exportsDir }: Asked): Promise<Staging> {
  const dir = exportsDir ?? tmpdir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return { db, files, dir };
}

/** Where the file goes, by the session alone: one of the caller's organization's workspaces, or NOT_FOUND. */
export async function intoOf(context: Asked, workspaceId: string): Promise<Into> {
  const { organizationId } = context.access;
  await ownedWorkspace(context.db, organizationId, workspaceId);
  return { organizationId, workspaceId, ownerId: context.ownerId };
}

/** The skill and the marketplaces every workspace is made with. */
const MADE_WITH = { skill: () => eq(schema.skillPackages.builtIn, true), marketplace: () => eq(schema.marketplaces.builtIn, true) };

/**
 * What a workspace just made may hold, by table: the rows a condition matches, or all of the table's. A row of any other table that names a
 * workspace is something the load would delete, so a table added later counts unless it is listed here.
 */
export const NEW_HOLDS = new Map<PgTable, true | ((ownerId: string) => SQL)>([
  // The file itself, as it arrives.
  [schema.importParts, true],
  // What was done there, not something in it: creating the workspace and confirming who loads the file write some.
  [schema.audit, true],
  [schema.marketplaces, MADE_WITH.marketplace],
  [schema.skillPackages, MADE_WITH.skill],
  [schema.workspaceMembers, (ownerId) => eq(schema.workspaceMembers.userId, ownerId)],
  [schema.morningSummaries, (ownerId) => eq(schema.morningSummaries.userId, ownerId)],
]);

/** Every table with a `workspace_id`, with that column. */
export const WORKSPACE_TABLES = Object.values(schema as Record<string, unknown>).flatMap((table) => {
  if (!is(table, PgTable)) return [];
  const workspaceId = getTableConfig(table).columns.find((c) => c.name === "workspace_id");
  return workspaceId ? [{ table, workspaceId }] : [];
});

/** Whether the workspace holds anything a new one doesn't, its owner's own being `ownerId`. */
const holdsMore = (db: Db | Tx, workspaceId: string, ownerId: string) =>
  or(
    ...WORKSPACE_TABLES.flatMap(({ table, workspaceId: of }) => {
      const allowed = NEW_HOLDS.get(table);
      if (allowed === true) return [];
      return [
        exists(
          db
            .select({ of })
            .from(table)
            .where(and(eq(of, workspaceId), allowed && not(allowed(ownerId)))),
        ),
      ];
    }),
  )!;

/** Refuses a workspace that isn't empty, but one moved away: it is held, and what it holds is in the copy that went on. */
export async function targetOf(db: Db | Tx, { workspaceId, ownerId }: Into): Promise<Receiving["target"]> {
  const [row] = await db
    .select({ heldAt: schema.workspaces.heldAt, exportedAt: schema.workspaces.exportedAt, more: holdsMore(db, workspaceId, ownerId) })
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId));
  if (row?.heldAt && row.exportedAt) return "moved";
  await refuseHeld(db, eq(schema.workspaces.id, workspaceId));
  if (row?.more) throw new ORPCError("CONFLICT", message("import.notEmpty"));
  return "empty";
}

/**
 * Whether this install holds no workspace but this one, of whichever organization: what decides if a file may bring accounts. One that
 * several organizations share is never one workspace's own, even while it is the only one there. `db`: as opened.
 */
export async function isAlone(db: Db, workspaceId: string, on: Db | Tx = db): Promise<boolean> {
  if (isSharedBySeveral(db)) return false;
  const others = await inScope(SYSTEM, () =>
    on.select({ id: schema.workspaces.id }).from(schema.workspaces).where(ne(schema.workspaces.id, workspaceId)).limit(1),
  );
  return others.length === 0;
}

/** What decides how the archive is loaded, read of this install and never of the file. */
export async function receivingOf({ db, authDb, auth }: Asked, into: Into): Promise<Receiving> {
  const { organizationId, workspaceId } = into;
  const target = await targetOf(db, into);
  const [limit] = await db
    .select({ most: schema.organizations.filesQuotaBytes, used: schema.organizations.filesUsedBytes })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, organizationId));
  // Those of a workspace moved away make room for the file's.
  const [there] = await db
    .select({ bytes: sum(schema.attachments.size).mapWith(Number) })
    .from(schema.attachments)
    .where(eq(schema.attachments.workspaceId, workspaceId));
  const [owner] = await authDb.select({ email: schema.user.email }).from(schema.user).where(eq(schema.user.id, into.ownerId));
  const [workspace] = await db.select({ name: schema.workspaces.name }).from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId));
  return {
    ...{ into, target, workspace: workspace!.name, address: auth.options.baseURL },
    ...{ accountsOf: accountsIn(authDb), ownerEmail: owner!.email.toLowerCase(), alone: await isAlone(db, workspaceId) },
    filesLeft: limit?.most == null ? null : Math.max(0, limit.most - limit.used + (there?.bytes ?? 0)),
  };
}

/** Runs `work` in the scope of the workspace the file goes into. */
export const inTarget = <T>(into: Into, work: () => Promise<T>) =>
  inScope({ userId: into.ownerId, organizationId: into.organizationId, workspaceId: into.workspaceId }, work);

/** Why no file can go into the workspace now, else null. */
async function refusalOf(db: Db, into: Into): Promise<Message | null> {
  try {
    await targetOf(db, into);
    return null;
  } catch (err) {
    if (err instanceof ORPCError) return err.data as Message;
    throw err;
  }
}

/** How much of the file has arrived, for an upload to go on from there, and how much more may; and why none can go there, if so. */
export const importStatus = orgOwnerProcedure.input(Target).handler(async ({ context, input }) => {
  const at = await stagingOf(context);
  const into = await intoOf(context, input.workspaceId);
  const { received, refused } = await inTarget(into, async () => ({
    received: await receivedOf(context.db, into),
    refused: await refusalOf(context.db, into),
  }));
  return { received, room: await roomFor(at, received), part: MAX_PART_BYTES, refused };
});

/**
 * Takes the next part of the file. Only its owner's confirmation begins an upload (`requireConfirmed`), which then may last longer than
 * that does: what follows is of no use without the passphrase, and nothing is read before they confirm again.
 */
export const importPart = orgOwnerProcedure.input(Target.extend({ offset: z.int().min(0), part: z.file().min(1) })).handler(({ context, input }) =>
  counted("part", async () => {
    const { workspaceId, offset, part } = input;
    if (part.size > MAX_PART_BYTES) throw new SayError("import.partTooLarge", { max: MAX_PART_BYTES / 2 ** 20 });
    if (offset === 0) await requireConfirmed(context);
    const into = await intoOf(context, workspaceId);
    const at = await stagingOf(context);
    return inTarget(into, async () => {
      if (offset === 0) await targetOf(context.db, into);
      return { received: await stagePart(at, into, offset, new Uint8Array(await part.arrayBuffer())) };
    });
  }),
);

/** Deletes what has arrived. */
export const importDiscard = orgOwnerProcedure.input(Target).handler(async ({ context, input }) => {
  const into = await intoOf(context, input.workspaceId);
  await inTarget(into, () => discard(context, into));
  return { received: 0 };
});

/** What reads the file: in the request that confirmed who asks again, with its passphrase. */
export const Opening = Target.extend({ passphrase: z.string().min(1).max(1000) });

/**
 * Reads the file for its owner, who confirmed again, as a stream of one answer, `answer`'s: a large file takes minutes. One at a time in a
 * process, whether the stream is read or not.
 */
export async function reading<T>(
  context: Asked & Parameters<typeof requireConfirmed>[0],
  { workspaceId, passphrase }: z.infer<typeof Opening>,
  signal: AbortSignal | undefined,
  answer: (into: Into, asked: Parameters<typeof reviewArchive>) => Promise<T>,
): Promise<AsyncGenerator<T, void, void>> {
  await requireConfirmed(context);
  const into = await intoOf(context, workspaceId);
  const at = await stagingOf(context);
  const receiving = await inTarget(into, () => receivingOf(context, into));
  const staged = await inTarget(into, () => stagedArchive(at, into));
  if (!staged) throw new ORPCError("NOT_FOUND", message("import.nothing"));
  const done = alone();
  // At once: what ends it frees the next.
  const answered = inTarget(into, () => answer(into, [staged, { passphrase }, at.dir, receiving, signal])).finally(done);
  answered.catch(() => {});
  return (async function* () {
    yield await answered.catch((err: unknown) => {
      throw saidError(err);
    });
  })();
}

/** The file's runners as an owner is told of them. `command`: what takes the runner to this install, run on its machine; null where this install has no address a runner may use, or for one that reconnects by itself. */
export function withCommands(context: Parameters<typeof runnerCommand>[0], runners: Accepted["runners"]) {
  const command = runnerCommand(context, "move");
  return { ...runners, listed: runners.listed.map((r) => ({ ...r, command: r.reconnects ? null : command })) };
}
type Accepted = Extract<ImportReview, { ok: true }>;
/** The review, with what each machine is to run. */
export type ImportReviewed = Refused | (Omit<Accepted, "runners"> & { runners: ReturnType<typeof withCommands> });

/** What loading the file would do, or why it would be refused (`imports/review.ts`): it writes nothing to the workspace. */
export const importReview = orgOwnerProcedure.input(Opening).handler(({ context, input, signal }) =>
  reading<ImportReviewed>(context, input, signal, (into, asked) =>
    counted(
      "review",
      () =>
        inSpan(traces, "workspace.import.review", { "dispand.workspace.id": into.workspaceId }, errorKind, async () => {
          const review = await reviewArchive(...asked);
          return review.ok ? { ...review, runners: withCommands(context, review.runners) } : review;
        }),
      (review) => (review.ok ? "ok" : "refused"),
    ),
  ),
);
