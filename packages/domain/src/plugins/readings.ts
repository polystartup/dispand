import { and, count, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, pluginReadings, plugins, proposals, questions, triggers, workflows, workflowVersions, workspaceSettings, workspaces } from "../db/schema.ts";
import type { NotesDraft } from "../db/schema.ts";
import { addresseeOf } from "../engine/addressee.ts";
import { recordInteraction } from "../engine/interactions.ts";
import { type QuestionRow, runBound } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { attachProposal } from "../platform/proposals.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { authorize } from "../workspace/authorize.ts";
import { counts } from "./common.ts";

// Stem's readings of plugins' newer versions (`plugins/release-notes-job.ts`): how one ends. Apart from the rest of the
// reading so the engine, which closes a Job's reading as the Job ends, imports nothing of the plugins' procedures.

/**
 * A Job reading release notes ended, however: its reading says what it found, once. `drafted` when it drafted a fix,
 * `nothingToChange` when it ended without one, `failed` with why (a kind, never an error's words). A count per outcome,
 * and a `plugin.notesRead` row of counts.
 */
export async function closeNotesJob(tx: Tx, runId: string, readingId: string, status: "succeeded" | "failed", stop?: string): Promise<QuestionRow[]> {
  const [drafts] = await tx
    .select({ n: count() })
    .from(proposals)
    .where(and(eq(proposals.runId, runId), isNotNull(proposals.notes)));
  const n = drafts?.n ?? 0;
  const outcome = status === "failed" ? "failed" : n ? "drafted" : "nothingToChange";
  // The plugin's lock first, as an update and an uninstall take it before its readings: one installing this version now
  // is seen, or sees these drafts.
  const [installed] = await tx
    .select({ sha: plugins.sha })
    .from(plugins)
    .innerJoin(pluginReadings, eq(pluginReadings.pluginId, plugins.id))
    .where(eq(pluginReadings.id, readingId))
    .for("update", { of: plugins });
  const [row] = await tx
    .update(pluginReadings)
    .set({ status: outcome, ...(outcome === "failed" ? { reason: stop ?? "failed" } : {}) })
    .where(and(eq(pluginReadings.id, readingId), eq(pluginReadings.status, "reading")))
    .returning();
  if (!row) return [];
  // Installed already (an update by hand while Stem read): its drafts are asked now.
  const asked = n && installed?.sha === row.sha ? await askNotesFixes(tx, row.pluginId, row.id) : [];
  await recordNotesRead(tx, row, { type: "job", runId }, n, asked.length);
  return asked;
}

/** The reading's Audit row and count: what it found, in counts and kinds only. */
export async function recordNotesRead(
  tx: Tx,
  row: typeof pluginReadings.$inferSelect,
  actor: { type: "job"; runId: string } | { type: "scheduler" },
  drafted = 0,
  asked = 0,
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
    details: { outcome, uses: row.facts.uses.length, items: drafted, ...(asked ? { asked } : {}), ...(row.reason ? { reason: row.reason } : {}) },
  });
}

export async function workflowOf(db: Db | Tx, id: string) {
  const [w] = await db
    .select({ name: workflows.name, def: workflowVersions.def })
    .from(workflows)
    .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
    .where(and(eq(workflows.id, id), isNull(workflows.archivedAt)));
  return w ?? null;
}

/** The text of an edit's field as it is now: an agent's or a trigger's instructions, a workflow agent step's prompt; null once gone. */
async function textNow(tx: Tx, { use, field }: NotesDraft["edits"][number]): Promise<string | null> {
  if (use.kind === "agent") return (await tx.select({ text: agents.systemPrompt }).from(agents).where(eq(agents.id, use.id)))[0]?.text ?? null;
  if (use.kind === "trigger") return (await tx.select({ text: triggers.instructions }).from(triggers).where(eq(triggers.id, use.id)))[0]?.text ?? null;
  const step = (await workflowOf(tx, use.id))?.def.steps.find((s) => s.id === field.slice("step:".length) && s.type === "agent");
  return (step as Extract<WorkflowDef["steps"][number], { type: "agent" }> | undefined)?.prompt ?? null;
}

/**
 * Decision B: the fixes Stem drafted are asked of their people once their version is installed, never before. Run in the
 * transaction that installs a version (`update`), and as a reading ends when its version is installed already (`readingId`:
 * that reading's drafts alone). Each draft of the installed commit becomes an Approval in its person's Inbox: the owner
 * of the uses it edits while they may still open the workspace, else whom the reading Job's Approvals go to (`addresseeOf`: the manager who set Stem to read,
 * then the organization's owner). A draft of another commit (a version skipped or left behind), or whose text was edited
 * since Stem read it, is dropped: nobody saw it. A count per outcome; the questions made, for the caller to announce.
 */
export async function askNotesFixes(tx: Tx, pluginId: string, readingId?: string): Promise<QuestionRow[]> {
  const [plugin] = await tx
    .select({ sha: plugins.sha, workspaceId: plugins.workspaceId, organizationId: workspaces.organizationId })
    .from(plugins)
    .innerJoin(workspaces, eq(workspaces.id, plugins.workspaceId))
    .where(eq(plugins.id, pluginId));
  if (!plugin) return [];
  const drafts = await tx
    .select({ id: proposals.id, runId: proposals.runId, notes: proposals.notes })
    .from(proposals)
    .where(
      and(
        eq(proposals.status, "draft"),
        sql`${proposals.notes} ->> 'pluginId' = ${pluginId}`,
        readingId ? sql`${proposals.notes} ->> 'readingId' = ${readingId}` : undefined,
      ),
    )
    .for("update");
  const asked: QuestionRow[] = [];
  for (const draft of drafts) {
    const notes = draft.notes!;
    let current = notes.sha === plugin.sha;
    for (const edit of notes.edits) if (current && (await textNow(tx, edit)) !== edit.before) current = false;
    if (!current) {
      await tx.delete(proposals).where(eq(proposals.id, draft.id));
      counts.counter("dispand.plugins.notes_fixes").add(1, { "dispand.result": "dropped" });
      continue;
    }
    const owner = notes.to && (await authorize(tx, notes.to, plugin.organizationId, plugin.workspaceId)) ? notes.to : null;
    const to = owner ?? (await addresseeOf(tx, draft.runId));
    const questionId = newId("q");
    const [row] = await tx
      .insert(questions)
      .values({
        id: questionId,
        ownerId: to,
        addresseeId: to,
        runId: draft.runId,
        placement: "notifications",
        kind: "approval",
        payload: { kind: "permission", toolName: "request_approval", input: { proposal: draft.id }, canAlwaysAllow: false },
        status: "pending",
        proposalId: draft.id,
      })
      .returning();
    await attachProposal(tx, draft.runId, questionId, { proposal: draft.id });
    await recordInteraction(tx, runBound(row!), "created");
    counts.counter("dispand.plugins.notes_fixes").add(1, { "dispand.result": "asked" });
    asked.push(runBound(row!));
  }
  return asked;
}

/**
 * Why an update by itself to `sha` waits on Stem's reading, if it does: `reading` while Stem is set to read and hasn't
 * finished that version (or hasn't started it), `impact` while fixes it drafted for it wait to be asked, which happens
 * when a manager installs the version.
 */
export async function notesWait(db: Db, workspaceId: string, pluginId: string, sha: string): Promise<"reading" | "impact" | null> {
  const [box] = await db.select({ by: workspaceSettings.releaseNotesBy }).from(workspaceSettings).where(eq(workspaceSettings.workspaceId, workspaceId));
  const [reading] = await db
    .select({ status: pluginReadings.status })
    .from(pluginReadings)
    .where(and(eq(pluginReadings.pluginId, pluginId), eq(pluginReadings.sha, sha)));
  if (box?.by && (!reading || reading.status === "reading")) return "reading";
  const [draft] = await db
    .select({ id: proposals.id })
    .from(proposals)
    .where(and(eq(proposals.status, "draft"), sql`${proposals.notes} ->> 'pluginId' = ${pluginId}`, sql`${proposals.notes} ->> 'sha' = ${sha}`))
    .limit(1);
  return draft ? "impact" : null;
}
