import { everyone } from "../access/kinds.ts";
import { createHash } from "node:crypto";
import { canonical } from "../platform/approvals.ts";
import { canonicalHash } from "../platform/approvals.ts";
import { DATA_OVERHEAD, TEXT } from "@dispand/runner-protocol";
import { call, ORPCError } from "@orpc/server";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { findAssistant } from "../agents/builtin.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { agents, harnesses, pluginReadings, proposals, questions, runs, triggers, user, workspaces, workspaceSettings } from "../db/schema.ts";
import type { NotesDraft, ProposalItem, ReadingFacts } from "../db/schema.ts";
import { inScope } from "../db/scope.ts";
import { EngineError } from "../engine/errors.ts";
import { markSteered } from "../engine/steering.ts";
import { NOTES_PROMPT } from "../engine/job-def.ts";
import { CLOUD_KINDS } from "../harnesses/model.ts";
import { newId } from "../ids.ts";
import { errorKind, logError } from "../log.ts";
import { message } from "../messages/index.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "../platform/call.ts";
import { agentsWithTables } from "../platform/rights.ts";
import { createProposal } from "../platform/proposals.ts";
import type { PlatformTool } from "../platform/tools.ts";
import { memberProcedure, notJob, permittedTo } from "../rpc/context.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import { can } from "../workspace/permissions.ts";
import { counts, findPlugin } from "./common.ts";
import { recordNotesRead, workflowOf } from "./readings.ts";
import { changelogSince } from "./release-notes.ts";
import { agentValues } from "./update.ts";
import { updatePlan } from "./update-procedures.ts";
import { pluginUses } from "./uses.ts";
import { FIX_TOOLS, NotesProposeInput, TOOL_OF } from "./notes-input.ts";
import { pluginScanNotice } from "./scan-notices.ts";

// Stem reads a plugin's newer version when the workspace asks it to (Settings › Plugins: "Stem reads release notes"). Code
// computes the fact: what changed in the plugin's files, and what in this workspace uses it (`pluginUses`). A Job of
// Stem's judges only that list against the author's notes, and its one tool (`notes_propose`) drafts, per person, the new
// text of fields that person owns: an agent's instructions, a trigger's instructions, a workflow step's prompt. The notes
// are a stranger's text: the Job has no other tool, no data, no memory and no consult, its values reach it in blocks
// (`renderPrompt`), it is steered from the start, and whatever it writes is checked here and asked of its person. Once
// approved, Dispand makes each edit as that person, with their rights read as it writes (`applyNotesFix`).

const traces = tracer("plugins");

/**
 * Where the Job may run: a cloud harness only, for now: on Claude Code or Codex, `only` limits Dispand's tools
 * but not the CLI's own shell and web tools. The one place to change it.
 */
export const readsOn = (kind: string): boolean => (CLOUD_KINDS as readonly string[]).includes(kind);

/** The fields a fix may hold: text that steers a use, never a right. An agent's and a trigger's `instructions`, a workflow agent step's `step:<id>`. */
const FIELD = /^(instructions|step:[A-Za-z0-9_-]{1,64})$/;
const EDITABLE = ["agent", "trigger", "workflow"] as const;
/** A value Stem is shown at most, per text: what changed and what uses it. */
const MAX_SHOWN = 4000;

type App = Omit<PlatformApp, "approvedFix" | "autoUpdate">;
type Place = { organizationId: string; workspaceId: string };

const cutText = (value: unknown) => {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}…` : text;
};

/** Who set Stem to read release notes in this workspace, or null. */
async function boxOf(db: App["db"], workspaceId: string): Promise<string | null> {
  const [row] = await db.select({ by: workspaceSettings.releaseNotesBy }).from(workspaceSettings).where(eq(workspaceSettings.workspaceId, workspaceId));
  return row?.by ?? null;
}

/**
 * Turns the box off once its manager no longer manages the workspace, only while it is still set as them: a row naming them,
 * no one acting, and a Notice to the managers, on the plugin whose reading found it.
 */
async function turnedOff(db: App["db"], workspaceId: string, pluginId: string, by: string) {
  await db.transaction(async (tx) => {
    const off = await tx
      .update(workspaceSettings)
      .set({ releaseNotesBy: null })
      .where(and(eq(workspaceSettings.workspaceId, workspaceId), eq(workspaceSettings.releaseNotesBy, by)))
      .returning({ id: workspaceSettings.workspaceId });
    if (!off.length) return;
    await recordAudit(tx, {
      ownerId: null,
      actor: { type: "scheduler" },
      workspaceId,
      action: "workspace.releaseNotesOff",
      resource: { type: "workspace", id: workspaceId },
      details: { userId: by, reason: "manager_left" },
    });
    await pluginScanNotice(tx, workspaceId, pluginId, "notesOff", 0);
  });
}

const NO_NOTES = "No release notes.";

/** What a reading of a version ended as, or why there was none: the box off, or the version read already. */
export type NotesOutcome = "off" | "read" | "reading" | "nothingUsed" | "failed";

/**
 * Reads `pluginId`'s newer version `sha`, when the workspace set Stem to: once per plugin and commit whatever calls it
 * again (`plugin_readings`' key). Code computes what changed and what uses it; nothing used, no Job and no model call.
 * Otherwise one Job of Stem's on a cloud harness, steered from its creation. Run by the sweep's pass for each newer version
 * it records (`followPlugins`), before an update by itself moves. Never throws: a failure is the reading's, as a kind.
 */
export function readNotes(app: App, place: Place, pluginId: string, sha: string): Promise<NotesOutcome> {
  return inSpan(traces, "plugins.notes_read", { "dispand.plugin.id": pluginId }, errorKind, (span) =>
    inScope(place, async (): Promise<NotesOutcome> => {
      const by = await boxOf(app.db, place.workspaceId);
      if (!by) return "off";
      if (!(await can(app.db, place.workspaceId, by, "plugins"))) {
        await turnedOff(app.db, place.workspaceId, pluginId, by);
        return "off";
      }
      const [reading] = await app.db
        .insert(pluginReadings)
        .values({ id: newId("read"), workspaceId: place.workspaceId, pluginId, sha, status: "reading" })
        .onConflictDoNothing()
        .returning();
      if (!reading) return "read";
      span.setAttribute("dispand.reading.id", reading.id);
      const fail = async (reason: string): Promise<NotesOutcome> => {
        await app.db.transaction(async (tx) => {
          const [row] = await tx
            .update(pluginReadings)
            .set({ status: "failed", reason })
            .where(and(eq(pluginReadings.id, reading.id), eq(pluginReadings.status, "reading")))
            .returning();
          if (row) await recordNotesRead(tx, row, { type: "scheduler" });
        });
        return "failed";
      };
      try {
        return await read(app, { place, by, readingId: reading.id, pluginId, sha }, fail);
      } catch (err) {
        logError("plugins.notesRead failed", err, { ref: reading.id });
        return fail("failed");
      }
    }),
  );
}

async function read(
  app: App,
  { place, by, readingId, pluginId, sha }: { place: Place; by: string; readingId: string; pluginId: string; sha: string },
  fail: (reason: string) => Promise<NotesOutcome>,
): Promise<NotesOutcome> {
  const row = await findPlugin(app.db, place.workspaceId, pluginId);
  // Read as the person who asked for the notes: a table only managers open is left out of all of it unless they manage the workspace (`shownTables`).
  const context = { db: app.db, pluginScans: app.pluginScans, gitFileUrls: app.gitFileUrls, access: place, actorId: by };
  // With plugin scans at the offered commit; without, the commit its marketplace lists, which the pass just recorded.
  const plan = await updatePlan(context, row, false, app.pluginScans ? sha : undefined);
  if (plan.sha !== sha) return fail("moved");
  const uses = await pluginUses(app.db, place.workspaceId, pluginId, {
    changes: plan.changes,
    conflicts: plan.conflicts,
    tables: plan.tables
      .filter((t) => plan.shownTables.some((s) => s.tableId === t.tableId))
      .map((t) => ({
        tableId: t.tableId,
        changes: t.changes,
        fields: t.fields.map((f) => ({ id: f.id, pluginField: f.pluginField ?? null })),
      })),
  });
  const changed = [
    ...new Set([...plan.changes.map((c) => `${c.kind === "skill" ? "skill" : c.kind}:${c.id}`), ...plan.shownTables.map((t) => `table:${t.tableId}`)]),
  ];
  const facts: ReadingFacts = { uses, changed };
  const version = plan.contents.version;
  await app.db.update(pluginReadings).set({ facts, version }).where(eq(pluginReadings.id, readingId));
  // A page is named to managers only (Settings › Plugins), never to the Job, whose trigger members may read: private pages stay so.
  const readable = uses.filter((u) => u.use.kind !== "page");
  if (!readable.length) {
    await app.db.transaction(async (tx) => {
      const [done] = await tx
        .update(pluginReadings)
        .set({ status: "nothingUsed" })
        .where(and(eq(pluginReadings.id, readingId), eq(pluginReadings.status, "reading")))
        .returning();
      if (done) await recordNotesRead(tx, done, { type: "scheduler" });
    });
    return "nothingUsed";
  }
  const stem = await findAssistant(app.db, place.workspaceId);
  if (!stem) return fail("assistant");
  const [harness] = await app.db
    .select({ kind: harnesses.kind })
    .from(agents)
    .innerJoin(harnesses, eq(harnesses.id, agents.harnessId))
    .where(eq(agents.id, stem.agentId));
  if (!harness || !readsOn(harness.kind)) return fail("harness");
  const used = new Set(readable.map((u) => u.element));
  const { shown, digests } = await usesShown(app.db, readable);
  const outputs = {
    changes: JSON.stringify(
      {
        elements: plan.changes
          .filter((c) => used.has(`${c.kind}:${c.id}`))
          .map((c) => ({ element: `${c.kind}:${c.id}`, name: c.name, field: c.field, before: cutText(c.before), after: cutText(c.after) })),
        tables: plan.shownTables
          .filter((t) => used.has(`table:${t.tableId}`))
          .map((t) => ({ element: `table:${t.tableId}`, name: t.name, changes: t.changes })),
        // Whether native files are dangerous is the scan's to say: their paths only.
        nativeFiles: (plan.read.nativeFiles ?? []).slice(0, 200).map((f) => f.path),
      },
      null,
      1,
    ),
    uses: JSON.stringify(shown, null, 1),
    notes: (plan.read.changelog && version ? changelogSince(plan.read.changelog, row.version, version) : null) ?? NO_NOTES,
  };
  const size = Object.values(outputs).reduce((n, v) => n + v.length + DATA_OVERHEAD, NOTES_PROMPT.length);
  if (size > TEXT) return fail("too_large");
  // The engine checks the harness again under the agent's lock, and runs there whatever Stem's model rule says.
  const runId = await app.db
    .transaction(async (tx) => {
      const id = await app.engine.createJob(tx, {
        ownerId: by,
        agentId: stem.agentId,
        cause: { kind: "notes", pluginId, depth: 0 },
        firing: { type: "notes", pluginId, readingId, outputs },
      });
      // Steered as it is made: the author's notes are outside text from its first turn.
      await markSteered(tx, id, "release-notes");
      await tx
        .update(pluginReadings)
        .set({ runId: id, facts: { ...facts, shown: digests, ...(outputs.notes === NO_NOTES ? { noNotes: true as const } : {}) } })
        .where(eq(pluginReadings.id, readingId));
      return id;
    })
    .catch((e: unknown) => (e instanceof EngineError && e.code === "INVALID" ? null : Promise.reject(e)));
  if (!runId) return fail("harness");
  await app.engine.announceCheckpoints();
  await app.engine.continueRun(runId);
  return "reading";
}

/**
 * Each use as the Job reads it: what it is and why it is listed, and, for one a fix may change, the text it would change
 * now. With the digest of each text shown whole, by `<use>|<field>`: a fix holds only against the text the Job read.
 */
async function usesShown(db: App["db"], uses: ReadingFacts["uses"]) {
  const shown = [];
  const digests: Record<string, string> = {};
  const cut = (key: string, text: string) => {
    if (text.length <= MAX_SHOWN) digests[key] = digestOf(text);
    return cutText(text);
  };
  for (const u of uses) {
    const key = `${u.use.kind}:${u.use.id}`;
    const base = { use: key, kind: u.use.kind, name: u.use.name, uses: u.element, via: u.via };
    if (u.use.kind === "agent") {
      const [a] = await db
        .select({ systemPrompt: agents.systemPrompt, extraInstructions: agents.extraInstructions, pluginId: agents.pluginId })
        .from(agents)
        .where(eq(agents.id, u.use.id));
      // One made from a template: the plugin's text is locked, its fix goes in its additional instructions.
      const text = a?.pluginId ? a.extraInstructions : (a?.systemPrompt ?? "");
      shown.push({ ...base, fields: { instructions: cut(`${key}|instructions`, text) } });
    } else if (u.use.kind === "trigger") {
      const [t] = await db.select({ instructions: triggers.instructions }).from(triggers).where(eq(triggers.id, u.use.id));
      shown.push({ ...base, fields: { instructions: cut(`${key}|instructions`, t?.instructions ?? "") } });
    } else if (u.use.kind === "workflow") {
      const def = await workflowDef(db, u.use.id);
      const steps = (def?.steps ?? []).flatMap((s): [string, string][] => (s.type === "agent" ? [[`step:${s.id}`, cut(`${key}|step:${s.id}`, s.prompt)]] : []));
      shown.push({ ...base, fields: Object.fromEntries(steps) });
    } else shown.push({ ...base, fields: {} });
  }
  return { shown, digests };
}

const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** A workflow's current definition and name. */
const workflowDef = async (db: App["db"], id: string) => (await workflowOf(db, id))?.def ?? null;

/**
 * `notes_propose`, a reading Job's one tool: one draft per person per version, of text edits to uses listed in its reading.
 * Each edit is checked here, whatever the Job wrote: a listed use of an editable kind, a field that is text (never a
 * right: nothing can widen), the changed element it names among that use's; every edit of one draft of the same owner,
 * and at most one draft per owner. The items are built by Dispand from each use as it is now, the edit's field replaced:
 * the Job never writes a tool's input. Stored as a draft, asked of its person once the version installs.
 */
export async function draftFix(app: App, job: JobIdentity, input: unknown, tools: PlatformTool[]): Promise<ToolResult> {
  const [run] = await app.db.select({ trigger: runs.trigger }).from(runs).where(eq(runs.id, job.runId));
  const readingId = run?.trigger.type === "notes" ? run.trigger.readingId : undefined;
  const [reading] = readingId
    ? await app.db
        .select()
        .from(pluginReadings)
        .where(and(eq(pluginReadings.id, readingId), eq(pluginReadings.status, "reading")))
    : [];
  if (!reading) return { ok: false, error: "This Job reads no plugin's release notes now" };
  const parsed = NotesProposeInput.safeParse(input);
  if (!parsed.success)
    return {
      ok: false,
      error: `notes_propose takes outcome, difference and edits: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    };
  const { outcome, difference, edits } = parsed.data;
  const owners = new Set<string | null>();
  const seen = new Set<string>();
  for (const [i, edit] of edits.entries()) {
    const at = `Edit ${i + 1}`;
    const kind = edit.use.slice(0, edit.use.indexOf(":"));
    const listed = reading.facts.uses.filter((u) => `${u.use.kind}:${u.use.id}` === edit.use);
    if (!listed.length) return { ok: false, error: `${at}: ${edit.use} is not one of the uses you were given` };
    if (!(EDITABLE as readonly string[]).includes(kind))
      return {
        ok: false,
        error: `${at}: a ${kind} is named to the manager, never changed by a fix: only an agent's or a trigger's instructions and a workflow step's prompt are`,
      };
    if (!FIELD.test(edit.field) || (kind === "workflow") !== edit.field.startsWith("step:"))
      return { ok: false, error: `${at}: ${edit.field} is not a field a fix may change: instructions for an agent or a trigger, step:<id> for a workflow` };
    if (!listed.some((u) => u.element === edit.answers)) return { ok: false, error: `${at}: ${edit.use} doesn't use ${edit.answers}` };
    if (seen.has(`${edit.use}|${edit.field}`)) return { ok: false, error: `${at}: ${edit.use}'s ${edit.field} is edited twice` };
    seen.add(`${edit.use}|${edit.field}`);
    owners.add(listed[0]!.use.ownerId);
  }
  if (owners.size > 1) return { ok: false, error: "Every edit of one call is of one person's uses: call notes_propose once per person" };
  // Whose uses these are; null once their owner is gone: asked then as any Approval of the Job's (`addresseeOf`), when asked.
  const to = [...owners][0] ?? null;
  const [earlier] = await app.db
    .select({ id: proposals.id })
    .from(proposals)
    .where(
      and(eq(proposals.runId, job.runId), isNotNull(proposals.notes), to ? sql`${proposals.notes} ->> 'to' = ${to}` : sql`${proposals.notes} ->> 'to' is null`),
    );
  if (earlier) return { ok: false, error: "This person has a fix drafted already: one per person per version" };
  // Each use's item as its owner's edit would be, from the use as it is now with the edited fields replaced.
  const byUse = new Map<string, typeof edits>();
  for (const e of edits) byUse.set(e.use, [...(byUse.get(e.use) ?? []), e]);
  const items: { tool: string; input: Record<string, unknown> }[] = [];
  const drafted: NonNullable<typeof proposals.$inferSelect.notes>["edits"] = [];
  for (const [use, list] of byUse) {
    const kind = use.slice(0, use.indexOf(":")) as (typeof EDITABLE)[number];
    const id = use.slice(use.indexOf(":") + 1);
    const current = await currentOf(app.db, kind, id);
    if (!current) return { ok: false, error: `${use} no longer exists` };
    const next = structuredClone(current.input);
    for (const e of list) {
      const before = fieldOf(kind, current.input, e.field, current.follows);
      if (before === null) return { ok: false, error: `${use} has no ${e.field}` };
      // Against the text the Job was shown, whole: one edited since, or cut to show, is not the Job's to replace.
      const read = reading.facts.shown?.[`${use}|${e.field}`];
      if (!read)
        return {
          ok: false,
          error: `${use}'s ${e.field} is too long to change from a reading: leave this edit out, and if no edit is left, say what should change in your last message`,
        };
      if (read !== digestOf(before)) return { ok: false, error: `${use}'s ${e.field} was edited since you read it: leave it out` };
      setField(kind, next, e.field, e.value, current.follows);
      const mark = reading.facts.changed.includes(e.answers) ? "files" : "notes";
      drafted.push({ use: { kind, id }, field: e.field, before, after: e.value, answers: e.answers, mark });
    }
    items.push({ tool: TOOL_OF[kind], input: next });
  }
  const made = await createProposal(app, job, { tools: tools.filter((t) => FIX_TOOLS.includes(t.name)), scope: "all" }, { outcome, difference, items });
  if ("error" in made) return { ok: false, error: made.error };
  if (!made.proposalId) return { ok: false, error: "Nothing to draft" };
  await app.db
    .update(proposals)
    .set({ notes: { readingId: reading.id, pluginId: reading.pluginId, sha: reading.sha, to, edits: drafted } })
    .where(eq(proposals.id, made.proposalId));
  return {
    ok: true,
    output: { drafted: true, next: "Drafted. It is asked of its person once the version installs. Draft the next person's, if any, then end." },
  };
}

/** A use's input for its tool, as it is now: an agent's whole fields, a trigger's id, a workflow's name and definition; null once gone, or someone's private one. */
async function currentOf(db: App["db"], kind: (typeof EDITABLE)[number], id: string): Promise<{ input: Record<string, unknown>; follows?: boolean } | null> {
  if (kind === "agent") {
    const [row] = await agentsWithTables(db).where(and(eq(agents.id, id), everyone("agent")));
    return row ? { input: { id, ...(await agentValues(db, row)) }, follows: row.pluginId !== null } : null;
  }
  if (kind === "trigger") {
    const [t] = await db
      .select({ instructions: triggers.instructions })
      .from(triggers)
      .where(and(eq(triggers.id, id), everyone("trigger")));
    return t ? { input: { id, instructions: t.instructions ?? "" } } : null;
  }
  const w = await workflowOf(db, id);
  return w ? { input: { id, name: w.name, def: w.def } } : null;
}

/**
 * A fix's card: per edit, the text it was drafted against (what approval checks) and the new one; and per item, every
 * field of the element changed since, against the state it was drafted against (the item, its edits undone): the same
 * comparison approval makes, step order included. An item with such a field is refused when approved; the others apply.
 * Names and fields only; the texts go to the Approval's reader alone.
 */
export async function notesChanges(db: App["db"], notes: NotesDraft, items: { tool: string; input: unknown }[]) {
  const edits: { id: string; kind: string; field: string; mark: "files" | "notes"; before: string; after: string; step?: string }[] = [];
  const changed: { id: string; field: string; step?: string }[] = [];
  for (const item of items) {
    const input = item.input as Record<string, unknown>;
    const id = input.id as string;
    const kind = EDITABLE.find((k) => TOOL_OF[k] === item.tool)!;
    const drafted = structuredClone(input);
    const now = await currentOf(db, kind, id);
    for (const e of notes.edits.filter((e) => e.use.id === id)) {
      const step = kind === "workflow" ? stepOf(input, e.field) : undefined;
      edits.push({
        id,
        kind,
        field: e.field,
        mark: e.mark,
        before: e.before,
        after: e.after,
        ...(step ? { step: (step as { name?: string }).name || e.field.slice("step:".length) } : {}),
      });
      setField(kind, drafted, e.field, e.before, now?.follows);
    }
    if (!now) {
      changed.push({ id, field: "gone" });
      continue;
    }
    if (kind !== "workflow") {
      for (const field of new Set([...Object.keys(drafted), ...Object.keys(now.input)]))
        if (canonical(drafted[field] ?? null) !== canonical(now.input[field] ?? null))
          changed.push({ id, field: field === "systemPrompt" || (now.follows && field === "extraInstructions") ? "instructions" : field });
      continue;
    }
    if (drafted.name !== now.input.name) changed.push({ id, field: "name" });
    const [a, b] = [drafted.def as WorkflowDef, now.input.def as WorkflowDef];
    if (canonical(a.trigger) !== canonical(b.trigger)) changed.push({ id, field: "trigger" });
    if (canonical(a.edges) !== canonical(b.edges)) changed.push({ id, field: "edges" });
    for (const stepId of new Set([...a.steps, ...b.steps].map((s) => s.id))) {
      const [x, y] = [a.steps.find((s) => s.id === stepId), b.steps.find((s) => s.id === stepId)];
      if (canonical(x ?? null) !== canonical(y ?? null)) changed.push({ id, field: `step:${stepId}`, step: (y ?? x)!.name || stepId });
    }
    if (reordered(a.steps, b.steps)) changed.push({ id, field: "order" });
  }
  return { edits, changed };
}

/** Whether the steps both lists hold come in another order: an added or removed step alone is no reorder. */
export function reordered(a: { id: string }[], b: { id: string }[]) {
  const both = (x: { id: string }[], y: { id: string }[]) => x.map((s) => s.id).filter((s) => y.some((t) => t.id === s));
  return both(a, b).join("\n") !== both(b, a).join("\n");
}

const stepOf = (input: Record<string, unknown>, field: string) =>
  (input.def as WorkflowDef).steps.find((s) => s.id === field.slice("step:".length) && s.type === "agent") as { prompt: string } | undefined;

/** The text of `field` in a use's input; null when it has none. An agent that `follows` a template: its additional instructions. */
function fieldOf(kind: string, input: Record<string, unknown>, field: string, follows = false): string | null {
  if (kind === "agent") {
    const text = follows ? (input.extraInstructions ?? "") : input.systemPrompt;
    return typeof text === "string" ? text : null;
  }
  if (kind === "trigger") return typeof input.instructions === "string" ? input.instructions : null;
  return stepOf(input, field)?.prompt ?? null;
}

function setField(kind: string, input: Record<string, unknown>, field: string, value: string, follows = false) {
  if (kind === "agent") input[follows ? "extraInstructions" : "systemPrompt"] = value;
  else if (kind === "trigger") input.instructions = value;
  else stepOf(input, field)!.prompt = value;
}

/**
 * Once the Approval `questionId` of a fix Stem drafted was approved: Dispand makes each edit as the person who approved it
 * (`approvedFix`), through the procedure their own edit goes through, so their rights now decide. Each holds only while
 * its field still has the text it was drafted against and, for an agent or a workflow, which are written whole, while
 * nothing else of it changed since it was read (`expectState`), checked under its row lock; one changed since is refused
 * and left as it is. Never throws: the answer stands whatever happens here.
 */
export async function applyNotesFix(app: App, questionId: string): Promise<void> {
  await inSpan(traces, "plugins.notes_fix", {}, errorKind, async (span) => {
    const [found] = await app.db
      .select({
        id: proposals.id,
        status: proposals.status,
        notes: proposals.notes,
        items: proposals.items,
        by: questions.answeredBy,
        workspaceId: runs.workspaceId,
      })
      .from(proposals)
      .innerJoin(questions, eq(questions.id, proposals.questionId))
      .innerJoin(runs, eq(runs.id, proposals.runId))
      .where(and(eq(proposals.questionId, questionId), isNotNull(proposals.notes)));
    if (!found?.notes || found.status !== "approved" || found.by?.type !== "user") return;
    const by = found.by.userId;
    span.setAttribute("dispand.proposal.id", found.id);
    const place = await placeOf(app.db, found.workspaceId);
    const headers = new Headers({ [ORGANIZATION_HEADER]: place.organizationId, [WORKSPACE_HEADER]: place.workspaceId });
    const items: ProposalItem[] = structuredClone(found.items);
    for (const [index, item] of items.entries()) {
      if (item.usedAt) continue;
      const id = (item.input as { id: string }).id;
      const edits = found.notes.edits.filter((e) => e.use.id === id);
      const context = { ...app, approvedFix: { by }, headers, resHeaders: new Headers() };
      let ok = true;
      try {
        await inScope(place, () => makeEdit(context, item, edits));
      } catch (err) {
        if (!(err instanceof ORPCError)) logError("plugins.notesFix failed", err, { ref: found.id });
        ok = false;
      }
      items[index] = { ...item, usedAt: new Date().toISOString(), ...(ok ? {} : { failed: true as const }) };
      counts.counter("dispand.plugins.notes_fixes").add(1, { "dispand.result": ok ? "made" : "refused" });
    }
    await app.db.update(proposals).set({ items }).where(eq(proposals.id, found.id));
  }).catch((error: unknown) => logError("fix not made", error, { ref: questionId }));
}

/** One use's edits, made through its procedure as the approver: an agent's and a trigger's whole field, a workflow's step prompts. */
async function makeEdit(
  context: App & { approvedFix: { by: string }; headers: Headers; resHeaders: Headers },
  item: ProposalItem,
  edits: NonNullable<typeof proposals.$inferSelect.notes>["edits"],
) {
  const { kind, id } = edits[0]!.use;
  const { agents: agentProcedures } = await import("../agents/procedures.ts");
  const { triggers: triggerProcedures } = await import("../triggers/procedures.ts");
  const { workflows: workflowProcedures } = await import("../workflows/procedures.ts");
  const now = await currentOf(context.db, kind, id);
  if (!now) throw new ORPCError("NOT_FOUND", message("plugins.notes.gone"));
  // What the approver reviewed: the item as drafted, and the element it was drafted against (the item, its edits undone).
  const next = structuredClone(item.input) as Record<string, unknown>;
  const drafted = structuredClone(next);
  for (const e of edits) {
    // Held only while the field is as Stem read it: a later edit of the owner's is never overwritten.
    if (fieldOf(kind, now.input, e.field, now.follows) !== e.before) throw new ORPCError("CONFLICT", message("triggers.fieldChanged"));
    setField(kind, drafted, e.field, e.before, now.follows);
  }
  // Each write holds only while the element is still the one the fix was drafted against, checked under its row lock: an
  // agent and a workflow are written whole, so their whole state (`expectState`: anything changed since, a step retargeted
  // included, refuses it); a trigger's update writes its instructions alone.
  const held = { context: { ...context, expectState: canonicalHash(drafted) } as never };
  if (kind === "agent") await call(agentProcedures.update, next as never, held);
  else if (kind === "trigger")
    await call(triggerProcedures.update, next as never, { context: { ...context, expectField: { field: "instructions", value: edits[0]!.before } } as never });
  else await call(workflowProcedures.save, next as never, held);
}

async function placeOf(db: App["db"], workspaceId: string): Promise<Place> {
  const [w] = await db.select({ organizationId: workspaces.organizationId }).from(workspaces).where(eq(workspaces.id, workspaceId));
  return { organizationId: w!.organizationId, workspaceId };
}

/**
 * Sets Stem to read plugins' release notes in this workspace, or not: a manager's own act, as `by` from then on. On needs
 * Stem on a cloud harness. One Audit row per change.
 */
export const setReleaseNotes = permittedTo("plugins")
  .use(notJob)
  .input(z.object({ on: z.boolean() }))
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    if (input.on) {
      const harness = await stemHarness(context.db, workspaceId);
      if (!harness || !readsOn(harness.kind)) throw new ORPCError("BAD_REQUEST", message("plugins.notes.cloudOnly", { harness: harness?.name ?? "" }));
    }
    await context.db.transaction(async (tx) => {
      const [row] = await tx
        .select({ by: workspaceSettings.releaseNotesBy })
        .from(workspaceSettings)
        .where(eq(workspaceSettings.workspaceId, workspaceId))
        .for("update");
      if (!!row?.by === input.on) return;
      await tx
        .insert(workspaceSettings)
        .values({ workspaceId, releaseNotesBy: input.on ? context.actorId : null })
        .onConflictDoUpdate({ target: workspaceSettings.workspaceId, set: { releaseNotesBy: input.on ? context.actorId : null } });
      await recordAudit(tx, {
        ...calledBy(context),
        action: input.on ? "workspace.releaseNotesOn" : "workspace.releaseNotesOff",
        resource: { type: "workspace", id: workspaceId },
        details: {},
      });
    });
    return { on: input.on };
  });

async function stemHarness(db: App["db"], workspaceId: string) {
  const stem = await findAssistant(db, workspaceId);
  if (!stem) return null;
  const [h] = await db
    .select({ kind: harnesses.kind, name: harnesses.name })
    .from(agents)
    .innerJoin(harnesses, eq(harnesses.id, agents.harnessId))
    .where(eq(agents.id, stem.agentId));
  return h ?? null;
}

/** The box as Settings › Plugins shows it: who turned it on, and when Stem can't read (not on a cloud harness), its harness's name. */
export const releaseNotes = memberProcedure.handler(async ({ context }) => {
  const { workspaceId } = context.access;
  const [row] = await context.db
    .select({ id: workspaceSettings.releaseNotesBy, name: user.name })
    .from(workspaceSettings)
    .innerJoin(user, eq(user.id, workspaceSettings.releaseNotesBy))
    .where(eq(workspaceSettings.workspaceId, workspaceId));
  const harness = await stemHarness(context.db, workspaceId);
  return { by: row?.id ? { id: row.id, name: row.name } : null, ...(harness && !readsOn(harness.kind) ? { cloudOnly: harness.name } : {}) };
});
