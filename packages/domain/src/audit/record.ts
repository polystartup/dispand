import { eq, inArray, sql } from "drizzle-orm";
import { monotonicFactory } from "ulid";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import { audit, runs } from "../db/schema.ts";
import { logError } from "../log.ts";
import type { InitialContext } from "../rpc/context.ts";
import { currentTraceId, isOpenedSecret, meter } from "../telemetry/index.ts";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_RESULTS,
  type AuditAction,
  type AuditActor,
  AuditDetails,
  type AuditResource,
  type AuditResult,
} from "./model.ts";

// The one writer of Audit rows. A row that records a database change is written in
// that change's transaction (`recordAudit`), so a change rolled back leaves no row; one that
// records a call outside the database is written after it (`recordAuditAfter`), and a failure to
// write it is logged, never turned into a refusal of the call.

const counts = meter("audit");

/**
 * Rows are listed by `(at, id)`, and rows often share their `at` (one transaction's, or one
 * millisecond's), so ids rise in the order rows are made, within one millisecond too: a plain
 * ULID's random part would order those rows by chance.
 */
const nextUlid = monotonicFactory();

/** Each string of the details is cut here. */
export const MAX_DETAIL = 200;
/** The details, serialized, are cut to this many characters (keys dropped from the end). */
export const MAX_DETAILS = 2000;

/**
 * One row to write. `agentId`: the acting Job's agent (looked up when not given) or the acting
 * agent's (taken from the actor). `workspaceId`: where the work happened (a trigger's, the one a person
 * acted in); a row about a Job may leave it out, and gets its run's.
 */
export type AuditEntry = {
  /** The person the row is recorded for; none for an agent's unattended work. */
  ownerId: string | null;
  actor: AuditActor;
  agentId?: string | null;
  action: AuditAction;
  resource: { type: AuditResource; id?: string | null };
  result?: AuditResult;
  details?: AuditDetails;
} & ({ workspaceId: string; jobId?: string | null } | { workspaceId?: undefined; jobId: string });

/** Who a row of a procedure's change is for and by: the person who called it, or the Job that applied what they approved. */
export const calledBy = (context: Pick<InitialContext, "job"> & { actorId: string; access: { workspaceId: string } }) => ({
  workspaceId: context.access.workspaceId,
  ownerId: context.actorId,
  actor: context.job ? { type: "job" as const, runId: context.job.runId } : { type: "user" as const, userId: context.actorId },
  jobId: context.job?.runId ?? null,
});

const Id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const Entry = z.object({
  workspaceId: Id.optional(),
  ownerId: Id.nullable(),
  actor: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("user"), userId: Id }),
    z.strictObject({ type: z.literal("job"), runId: Id }),
    z.strictObject({ type: z.literal("agent"), agentId: Id }),
    z.strictObject({ type: z.literal("scheduler") }),
  ]),
  agentId: Id.nullish(),
  jobId: Id.nullish(),
  action: z.enum(AUDIT_ACTIONS),
  resource: z.strictObject({ type: z.enum(AUDIT_RESOURCES), id: Id.nullish() }),
  result: z.enum(AUDIT_RESULTS).default("ok"),
  details: AuditDetails.default({}),
});

/** The details as stored: strings cut, any value equal to an opened secret dropped, the whole within `MAX_DETAILS`. */
function cutDetails(details: AuditDetails): AuditDetails {
  const out: Record<string, string | number | string[] | true> = {};
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined) continue;
    if (typeof value === "string") {
      if (isOpenedSecret(value)) continue;
      out[key] = value.slice(0, MAX_DETAIL);
    } else out[key] = value;
  }
  const keys = Object.keys(out);
  while (keys.length > 0 && JSON.stringify(out).length > MAX_DETAILS) delete out[keys.pop()!];
  return out;
}

/** Rows inserted per statement: its parameters are bounded. */
const INSERT_CHUNK = 1000;

/** The entry as its row. Throws on one outside the schema: its transaction fails with it. */
async function auditRow(db: Db | Tx, entry: AuditEntry): Promise<typeof audit.$inferInsert> {
  const parsed = Entry.parse(entry);
  const agentId =
    parsed.actor.type === "agent"
      ? parsed.actor.agentId
      : parsed.agentId !== undefined
        ? parsed.agentId
        : parsed.actor.type === "job"
          ? ((await db.select({ agentId: runs.agentId }).from(runs).where(eq(runs.id, parsed.actor.runId)))[0]?.agentId ?? null)
          : null;
  const workspaceId = parsed.workspaceId ?? (await db.select({ workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, parsed.jobId!)))[0]?.workspaceId;
  if (!workspaceId) throw new Error("audit row with no workspace");
  const resourceId = parsed.resource.id && !isOpenedSecret(parsed.resource.id) ? parsed.resource.id : null;
  return {
    id: `aud_${nextUlid()}`,
    workspaceId,
    ownerId: parsed.ownerId,
    actor: parsed.actor,
    actorAgentId: agentId,
    jobId: parsed.jobId ?? null,
    action: parsed.action,
    resourceType: parsed.resource.type,
    resourceId,
    result: parsed.result,
    details: cutDetails(parsed.details),
    traceId: currentTraceId() ?? null,
  };
}

/** Writes a row in `tx`, with the change it records, and gives its id. Throws on an invalid entry, so the change fails with it. */
export async function recordAudit(tx: Tx | Db, entry: AuditEntry): Promise<string> {
  const row = await auditRow(tx, entry);
  await tx.insert(audit).values(row);
  written(entry);
  return row.id;
}

const written = ({ action }: AuditEntry) => counts.counter("dispand.audit.rows").add(1, { "dispand.audit.action": action, "dispand.result": "ok" });

/** `recordAudit` for many changes made in one go, in bulk. A Job's entries give their `agentId`, or each looks it up. */
export async function recordAudits(tx: Tx | Db, entries: AuditEntry[]): Promise<void> {
  const rows: (typeof audit.$inferInsert)[] = [];
  for (const entry of entries) rows.push(await auditRow(tx, entry));
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) await tx.insert(audit).values(rows.slice(i, i + INSERT_CHUNK));
  entries.forEach(written);
}

/** Marks an invitation's rows as sent by e-mail, known only after the transaction that wrote them. Never throws: a failure is logged. */
export async function recordEmailed(db: Db, ids: string[]): Promise<void> {
  const emailed: AuditDetails = { emailed: true };
  await db
    .update(audit)
    .set({ details: sql`${audit.details} || ${JSON.stringify(emailed)}::jsonb` })
    .where(inArray(audit.id, ids))
    .catch((err: unknown) => logError("audit write failed", err));
}

/** Writes a row for what already happened outside the database. Never throws: a failure is logged and counted. */
export async function recordAuditAfter(db: Db, entry: AuditEntry): Promise<void> {
  try {
    await recordAudit(db, entry);
  } catch (err) {
    logError("audit write failed", err);
    counts.counter("dispand.audit.rows").add(1, { "dispand.audit.action": String(entry.action), "dispand.result": "failed" });
  }
}
