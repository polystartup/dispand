import { everyone, restrictedAt } from "../access/kinds.ts";
import { accessible } from "../access/check.ts";
import { and, count, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  audit,
  pages,
  pluginReadings,
  plugins,
  proposals,
  questions,
  skillPackages,
  triggers,
  user,
  workflows,
  workflowVersions,
  workspaceSettings,
  workspaces,
} from "../db/schema.ts";
import type { NotesDraft, ReadingStatus } from "../db/schema.ts";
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
    // Someone's Private workflow is theirs alone: its steps go into no notes, which members may read.
    .where(and(eq(workflows.id, id), isNull(workflows.archivedAt), everyone("workflow")));
  return w ?? null;
}

/** The text of an edit's field as it is now: an agent's or a trigger's instructions, a workflow agent step's prompt; null once gone, or someone's private one. */
async function textNow(tx: Tx, { use, field }: NotesDraft["edits"][number]): Promise<string | null> {
  if (use.kind === "agent") {
    // An agent that follows a template: its additional instructions, the text its fix was drafted against (`draftFix`).
    const [row] = await tx
      .select({ pluginId: agents.pluginId, systemPrompt: agents.systemPrompt, extra: agents.extraInstructions })
      .from(agents)
      .where(and(eq(agents.id, use.id), everyone("agent")));
    return row ? (row.pluginId !== null ? row.extra : row.systemPrompt) : null;
  }
  if (use.kind === "trigger")
    return (
      (
        await tx
          .select({ text: triggers.instructions })
          .from(triggers)
          .where(and(eq(triggers.id, use.id), everyone("trigger")))
      )[0]?.text ?? null
    );
  const step = (await workflowOf(tx, use.id))?.def.steps.find((s) => s.id === field.slice("step:".length) && s.type === "agent");
  return (step as Extract<WorkflowDef["steps"][number], { type: "agent" }> | undefined)?.prompt ?? null;
}

/**
 * The fixes Stem drafted are asked of their people once their version is installed, never before. Run in the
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

/** The agents and triggers the readings found that are someone's private ones now: named to nobody else. */
async function privateNow(db: Db, readings: (typeof pluginReadings.$inferSelect)[]): Promise<Set<string>> {
  const used = readings.flatMap((r) => r.facts.uses.map((u) => u.use.id));
  if (!used.length) return new Set();
  const rows = await Promise.all(
    [agents, triggers, skillPackages].map((t) =>
      db
        .select({ id: t.id })
        .from(t)
        .where(and(inArray(t.id, used), restrictedAt(t.access))),
    ),
  );
  return new Set(rows.flat().map((r) => r.id));
}

/**
 * What Stem found for each plugin's newer version on offer (`availableSha`), for a manager's row and update sheet: its
 * reading, the uses of what changed, and whose fixes wait. A page is named only to whoever may open it (`accessible`).
 * Names, kinds and counts.
 */
export async function notesFound(db: Db, pluginIds: string[], readerId: string) {
  const found = new Map<
    string,
    {
      sha: string;
      version: string | null;
      status: (typeof pluginReadings.$inferSelect)["status"];
      reason: string | null;
      uses: { kind: string; name: string; owner: string | null }[];
      people: string[];
    }
  >();
  if (!pluginIds.length) return found;
  const rows = await db
    .select({ reading: pluginReadings })
    .from(pluginReadings)
    .innerJoin(plugins, eq(plugins.id, pluginReadings.pluginId))
    .where(and(inArray(pluginReadings.pluginId, pluginIds), eq(pluginReadings.sha, plugins.availableSha)));
  const drafts = await db
    .select({ notes: proposals.notes })
    .from(proposals)
    .where(and(eq(proposals.status, "draft"), sql`${proposals.notes} ->> 'pluginId' in ${pluginIds}`));
  const ids = new Set([...rows.flatMap((r) => r.reading.facts.uses.map((u) => u.use.ownerId)), ...drafts.map((d) => d.notes!.to)]);
  const closed = await privateNow(
    db,
    rows.map((r) => r.reading),
  );
  const pageIds = [...new Set(rows.flatMap((r) => r.reading.facts.uses.filter((u) => u.use.kind === "page").map((u) => u.use.id)))];
  // Named by its title now: one it had while closed to the reader stays unsaid.
  const openPages = new Map(
    pageIds.length
      ? (
          await db
            .select({ id: pages.id, title: pages.title })
            .from(pages)
            .where(and(inArray(pages.id, pageIds), accessible("page", { db, ownerId: readerId }, "view")))
        ).map((p) => [p.id, p.title])
      : [],
  );
  const names = new Map(
    (ids.size
      ? await db
          .select({ id: user.id, name: user.name })
          .from(user)
          .where(
            inArray(
              user.id,
              [...ids].filter((id): id is string => !!id),
            ),
          )
      : []
    ).map((u) => [u.id, u.name]),
  );
  for (const { reading } of rows) {
    const seen = new Set<string>();
    found.set(reading.pluginId, {
      sha: reading.sha,
      version: reading.version,
      status: reading.status,
      reason: reading.reason,
      uses: reading.facts.uses
        .filter((u) => u.use.kind !== "page" || openPages.has(u.use.id))
        .filter((u) => !closed.has(u.use.id))
        .filter((u) => !seen.has(`${u.use.kind}:${u.use.id}`) && seen.add(`${u.use.kind}:${u.use.id}`))
        .map((u) => ({
          kind: u.use.kind,
          name: u.use.kind === "page" ? openPages.get(u.use.id)! : u.use.name,
          owner: u.use.ownerId ? (names.get(u.use.ownerId) ?? null) : null,
        })),
      people: drafts
        .filter((d) => d.notes!.readingId === reading.id)
        .map((d) => (d.notes!.to ? (names.get(d.notes!.to) ?? "") : ""))
        .filter(Boolean),
    });
  }
  return found;
}

/** One line of a plugin's history, for a manager: an update, or what a reading of a version found and what its people decided. */
export type HistoryLine =
  | { kind: "updated"; at: Date; version: string | null; by: string | null; auto: boolean }
  | {
      kind: "read";
      at: Date;
      version: string | null;
      status: Exclude<ReadingStatus, "reading">;
      reason: string | null;
      noNotes: boolean;
      people: string[];
      decided: { name: string; decision: "approved" | "declined" }[];
      dropped: { name: string; item: string }[];
    };

/** The lines a plugin's history shows, newest first: no more, as older ones are in Audit. */
const HISTORY = 20;

/**
 * Each plugin's history (Settings › Plugins), managers' alone as Audit is: its updates, by whom or by itself, from Audit; and
 * per version Stem read, what it found, for whom it drafted fixes, who approved or declined theirs, and which approved change
 * was dropped as its item changed since. Names and kinds only, newest first.
 */
export async function notesHistory(db: Db, pluginIds: string[]) {
  const history = new Map<string, HistoryLine[]>(pluginIds.map((id) => [id, []]));
  if (!pluginIds.length) return history;
  const updates = await db
    .select({ pluginId: audit.resourceId, at: audit.at, action: audit.action, actor: audit.actor, details: audit.details })
    .from(audit)
    .where(and(inArray(audit.action, ["plugin.updated", "plugin.autoUpdated"]), inArray(audit.resourceId, pluginIds)))
    .orderBy(desc(audit.at));
  const readings = await db
    .select()
    .from(pluginReadings)
    .where(and(inArray(pluginReadings.pluginId, pluginIds), ne(pluginReadings.status, "reading")))
    .orderBy(desc(pluginReadings.createdAt));
  const fixes = readings.length
    ? await db
        .select({ notes: proposals.notes, status: proposals.status, items: proposals.items, to: questions.addresseeId })
        .from(proposals)
        .leftJoin(questions, eq(questions.id, proposals.questionId))
        .where(sql`${proposals.notes} ->> 'readingId' in ${readings.map((r) => r.id)}`)
    : [];
  const ids = [
    ...new Set([
      ...updates.flatMap((u) => (u.actor.type === "user" ? [u.actor.userId] : [])),
      ...fixes.flatMap((f) => [f.to ?? f.notes!.to].filter((id): id is string => !!id)),
    ]),
  ];
  const names = new Map(
    (ids.length ? await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, ids)) : []).map((u) => [u.id, u.name]),
  );
  for (const u of updates) {
    const auto = u.action === "plugin.autoUpdated";
    history.get(u.pluginId!)?.push({
      kind: "updated",
      at: u.at,
      version: u.details.version ?? null,
      by: auto || u.actor.type !== "user" ? null : (names.get(u.actor.userId) ?? null),
      auto,
    });
  }
  const closed = await privateNow(db, readings);
  for (const r of readings) {
    const mine = fixes.filter((f) => f.notes!.readingId === r.id);
    const nameOf = (f: (typeof mine)[number]) => names.get(f.to ?? f.notes!.to ?? "") ?? "";
    const itemName = (id: string) => r.facts.uses.find((u) => u.use.id === id)?.use.name ?? "";
    history.get(r.pluginId)?.push({
      kind: "read",
      at: r.createdAt,
      version: r.version,
      status: r.status as Exclude<ReadingStatus, "reading">,
      reason: r.reason,
      noNotes: r.facts.noNotes === true,
      people: [...new Set(mine.map(nameOf).filter(Boolean))],
      decided: mine.flatMap((f) => (f.status === "approved" || f.status === "declined" ? [{ name: nameOf(f), decision: f.status }] : [])),
      dropped: mine.flatMap((f) =>
        f.status !== "approved"
          ? []
          : f.items
              .map((i) => ({ ...i, id: String((i.input as { id?: unknown }).id) }))
              .filter((i) => i.failed && !closed.has(i.id))
              .map((i) => ({ name: nameOf(f), item: itemName(i.id) })),
      ),
    });
  }
  for (const [id, lines] of history) history.set(id, lines.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, HISTORY));
  return history;
}
