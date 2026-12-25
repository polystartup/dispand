import { and, count, eq, isNotNull } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { pluginReadings, proposals } from "../db/schema.ts";
import { counts } from "./common.ts";

// Stem's readings of plugins' newer versions (`plugins/release-notes-job.ts`): how one ends. Apart from the rest of the
// reading so the engine, which closes a Job's reading as the Job ends, imports nothing of the plugins' procedures.

/**
 * A Job reading release notes ended, however: its reading says what it found, once. `drafted` when it drafted a fix,
 * `nothingToChange` when it ended without one, `failed` with why (a kind, never an error's words). A count per outcome,
 * and a `plugin.notesRead` row of counts.
 */
export async function closeNotesJob(tx: Tx, runId: string, readingId: string, status: "succeeded" | "failed", stop?: string): Promise<void> {
  const [drafts] = await tx
    .select({ n: count() })
    .from(proposals)
    .where(and(eq(proposals.runId, runId), isNotNull(proposals.notes)));
  const n = drafts?.n ?? 0;
  const outcome = status === "failed" ? "failed" : n ? "drafted" : "nothingToChange";
  const [row] = await tx
    .update(pluginReadings)
    .set({ status: outcome, ...(outcome === "failed" ? { reason: stop ?? "failed" } : {}) })
    .where(and(eq(pluginReadings.id, readingId), eq(pluginReadings.status, "reading")))
    .returning();
  if (!row) return;
  await recordNotesRead(tx, row, { type: "job", runId }, n);
}

/** The reading's Audit row and count: what it found, in counts and kinds only. */
export async function recordNotesRead(
  tx: Tx,
  row: typeof pluginReadings.$inferSelect,
  actor: { type: "job"; runId: string } | { type: "scheduler" },
  drafted = 0,
): Promise<void> {
  // As a kind: lower case, `nothing_used` for `nothingUsed`.
  const outcome = row.status.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  counts.counter("dispand.plugins.notes_read").add(1, { "dispand.result": outcome });
  await recordAudit(tx, {
    workspaceId: row.workspaceId,
    ownerId: null,
    actor,
    ...(actor.type === "job" ? { jobId: actor.runId } : {}),
    action: "plugin.notesRead",
    resource: { type: "plugin", id: row.pluginId },
    result: row.status === "failed" ? "failed" : "ok",
    details: { outcome, uses: row.facts.uses.length, items: drafted, ...(row.reason ? { reason: row.reason } : {}) },
  });
}
