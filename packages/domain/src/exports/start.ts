import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORPCError } from "@orpc/server";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { sealArchive } from "../archive/envelope.ts";
import type { EntryWriter } from "../archive/entries.ts";
import { type Kind, PURPOSES } from "../archive/format.ts";
import { planArchive } from "../archive/write.ts";
import { recordAudit } from "../audit/record.ts";
import { type Db, hasOneConnection, type Tx } from "../db/client.ts";
import { cloudSessions, messages, questions, runs, stepRuns, workflowVersions, workspaces } from "../db/schema.ts";
import { inScope } from "../db/scope.ts";
import { errorKind, logError } from "../log.ts";
import { message, say } from "../messages/index.ts";
import { type InitialContext, orgOwnerProcedure, saidError } from "../rpc/context.ts";
import { tellExported } from "../spending/items.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { ownedWorkspace } from "../workspace/authorize.ts";
import { refuseHeld } from "../workspace/gate.ts";
import { holding, lockHold, markHeld, pastHold } from "../workspace/hold.ts";
import { requireConfirmed } from "./confirm.ts";
import type { Names } from "./names.ts";
import { isNode } from "./scope.ts";
import { type Exported, released, withWorkspace } from "./workspace.ts";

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
 * its name. Nothing is written, held or told. A stream of one answer: a large workspace takes minutes, while the stream's own
 * comments keep a proxy from ending it.
 */
export const exportPlan = orgOwnerProcedure.input(z.object({ workspaceId: z.string().min(1) })).handler(async ({ context, input, signal }) => {
  await ownedWorkspace(context.db, context.access.organizationId, input.workspaceId);
  const done = alone();
  // At once, whether the stream is read or not: what ends it frees the next.
  const planned = inScope(scopeOf(context, input.workspaceId), () =>
    withWorkspace(sourceOf(context, input.workspaceId), (model) => planArchive(model, signal)),
  ).finally(done);
  planned.catch(() => {});
  return (async function* () {
    const { repairs, more } = await planned.catch((err: unknown) => {
      throw saidError(err);
    });
    const changes = repairs.map(({ kind, at, change, name }) =>
      SHARED.has(kind) && name !== null ? say(`archive.repair.${change}`, { item: name, at }) : say(`export.unnamed.${change}`, { at }),
    );
    yield { changes, more };
  })();
});

/**
 * Jobs of the workspace with a step running now, which a hold would cut. A step that waits isn't at work, whatever for (an
 * answer, a consent, a budget, a place), but while another tool of its session still runs than those it asks about.
 */
export async function jobsAtWork(tx: Tx, workspaceId: string): Promise<number> {
  /** What its session was never sent: numbered, it may be there already. */
  const unsent = (of: typeof questions | typeof messages) => and(isNull(of.deliveredAt), isNull(of.input), isNull(of.carriedIn));
  const answer = sql`exists (select 1 from ${questions} where ${eq(questions.sessionId, stepRuns.sessionId)} and ${eq(questions.status, "answered")} and ${unsent(questions)})`;
  const message = sql`exists (select 1 from ${messages} where ${eq(messages.stepRunId, stepRuns.id)} and ${eq(messages.role, "user")} and ${unsent(messages)})`;
  // A cloud session says so itself: what it is given sets it running.
  const cloud = sql`exists (select 1 from ${cloudSessions} where ${eq(cloudSessions.id, stepRuns.sessionId)} and ${eq(cloudSessions.status, "running")})`;
  const waits = sql`(${answer} or (${stepRuns.turnStatus} = 'idle' and ${message})) and not ${cloud}`;
  // Each question is a call of its own, which runs no further until it is answered.
  const asked = sql`(select count(*) from ${questions} where ${eq(questions.sessionId, stepRuns.sessionId)} and ${eq(questions.status, "pending")})`;
  // A loop runs for as long as its steps do, which are counted themselves.
  const loop = isNode(
    sql`coalesce(${runs.def}, (select ${workflowVersions.def} from ${workflowVersions}
    where ${eq(workflowVersions.workflowId, runs.workflowId)} and ${eq(workflowVersions.version, runs.version)}))`,
    "loop",
    sql`${stepRuns.nodeId}`,
  );
  const [row] = await tx
    .select({ jobs: sql<number>`count(distinct ${runs.id})`.mapWith(Number) })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(
      and(
        eq(runs.workspaceId, workspaceId),
        or(
          // A session in its turn, or a step Dispand runs itself.
          and(
            eq(stepRuns.status, "running"),
            sql`((${stepRuns.working} and not (${waits})) or (${stepRuns.harnessId} is null and ${stepRuns.sessionId} is null and not ${loop}))`,
          ),
          and(eq(stepRuns.status, "waiting"), sql`${stepRuns.toolsRunning} > ${asked}`),
        ),
      ),
    );
  return row?.jobs ?? 0;
}

/**
 * Holds the workspace for the export that starts, and tells its members of it: since when it is held. While a Job is at work it
 * is refused, and nothing is held. One held already is released and held again in the same transaction, its lock taken, so
 * nothing goes on in between: a held workspace takes no notice, and each export tells of itself. What the first hold cut stays cut.
 */
async function holdToMove(
  db: Db,
  { workspaceId, organizationId, ownerId, name, now }: { name: string; now: Date } & Record<"workspaceId" | "organizationId" | "ownerId", string>,
) {
  return holding(() =>
    db.transaction(async (tx) => {
      await lockHold(tx, workspaceId);
      if (!(await markHeld(tx, { workspaceId, ownerId, hold: false, now }))) {
        const jobs = await jobsAtWork(tx, workspaceId);
        if (jobs > 0) throw new ORPCError("CONFLICT", message("export.jobsRunning", { workspace: name, count: jobs }));
      }
      await tellExported(tx, { workspaceId, organizationId }, { by: ownerId, at: now, purpose: "move" });
      await markHeld(tx, { workspaceId, ownerId, hold: true, now });
      return now;
    }),
  );
}

const COUNTED = ["people", "tables", "rows", "files", "agents", "triggers", "workflows", "tools", "jobs", "messages"] as const satisfies Kind[];

export const ExportInput = z.object({
  workspaceId: z.string().min(1),
  purpose: z.enum(PURPOSES),
  passphrase: z.string().min(MIN_PASSPHRASE).max(1000),
});

/**
 * Starts an export: `body` is the encrypted file, made as it is read. Called by the download route alone, never over the
 * API (`apps/web/src/server/exports.ts`), and refused as any procedure of the organization's owner is. To move, the workspace is held first, none of its Jobs being at work, and
 * stays so: nothing is read before that hold committed, so the file is the workspace's last state. The whole workspace is checked as `body` begins, which says meanwhile that it
 * goes on; what can't be exported (`exportPlan` says it by its name), or fails later, ends `body` with an error, and the reader refuses a file cut short.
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
      const move = purpose === "move";
      // A backup tells its members too, which a held workspace doesn't take.
      if (!move) await refuseHeld(context.db, eq(workspaces.id, workspaceId));
      const heldAt = move ? await holdToMove(context.db, { workspaceId, organizationId, ownerId: context.ownerId, name, now }) : undefined;
      if (move) context.engine.questionChanged(workspaceId);
      const from = { ...sourceOf(context, workspaceId), heldAt };
      // Recorded once it can all go in, before a byte of it leaves, and told by then: whoever takes the file, or only a part of it, did so in the open.
      const tell = async (names: Names) => {
        const counts = Object.fromEntries(COUNTED.map((kind) => [kind, names.count(kind)]));
        await context.db.transaction(async (tx) => {
          if (heldAt) {
            await pastHold(tx, "mark", workspaceId);
            // By the same hold: released while it was checked, its Jobs went on, and the file would miss what they do.
            const [still] = await tx
              .update(workspaces)
              .set({ exportedAt: now })
              .where(and(eq(workspaces.id, workspaceId), eq(workspaces.heldAt, heldAt)))
              .returning({ id: workspaces.id });
            if (!still) throw released();
          } else await tellExported(tx, { workspaceId, organizationId }, { by: context.ownerId, at: now, purpose });
          await recordAudit(tx, { ...by, action: "workspace.exported", details: { purpose, ...counts } });
        });
        if (!heldAt) context.engine.questionChanged(workspaceId);
      };
      const dir = context.exportsDir ?? tmpdir();
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const body = sealed(from, { purpose, passphrase, dir, writtenBy: `dispand ${context.commit ?? "0"}`, tell }, done);
      return { name: fileName(name, now), body };
    });
  } catch (err) {
    done();
    throw err;
  }
});

type Sealed = { purpose: (typeof PURPOSES)[number]; passphrase: string; dir: string; writtenBy: string; tell: (names: Names) => Promise<void> };

/** The encrypted file as the browser reads it. The export starts at once. `done` is called once, however it ends. */
function sealed(from: Exported, { purpose, passphrase, dir, writtenBy, tell }: Sealed, done: () => void): ReadableStream<Uint8Array> {
  const stop = new AbortController();
  const write = async (out: EntryWriter) => {
    // With one connection, nothing is told while the workspace is read: it is checked, told, then read again.
    const apart = hasOneConnection(from.db);
    if (apart) await withWorkspace(from, async (model, names) => (await planArchive({ ...model, purpose }, stop.signal), names)).then(tell);
    await withWorkspace(from, async (model, names) => {
      const plan = await planArchive({ ...model, purpose }, stop.signal);
      if (!apart) await tell(names);
      await plan.write(out, writtenBy);
    });
  };
  const attributes = { "dispand.export.purpose": purpose, "dispand.workspace.id": from.workspaceId };
  const pieces = sealArchive({ passphrase }, dir, (out) => inSpan(traces, "workspace.export", attributes, errorKind, () => write(out)), stop.signal);
  let ended = false;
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
  let given: ReadableStreamDefaultController<Uint8Array> | undefined;
  const nobodyReads = () => {
    given?.error(new Error("Nobody reads the export any more"));
    void leave("left");
  };
  let stalled = setTimeout(nobodyReads, STALLED_MS);
  // In the scope and the span of who asked, which a browser's read isn't in.
  let next: Promise<IteratorResult<Uint8Array>> | undefined = pieces.next();
  next.catch(() => {});
  return new ReadableStream<Uint8Array>(
    {
      start: (controller) => void (given = controller),
      async pull(controller) {
        clearTimeout(stalled);
        try {
          const { value, done: over } = await (next ?? pieces.next());
          next = undefined;
          if (over) {
            end("ok");
            controller.close();
            return;
          }
          controller.enqueue(value);
          stalled = setTimeout(nobodyReads, STALLED_MS);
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
    .replace(/^-+|-+$/g, "");
  // By characters, never within one: 59 of four bytes each, the day and the extension fit the 255 bytes a system keeps.
  return `${[...slug].slice(0, 59).join("") || "workspace"}-${at.toISOString().slice(0, 10)}.dispand`;
}

/** Deletes what a stopped process left of an export under way: pieces nobody can read, as their key went with it. */
export const clearExports = (dir: string): Promise<void> => rm(dir, { recursive: true, force: true });
/** Where an install's exports wait in the folder of its files (`dir`), a piece at a time and encrypted: on the disk that has room for them. */
export const exportsDirIn = (dir: string): string => join(dir, ".exports");
