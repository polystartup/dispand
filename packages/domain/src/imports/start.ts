import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORPCError } from "@orpc/server";
import { and, eq, ne, not, type SQL, sum } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";
import * as schema from "../db/schema.ts";
import type { Db } from "../db/client.ts";
import { inScope, isSharedBySeveral, SYSTEM } from "../db/scope.ts";
import { requireConfirmed } from "../exports/confirm.ts";
import { alone } from "../exports/start.ts";
import { errorKind } from "../log.ts";
import { message, SayError } from "../messages/index.ts";
import { adoptsPushKeys } from "../push/keys.ts";
import { type InitialContext, orgOwnerProcedure, saidError } from "../rpc/context.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { ownedWorkspace } from "../workspace/authorize.ts";
import { refuseHeld } from "../workspace/gate.ts";
import type { Into } from "./ids.ts";
import { type ImportReview, type Receiving, reviewArchive } from "./review.ts";
import { addPart, discard, MAX_PART_BYTES, receivedOf, roomFor, stagedArchive } from "./staged.ts";

// An organization's owner uploads an encrypted archive into one of its workspaces, and reads what loading it would do. Nothing of the
// workspace is written here: the file waits on disk as it came, encrypted, and the passphrase is asked for by what reads it.

const traces = tracer("workspace");
const imported = meter("workspace").counter("dispand.workspace.imports", { description: "Parts of uploaded archives and reviews of them, by how each ended" });

/** Counts how a step of an import ended: refused is what its person was told why. */
async function counted<T>(step: "part" | "review", work: () => Promise<T>, resultOf: (done: T) => "ok" | "refused" = () => "ok"): Promise<T> {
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

type Asked = Pick<InitialContext, "db" | "auth" | "importsDir" | "exportsDir"> & { ownerId: string; access: { organizationId: string } };
const Target = z.object({ workspaceId: z.string().min(1) });

const dirOf = (context: Asked) => context.importsDir ?? join(tmpdir(), "dispand-imports");

/** Where the file goes, by the session alone: one of the caller's organization's workspaces, or NOT_FOUND. */
async function intoOf(context: Asked, workspaceId: string): Promise<Into> {
  const { organizationId } = context.access;
  await ownedWorkspace(context.db, organizationId, workspaceId);
  return { organizationId, workspaceId, ownerId: context.ownerId };
}

/** What a person puts in a workspace, by where each says which it is in. One just made has a built-in skill and marketplaces, and its owner's settings. */
const HELD_IN: { table: PgTable; workspaceId: PgColumn; but?: SQL }[] = [
  schema.tables,
  schema.harnesses,
  schema.runners,
  schema.tools,
  schema.plugins,
  schema.agents,
  schema.workflows,
  schema.runs,
  schema.pages,
  schema.memories,
  schema.attachments,
  { table: schema.skillPackages, workspaceId: schema.skillPackages.workspaceId, but: not(schema.skillPackages.builtIn) },
  { table: schema.marketplaces, workspaceId: schema.marketplaces.workspaceId, but: not(schema.marketplaces.builtIn) },
].map((of) => ("table" in of ? of : { table: of, workspaceId: of.workspaceId }));

/** Refuses a workspace that isn't empty, but one moved away: it is held, and what it holds is in the copy that went on. */
async function targetOf(db: Db, { workspaceId }: Into): Promise<Receiving["target"]> {
  const [row] = await db
    .select({ heldAt: schema.workspaces.heldAt, exportedAt: schema.workspaces.exportedAt })
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId));
  if (row?.heldAt && row.exportedAt) return "moved";
  await refuseHeld(db, eq(schema.workspaces.id, workspaceId));
  for (const { table, workspaceId: of, but } of HELD_IN)
    if (
      (
        await db
          .select({ of })
          .from(table)
          .where(and(eq(of, workspaceId), but))
          .limit(1)
      ).length > 0
    )
      throw new ORPCError("CONFLICT", message("import.notEmpty"));
  return "empty";
}

/** What decides how the archive is loaded, read of this install and never of the file. */
async function receivingOf({ db, auth }: Asked, into: Into): Promise<Receiving> {
  const { organizationId, workspaceId } = into;
  const target = await targetOf(db, into);
  // Ids alone, of whichever organization: only whether there is one.
  const others = await inScope(SYSTEM, () =>
    db.select({ id: schema.workspaces.id }).from(schema.workspaces).where(ne(schema.workspaces.id, workspaceId)).limit(1),
  );
  const [limit] = await db
    .select({ most: schema.organizations.filesQuotaBytes, used: schema.organizations.filesUsedBytes })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, organizationId));
  // Those of a workspace moved away make room for the file's.
  const [there] = await db
    .select({ bytes: sum(schema.attachments.size).mapWith(Number) })
    .from(schema.attachments)
    .where(eq(schema.attachments.workspaceId, workspaceId));
  return {
    ...{ into, target, adoptsPushKeys: adoptsPushKeys(db), address: auth.options.baseURL },
    // One that several organizations share is never one workspace's own, even while it is the only one there.
    alone: others.length === 0 && !isSharedBySeveral(db),
    filesLeft: limit?.most == null ? null : Math.max(0, limit.most - limit.used + (there?.bytes ?? 0)),
  };
}

/** Runs `work` in the scope of the workspace the file goes into. */
const inTarget = <T>(into: Into, work: () => Promise<T>) =>
  inScope({ userId: into.ownerId, organizationId: into.organizationId, workspaceId: into.workspaceId }, work);

/** How much of the file has arrived, for an upload to go on from there, and how much more may. */
export const importStatus = orgOwnerProcedure.input(Target).handler(async ({ context, input }) => {
  const dir = dirOf(context);
  const received = await receivedOf(dir, await intoOf(context, input.workspaceId));
  return { received, room: await roomFor(dir, received), part: MAX_PART_BYTES };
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
    if (offset === 0) await inTarget(into, () => targetOf(context.db, into));
    return { received: await addPart(dirOf(context), into, offset, new Uint8Array(await part.arrayBuffer())) };
  }),
);

/** Deletes what has arrived. */
export const importDiscard = orgOwnerProcedure.input(Target).handler(async ({ context, input }) => {
  await discard(dirOf(context), await intoOf(context, input.workspaceId));
  return { received: 0 };
});

/**
 * What loading the file would do, or why it would be refused (`imports/review.ts`): it writes nothing to the workspace. A stream of one
 * answer, as an export's check: a large file takes minutes.
 */
export const importReview = orgOwnerProcedure.input(Target.extend({ passphrase: z.string().min(1).max(1000) })).handler(async ({ context, input, signal }) => {
  await requireConfirmed(context);
  const into = await intoOf(context, input.workspaceId);
  const receiving = await inTarget(into, () => receivingOf(context, into));
  const staged = await stagedArchive(dirOf(context), into);
  if (!staged) throw new ORPCError("NOT_FOUND", message("import.nothing"));
  const done = alone();
  // At once, whether the stream is read or not: what ends it frees the next.
  const reviewed = counted(
    "review",
    async () => {
      const dir = context.exportsDir ?? tmpdir();
      await mkdir(dir, { recursive: true, mode: 0o700 });
      return inSpan(traces, "workspace.import.review", { "dispand.workspace.id": into.workspaceId }, errorKind, () =>
        reviewArchive(staged, { passphrase: input.passphrase }, dir, receiving, signal),
      );
    },
    (review) => (review.ok ? "ok" : "refused"),
  ).finally(done);
  reviewed.catch(() => {});
  return (async function* (): AsyncGenerator<ImportReview, void, void> {
    yield await reviewed.catch((err: unknown) => {
      throw saidError(err);
    });
  })();
});
