import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORPCError } from "@orpc/server";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { sealArchive } from "../archive/envelope.ts";
import { type Kind, PURPOSES } from "../archive/format.ts";
import { planArchive } from "../archive/write.ts";
import { recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { runs, stepRuns, workspaces } from "../db/schema.ts";
import { inScope } from "../db/scope.ts";
import { errorKind, logError } from "../log.ts";
import { message, say } from "../messages/index.ts";
import { type InitialContext, orgOwnerProcedure } from "../rpc/context.ts";
import { tellExported } from "../spending/items.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { ownedWorkspace } from "../workspace/authorize.ts";
import { requireConfirmed } from "./confirm.ts";
import { type Exported, withWorkspace } from "./workspace.ts";

// An organization's owner downloads an encrypted copy of a workspace, to move it or to keep it
// (`docs/architecture/workspace-archive.md`). Nothing is written in clear, and no copy stays: the bytes go to the browser as
// they are made, from one read of the database at one moment.

/** How long the browser may take nothing before the export ends: it holds a transaction of the database open. */
const STALLED_MS = 2 * 60_000;
export const MIN_PASSPHRASE = 12;

const traces = tracer("workspace");
const exported = meter("workspace").counter("dispand.workspace.exports", { description: "Exports of a workspace, by what each was for and how it ended" });

/** One at a time in a process, a check included: each holds the ids of a whole workspace, and a passphrase's key takes 256 MiB. */
let under = false;
function alone(): () => void {
  if (under) throw new ORPCError("CONFLICT", message("export.underWay"));
  under = true;
  return () => {
    under = false;
  };
}

type Placed = Pick<InitialContext, "db" | "authDb" | "auth" | "files" | "secrets"> & { ownerId: string; access: { organizationId: string } };
const sourceOf = ({ db, authDb, auth, files, secrets, access }: Placed, workspaceId: string): Exported => ({
  ...{ db, authDb, files, secrets, workspaceId, organizationId: access.organizationId },
  address: auth.options.baseURL,
});
const scopeOf = ({ ownerId, access }: Placed, workspaceId: string) => ({ userId: ownerId, organizationId: access.organizationId, workspaceId });

/** The most changes one check lists; the rest is a count. */
const MAX_LISTED = 1000;
/** Kinds each record of which is the workspace's to see. Of any other, someone's private conversation, page or memory among them, a change is told without the item's name. */
const SHARED = new Set<Kind>([
  "tables",
  "fields",
  "rows",
  "plugins",
  "pluginTables",
  "tools",
  "skills",
  "agents",
  "triggers",
  "workflows",
  "pages",
  "harnesses",
]);

/**
 * What an export would change to fit the format, each by its item and never by a value; what can't be exported is refused by
 * its name. Nothing is written, held or told.
 */
export const exportPlan = orgOwnerProcedure.input(z.object({ workspaceId: z.string().min(1) })).handler(async ({ context, input, signal }) => {
  await ownedWorkspace(context.db, context.access.organizationId, input.workspaceId);
  const done = alone();
  try {
    const { repairs } = await inScope(scopeOf(context, input.workspaceId), () =>
      withWorkspace(sourceOf(context, input.workspaceId), (model) => planArchive(model, signal)),
    );
    const listed = repairs
      .slice(0, MAX_LISTED)
      .map(({ kind, at, change, name }) =>
        SHARED.has(kind) && name !== null ? say(`archive.repair.${change}`, { item: name, at }) : say(`export.unnamed.${change}`, { at }),
      );
    return { changes: listed, more: repairs.length - listed.length };
  } finally {
    done();
  }
});

/** Jobs of the workspace at work now: held, it starts none, and these end as they would. */
async function jobsAtWork(tx: Tx, workspaceId: string): Promise<number> {
  const [row] = await tx
    .select({ jobs: sql<number>`count(distinct ${runs.id})`.mapWith(Number) })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    // A session in its turn, or a step Dispand runs itself: a chat that waits for its person isn't at work.
    .where(
      and(
        eq(runs.workspaceId, workspaceId),
        eq(stepRuns.status, "running"),
        sql`(${stepRuns.working} or (${stepRuns.harnessId} is null and ${stepRuns.sessionId} is null and ${stepRuns.queuedAt} is null))`,
      ),
    );
  return row?.jobs ?? 0;
}

const COUNTED = ["people", "tables", "rows", "files", "agents", "triggers", "workflows", "tools", "jobs", "messages"] as const satisfies Kind[];

export const ExportInput = z.object({
  workspaceId: z.string().min(1),
  purpose: z.enum(PURPOSES),
  passphrase: z.string().min(MIN_PASSPHRASE).max(1000),
});

/**
 * Starts an export: `body` is the encrypted file, made as it is read. Called by the download route alone, never over the
 * API (`apps/web/src/server/exports.ts`), and refused as any procedure of the organization's owner is. To move, the workspace is held first, and stays so: its Jobs at work end before
 * anything is read, so the file misses nothing they do. What can't be exported is refused here, before a byte is given; what
 * fails after that ends `body` with an error, and the reader refuses a file cut short.
 */
export const startExport = orgOwnerProcedure.input(ExportInput).handler(async ({ context, input }) => {
  const { workspaceId, purpose, passphrase } = input;
  const { organizationId } = context.access;
  await requireConfirmed(context);
  const { name } = await ownedWorkspace(context.db, organizationId, workspaceId);
  const done = alone();
  try {
    return await inScope(scopeOf(context, workspaceId), async () => {
      const now = context.now?.() ?? new Date();
      const by = {
        workspaceId,
        ownerId: context.ownerId,
        actor: { type: "user" as const, userId: context.ownerId },
        resource: { type: "workspace" as const, id: workspaceId },
      };
      if (purpose === "move") {
        const jobs = await context.db.transaction(async (tx) => {
          const [held] = await tx
            .update(workspaces)
            .set({ heldAt: now, releasedAt: null })
            .where(and(eq(workspaces.id, workspaceId), isNull(workspaces.heldAt)))
            .returning({ id: workspaces.id });
          if (held) await recordAudit(tx, { ...by, action: "workspace.held", details: {} });
          return jobsAtWork(tx, workspaceId);
        });
        if (jobs > 0) throw new ORPCError("CONFLICT", message("export.jobsRunning", { workspace: name, count: jobs }));
      }
      const from = sourceOf(context, workspaceId);
      const counts = await withWorkspace(from, (_, names) => Promise.resolve(Object.fromEntries(COUNTED.map((kind) => [kind, names.count(kind)]))));
      // Told and recorded before a byte leaves: whoever takes the file, or only a part of it, did so in the open.
      await context.db.transaction(async (tx) => {
        if (purpose === "move") await tx.update(workspaces).set({ exportedAt: now }).where(eq(workspaces.id, workspaceId));
        await recordAudit(tx, { ...by, action: "workspace.exported", details: { purpose, ...counts } });
        await tellExported(tx, { workspaceId, organizationId }, { by: context.ownerId, at: now, purpose });
      });
      context.engine.questionChanged(workspaceId);
      const body = await sealed(from, { purpose, passphrase, dir: context.exportsDir ?? tmpdir(), writtenBy: `dispand ${context.commit ?? "0"}` }, done);
      return { name: fileName(name, now), body };
    });
  } catch (err) {
    done();
    throw err;
  }
});

type Sealed = { purpose: (typeof PURPOSES)[number]; passphrase: string; dir: string; writtenBy: string };

/** The encrypted file as the browser reads it, once the whole workspace was checked. `done` is called once, however it ends. */
async function sealed(from: Exported, { purpose, passphrase, dir, writtenBy }: Sealed, done: () => void): Promise<ReadableStream<Uint8Array>> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stop = new AbortController();
  let checked!: () => void;
  let refused!: (err: unknown) => void;
  const plan = new Promise<void>((resolve, reject) => ([checked, refused] = [resolve, reject]));
  // Its failure is the stream's too, which may meet it first.
  plan.catch(() => {});
  const pieces = sealArchive(
    { passphrase },
    dir,
    (out) =>
      inSpan(traces, "workspace.export", { "dispand.export.purpose": purpose, "dispand.workspace.id": from.workspaceId }, errorKind, () =>
        withWorkspace(from, async (model) => {
          const { write } = await planArchive({ ...model, purpose }, stop.signal);
          checked();
          await write(out, writtenBy);
        }),
      ).catch((err: unknown) => {
        refused(err);
        throw err;
      }),
    stop.signal,
  );
  let ended = false;
  let stalled: NodeJS.Timeout | undefined;
  const end = (result: "ok" | "failed" | "left") => {
    clearTimeout(stalled);
    if (ended) return;
    ended = true;
    exported.add(1, { "dispand.export.purpose": purpose, "dispand.result": result });
    done();
  };
  const leave = async (result: "failed" | "left") => {
    stop.abort();
    // It deletes what waited on disk, and ends the transaction.
    await pieces.return(undefined).catch(() => {});
    end(result);
  };
  let first: IteratorResult<Uint8Array> | undefined;
  try {
    // The reading starts with the first piece, which comes before the check is over.
    first = await pieces.next();
    await plan;
  } catch (err) {
    await leave("failed");
    throw err;
  }
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        clearTimeout(stalled);
        try {
          const { value, done: over } = first ?? (await pieces.next());
          first = undefined;
          if (over) {
            end("ok");
            controller.close();
            return;
          }
          controller.enqueue(value);
          stalled = setTimeout(() => {
            controller.error(new Error("Nobody reads the export any more"));
            void leave("left");
          }, STALLED_MS);
        } catch (err) {
          logError("workspace export failed", err);
          await leave("failed");
          controller.error(err);
        }
      },
      cancel: () => leave("left"),
    },
    { highWaterMark: 0 },
  );
}

/** `{{workspace}}-{{yyyy-mm-dd}}.dispand`: a name any system keeps, whatever the workspace's own. */
export function fileName(workspace: string, at: Date): string {
  const slug = workspace
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${slug || "workspace"}-${at.toISOString().slice(0, 10)}.dispand`;
}

/** Deletes what a stopped process left of an export under way: pieces nobody can read, as their key went with it. */
export const clearExports = (dir: string): Promise<void> => rm(dir, { recursive: true, force: true });
/** Where an install's exports wait in the folder of its files (`dir`), a piece at a time and encrypted: on the disk that has room for them. */
export const exportsDirIn = (dir: string): string => join(dir, ".exports");
