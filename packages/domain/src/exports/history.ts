import type { ChartConfig, GridConfig, NumberConfig, TableConfig } from "../pages/config.ts";
import { and, eq, isNotNull, not, type SQL, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { Subject as AskedSubject } from "../agents/remember.ts";
import { toolPermissionTarget } from "../agents/tool-ask.ts";
import { ACCESS_ITEMS, type HistoryKind, type Kind } from "../archive/format.ts";
import type { HistoryModel, HistoryRecord } from "../archive/history.ts";
import type { Cell } from "../data/fields.ts";
import * as db from "../db/schema.ts";
import { agentUpdated } from "../engine/agent-print.ts";
import { TOOL_RESTARTED } from "../engine/errors.ts";
import { type Harness, isCloud, type StartParams } from "../engine/harness.ts";
import { caseOf, pollSource } from "../engine/kept-input.ts";
import { ofToolKey } from "../tools/cloud.ts";
import { isBuilt } from "../pages/built.ts";
import { toolMark } from "../tools/store.ts";
import { type DoneWhen, INTERACTION, JOB, withoutDecider } from "../triggers/model.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { MEMORY, RAN_ON } from "../workspace/private-reads.ts";
import { again, pagesOf, type Raw, recordsOf, utc } from "./cursor.ts";
import type { Names } from "./names.ts";
import { cutAt, type Source, within } from "./scope.ts";
import { definitionOf, numberedIn, type SetupRows } from "./setup.ts";

// A workspace's history, and each person's own things, as the archive's writer takes them (`archive/history.ts`): each kind a
// stream, read again from the export's transaction. It reads whatever anyone's private conversations hold: the organization's
// owner alone starts an export (`procedures.ts`), and what it reads goes nowhere but into the encrypted archive.

/** Numbers the things of the history, in the order its records are written. */
export async function numberHistory(at: Source, names: Names): Promise<void> {
  const { tx, workspaceId: w } = at;
  const in_ = within(at);
  const number = (kind: HistoryKind | "items" | "changes" | "takes" | "rows", table: PgTable & { id: unknown }, where: SQL, ...order: SQL[]) =>
    names.number(tx, kind, numberedIn(table, where, order));
  const { artifacts, audit, chatQueue, cloudSessions, eventFires, events, memories, memoryRevisions, messages, pages, pluginConflicts, polls } = db;
  const { proposals, questions, roots, runs, setupSteps, spending, spendingCalls, spendingLimits, stepRuns, widgets, workflows } = db;
  const by = (...columns: unknown[]) => columns.map((column) => sql`${column}`);
  await number("rows", db.rows, in_.table(db.rows.tableId), ...by(db.rows.createdAt, db.rows.id));
  await number("items", db.pollItems, in_.trigger(db.pollItems.triggerId), ...by(db.pollItems.firstSeen, db.pollItems.id));
  // After them, the deliveries that came while it was held, which will be its triggers' items too (`setup.ts`).
  await number("items", db.heldDeliveries, in_.trigger(db.heldDeliveries.triggerId), ...by(db.heldDeliveries.receivedAt, db.heldDeliveries.id));
  await number("changes", events, in_.changes, ...by(events.createdAt, events.id));
  await number("takes", db.takeRows, in_.takes, ...by(db.takeRows.id));
  await number("deletedWorkflows", workflows, and(eq(workflows.workspaceId, w), isNotNull(workflows.archivedAt))!, ...by(workflows.createdAt, workflows.id));
  await number("roots", roots, eq(roots.workspaceId, w), ...by(roots.createdAt, roots.id));
  await number("jobs", runs, eq(runs.workspaceId, w), ...by(runs.createdAt, runs.id));
  await number("cases", db.cases, eq(db.cases.workspaceId, w), ...by(db.cases.createdAt, db.cases.id));
  await number("steps", stepRuns, in_.run(stepRuns.runId), ...by(stepRuns.id));
  await number("messages", messages, in_.run(messages.runId), ...by(messages.position));
  await number("artifacts", artifacts, in_.run(artifacts.runId), ...by(artifacts.createdAt, artifacts.id));
  await number("queued", chatQueue, in_.run(chatQueue.runId), ...by(chatQueue.position));
  await number("sessions", cloudSessions, in_.step(cloudSessions.stepRunId), ...by(cloudSessions.createdAt, cloudSessions.id));
  await number("spending", spending, eq(spending.workspaceId, w), ...by(spending.id));
  await number("calls", spendingCalls, eq(spendingCalls.workspaceId, w), ...by(spendingCalls.at, spendingCalls.id));
  await number("toolEffects", db.toolEffects, in_.run(db.toolEffects.runId), ...by(db.toolEffects.startedAt, db.toolEffects.id));
  await number("helpers", db.jobHelpers, in_.run(db.jobHelpers.runId), ...by(db.jobHelpers.startedAt, db.jobHelpers.id));
  await number("endedBudgets", spendingLimits, and(eq(spendingLimits.workspaceId, w), isNotNull(spendingLimits.endsAt))!, ...by(spendingLimits.id));
  await number("questions", questions, in_.question, ...by(questions.createdAt, questions.id));
  await number("proposals", proposals, in_.run(proposals.runId), ...by(proposals.createdAt, proposals.id));
  await number("setupSteps", setupSteps, in_.run(setupSteps.runId), ...by(setupSteps.position));
  await number("conflicts", pluginConflicts, in_.plugin(pluginConflicts.pluginId), ...by(pluginConflicts.createdAt, pluginConflicts.id));
  await number("releaseNotes", db.pluginReadings, in_.plugin(db.pluginReadings.pluginId), ...by(db.pluginReadings.createdAt, db.pluginReadings.id));
  await number("events", events, in_.events, ...by(events.createdAt, events.id));
  await number("eventFires", eventFires, in_.eventFires, ...by(eventFires.createdAt, eventFires.id));
  await number("polls", polls, in_.trigger(polls.triggerId), ...by(polls.at, polls.id));
  await number("notes", db.notes, in_.run(db.notes.runId), ...by(db.notes.createdAt, db.notes.id));
  await number("audit", audit, eq(audit.workspaceId, w), ...by(audit.at, audit.id));
  await number("privateMemories", memories, and(eq(memories.workspaceId, w), eq(memories.scope, "person"))!, ...by(memories.id));
  await number("revisions", memoryRevisions, in_.memory(memoryRevisions.memoryId), ...by(memoryRevisions.createdAt, memoryRevisions.id));
  await number("ownPages", pages, and(eq(pages.workspaceId, w), not(isBuilt))!, ...by(pages.createdAt, pages.id));
  await number("widgets", widgets, in_.page(widgets.pageId), ...by(widgets.createdAt, widgets.id));
}

const RESOURCE: Partial<Record<(typeof db.audit.$inferSelect)["resourceType"], Kind[]>> = {
  ...{ job: ["jobs"], root: ["roots"], question: ["questions"], consult: ["questions"], tool: ["tools"], skill: ["skills"], trigger: ["triggers"] },
  ...{ poll: ["polls", "triggers"], table: ["tables"], row: ["rows"], field: ["fields"], agent: ["agents"], harness: ["harnesses"], proposal: ["proposals"] },
  ...{ plugin: ["plugins"], marketplace: ["marketplaces"], memory: ["memories", "privateMemories"], artifact: ["artifacts"], page: ["pages", "ownPages"] },
  ...{ user: ["people"], workflow: ["workflows", "deletedWorkflows"], connector: ["connections"] },
  ...{ team: ["teams"], case: ["cases"] },
};
const DETAIL: Record<string, Kind[]> = {
  ...{
    userId: ["people"],
    workspaceId: [],
    waitId: [],
    replaces: [],
    stagedPushId: [],
    replacedPushId: [],
    agentId: ["agents"],
    harnessId: ["harnesses"],
    runnerId: ["runners"],
    triggerId: ["triggers"],
    rootId: ["roots"],
  },
  ...{ questionId: ["questions"], consultedJobId: ["jobs"], proposalId: ["proposals"], toolId: ["tools"], tableId: ["tables"], rowId: ["rows"] },
  ...{
    eventId: ["events", "changes"],
    memoryId: ["memories", "privateMemories"],
    grantId: ["connections", "personalGrants"],
    enrollmentId: ["enrollments"],
    setupStepId: ["setupSteps"],
    helperId: ["helpers"],
  },
  ...{ rerunOfJobId: ["jobs"], writerJobId: ["jobs"], noteId: ["notes"], messageId: ["messages"], attachmentId: ["files"] },
  ...{ elementId: ["agents", "tools", "triggers", "tables", "skills"], to: ["people"], from: ["people"] },
  ...{ addedUserIds: ["people"], removedUserIds: ["people"] },
};
const builtIn = (id: string) => id === JOB || id === INTERACTION;

/** What the records of the history say things with: words with their marks, and each thing by its id in the archive. */
function wordsOf(names: Names) {
  const { named, nameOrNull, text } = names;
  const json = (value: unknown) => text(JSON.stringify(value));
  const jsonOr = (value: unknown) => (value === null || value === undefined ? null : json(value));
  const values = (held: Record<string, string>) => Object.entries(held).map(([name, value]) => ({ name, value: text(value) }));
  const files = (held: db.MessageFile[] | null | undefined) =>
    (held ?? []).map((f) => ({ fileId: named("files", f.id), name: f.name, image: f.image ?? false }));
  const agents = (held: { agentId: string }[] | undefined) => held?.map((a) => named("agents", a.agentId)) ?? null;
  const event = (id: string) => named(["events", "changes"], id);
  /** The message, or the answer given as words, that an input of a session is. */
  const taken = (id: string | undefined) => nameOrNull(["messages", "questions"], id);
  const job = (id: string) => named("jobs", id);
  /** A cloud session is resumed by its own id. */
  const resume = (id: string | null | undefined) =>
    !id ? null : names.has("sessions", id) ? { cliSession: null, sessionId: named("sessions", id) } : { cliSession: id, sessionId: null };
  const harness = (h: Harness): HistoryRecord<"steps">["harness"] => ({
    ...{ harnessId: named("harnesses", h.id), kind: h.kind, model: h.model ?? null, effort: h.effort ?? null },
    ...(isCloud(h) ? { runnerId: null, permissionMode: null } : { runnerId: named("runners", h.runnerId), permissionMode: h.permissionMode }),
  });
  const holder = (h: { scope: db.BudgetScope; id?: string | undefined; period: db.BudgetPeriod }) => ({
    ...{ scope: h.scope, period: h.period },
    ...{ agentId: h.scope === "agent" ? nameOrNull("agents", h.id) : null, triggerId: h.scope === "trigger" ? nameOrNull("triggers", h.id) : null },
  });
  const actor = (a: db.EventActor): HistoryRecord<"events">["actor"] =>
    a.type === "user"
      ? { type: a.type, personId: named("people", a.userId) }
      : a.type === "job"
        ? { type: a.type, jobId: job(a.runId) }
        : { type: a.type, jobId: job(a.runId), stepId: named("steps", a.stepId) };
  return { json, jsonOr, values, files, agents, event, taken, job, resume, harness, holder, actor };
}

/** What was allowed for a tool, as the tool is now. */
function marksOf({ secrets }: Source, tools: SetupRows["toolRows"], { named }: Names) {
  const toolKey = (key: string | null | undefined) => {
    if (!key) return null;
    if (!key.startsWith("tool:")) return key;
    const { toolId, mark, action } = ofToolKey(key);
    const tool = tools.find((t) => t.id === toolId);
    return { toolId: named("tools", toolId!), action, current: !!tool && toolMark(secrets, { tool, mine: null }) === mark };
  };
  const targets = (toolId: string, target: string) => {
    const tool = tools.find((t) => t.id === toolId);
    return !!tool && toolPermissionTarget(tool) === target;
  };
  const subject = (s: AskedSubject): HistoryRecord<"jobs">["remembered"]["allow"][number] =>
    s.kind === "cli"
      ? { ...s, agentId: named("agents", s.agentId) }
      : {
          ...s,
          agentId: named("agents", s.agentId),
          toolId: named("tools", s.toolId),
          current: targets(s.toolId, s.target),
          strict: s.strictTarget !== undefined,
        };
  /** Whether it was asked of the tool with the address and account it has now. */
  const marked = (s: AskedSubject, mark: string | undefined) =>
    tools.some((t) => s.kind === "tool" && t.id === s.toolId && toolMark(secrets, { tool: t, mine: null }) === mark);
  return { toolKey, targets, subject, marked };
}

/** What a session was started with. */
function startsOf({ named, text }: Names, { resume }: ReturnType<typeof wordsOf>) {
  const start = (s: StartParams): HistoryRecord<"sessions">["start"] => ({
    ...{ sessionId: named("sessions", s.sessionId), runKey: s.runKey, systemPrompt: text(s.systemPrompt), prompt: text(s.prompt) },
    initialContext: s.initialContext === undefined ? null : text(s.initialContext),
    expectedOutputs: s.expectedOutputs.map((o) => ({ name: o.name, description: o.description ?? null })),
    ...{
      interactive: s.interactive,
      restricted: !!s.restricted,
      steered: !!s.steered,
      recap: !!s.recap,
      escalate: !!s.escalate,
      preferAgents: !!s.preferAgents,
      asksNobody: !!s.asksNobody,
    },
    askTargets: (s.askTargets ?? []).map(({ kind, id, name, description }) =>
      kind === "agent" ? { kind, agentId: named("agents", id), name, description } : { kind, personId: named("people", id), name, description },
    ),
    resume: resume(s.resumeCliSessionId),
    files: (s.files ?? []).map((f) => ({ fileId: named("files", f.attachmentId), path: f.path })),
  });
  return start;
}

/** What every kind's records are made with. */
function groundOf(at: Source, { toolRows, agents: agentRows, triggers }: SetupRows, names: Names) {
  const { tx, workspaceId: w } = at;
  /** The records `to` makes of a table's rows, given each row's place among them from 1. */
  const each = <T extends PgTable, X extends object, R>(
    table: T,
    read: Parameters<typeof pagesOf<T, X>>[2],
    to: (row: Raw<T> & X, n: number) => R,
    first?: (page: (Raw<T> & X)[]) => Promise<void>,
  ): AsyncIterable<R> => again(() => recordsOf(pagesOf<T, X>(tx, table, read), to, first));
  const { named, nameOrNull, its, those, text, field } = names;
  const words = wordsOf(names);
  return {
    ...{ tx, w, in_: within(at), each, names, named, nameOrNull, its, those, text, field, agentRows, triggers },
    ...{ ...words, ...marksOf(at, toolRows, names), start: startsOf(names, words) },
  };
}
type Ground = ReturnType<typeof groundOf>;

function workflowKinds(h: Ground): Pick<HistoryModel, "deletedWorkflows" | "versions"> {
  const { w, each, names, named, its } = h;
  const { workflowVersions } = db;
  const defOf = definitionOf(names);
  return {
    deletedWorkflows: each(
      db.workflows,
      { where: and(eq(db.workflows.workspaceId, w), isNotNull(db.workflows.archivedAt)), order: [db.workflows.createdAt, db.workflows.id] },
      (w) => ({
        ...{ id: named("deletedWorkflows", w.id), ownerId: its("people", w.ownerId), access: w.access, name: w.name, version: w.currentVersion },
        ...{ createdAt: w.createdAt, deletedAt: w.archivedAt! },
      }),
    ),
    versions: each(
      workflowVersions,
      {
        // The current one of a workflow that is there is with it, in the setup.
        where: sql`exists (select 1 from ${db.workflows} where ${eq(db.workflows.id, workflowVersions.workflowId)} and ${eq(db.workflows.workspaceId, w)}
          and (${db.workflows.archivedAt} is not null or ${db.workflows.currentVersion} <> ${workflowVersions.version}))`,
        order: [workflowVersions.createdAt, workflowVersions.workflowId, workflowVersions.version],
      },
      (v, n) => ({
        ...{ id: `v${n}`, workflowId: its(["workflows", "deletedWorkflows"], v.workflowId)!, version: v.version, savedById: its("people", v.ownerId) },
        ...{ def: defOf(v.def), createdAt: v.createdAt },
      }),
    ),
  };
}

/** What made a Job, what started it, and its agent then. */
function jobWords(h: Ground) {
  const { named, nameOrNull, its, values, agents, event, job, triggers } = h;
  const cause = (c: db.JobCause): HistoryRecord<"jobs">["cause"] => {
    if (c.kind === "event")
      return { kind: c.kind, eventId: event(c.eventId), jobId: nameOrNull("jobs", c.jobId), rootJobId: nameOrNull("jobs", c.rootJobId), depth: c.depth };
    if (c.kind === "poll" || c.kind === "webhook") return { ...c, triggerId: named("triggers", c.triggerId), itemId: named("items", c.itemId) };
    if (c.kind === "consult") return { ...c, questionId: named("questions", c.questionId), jobId: job(c.jobId) };
    if (c.kind === "stem" || c.kind === "notes") return { ...c, pluginId: named("plugins", c.pluginId) };
    if (c.kind === "page") return { ...c, pageId: named(["pages", "ownPages"], c.pageId) };
    return c;
  };
  const pollSources = new Map(triggers.flatMap((t) => (t.config.kind === "poll" ? [[t.id, pollSource(t.config)] as const] : [])));
  const check = (d: DoneWhen | undefined): HistoryRecord<"jobs">["doneWhen"] =>
    d
      ? {
          wroteInId: nameOrNull("tables", d.wroteIn),
          rowMeets: d.rowMeets?.map(({ fieldId, op, value }) => ({ fieldId: its("fields", fieldId), op, value: value ?? null })) ?? null,
          passes: d.passes ? withoutDecider(d.passes) : null,
        }
      : null;
  const firing = (f: db.RunTrigger): HistoryRecord<"jobs">["trigger"] => {
    // Retention takes the outputs.
    const outputs = "outputs" in f ? values(f.outputs ?? {}) : [];
    if (f.type === "manual") return { type: f.type, timezone: f.timezone ?? null, own: f.own ?? false };
    if (f.type === "schedule") return { type: f.type, scheduledFor: f.scheduledFor };
    if (f.type === "event") return { type: f.type, eventId: event(f.eventId), outputs };
    if (f.type === "poll")
      return {
        ...{ type: f.type, triggerId: named("triggers", f.triggerId), itemId: named("items", f.itemId), toolId: named("tools", f.toolId), action: f.action },
        ...{ current: f.source === undefined ? null : pollSources.get(f.triggerId) === f.source, outputs },
      };
    if (f.type === "webhook") return { type: f.type, triggerId: named("triggers", f.triggerId), itemId: named("items", f.itemId), outputs };
    if (f.type === "consult") return { type: f.type, questionId: named("questions", f.questionId), outputs };
    if (f.type === "notes") return { type: f.type, pluginId: named("plugins", f.pluginId), readingId: named("releaseNotes", f.readingId), outputs };
    if (f.type === "stem") return { type: f.type, pluginId: named("plugins", f.pluginId), outputs };
    return { type: f.type, grantId: named("connections", f.grantId) };
  };
  const snapshot = (s: db.AgentSnapshot, revision: number | undefined): HistoryRecord<"jobs">["agent"] => ({
    ...{ agentId: named("agents", s.id), name: s.name, harnessId: named("harnesses", s.harnessId), systemPrompt: s.systemPrompt },
    ...{ model: s.model ?? null, effort: s.effort ?? null, catalog: s.catalog ?? null },
    modelRule: s.modelRule ? { ...s.modelRule, harnessIds: s.modelRule.harness.map((id) => named("harnesses", id)) } : null,
    skills: s.skills.map((k) => ({ skillId: named("skills", k.packageId), name: k.name })),
    invokedSkillIds: s.invokedSkills?.map((id) => named("skills", id)) ?? null,
    tools: s.tools.map((t) => ({ toolId: named("tools", t.toolId), name: t.name })),
    bundles: s.bundles ?? null,
    dataTables: s.tables === "all" ? "all" : (s.tables?.map((id) => named("tables", id)) ?? null),
    selfLearning: s.selfLearning ?? null,
    consults: agents(s.consults),
    escalations: s.escalations?.map((e) => named("people", e.userId)) ?? null,
    only: s.only ?? null,
    current: s.revision === undefined || s.revision === revision,
  });
  return { cause, firing, check, snapshot };
}

/** Which conversations of a page of Jobs had their agent changed since their person last wrote there: each asked once, as the writer goes through the Jobs several times. */
function agentChanges(h: Ground) {
  const { tx, names } = h;
  const { workflowVersions } = db;
  /** What was said of each Job, by its number: 1 for yes, 2 for no. */
  let said: Uint8Array | undefined;
  return async (page: Raw<typeof db.runs>[]): Promise<Map<string, boolean>> => {
    said ??= new Uint8Array(names.count("jobs") + 1);
    const changed = new Map<string, boolean>();
    for (const r of page) {
      if (r.agentPrint === null) continue;
      const n = names.place("jobs", r.id);
      said[n] ||= (await asked(r)) ? 1 : 2;
      changed.set(r.id, said[n] === 1);
    }
    return changed;
  };
  async function asked(r: Raw<typeof db.runs>): Promise<boolean> {
    let { def } = r;
    if (!def && r.workflowId)
      [{ def }] = (await tx
        .select({ def: workflowVersions.def })
        .from(workflowVersions)
        .where(and(eq(workflowVersions.workflowId, r.workflowId), eq(workflowVersions.version, r.version)))) as [{ def: WorkflowDef }];
    return (await agentUpdated(tx, r as never, def)) !== null;
  }
}

function jobKinds(h: Ground): Pick<HistoryModel, "roots" | "jobs" | "cases"> {
  const { w, each, names, named, nameOrNull, its, job, subject, agentRows, text, json, values, event } = h;
  const defOf = definitionOf(names);
  const { cause, firing, check, snapshot } = jobWords(h);
  const agentsChanged = agentChanges(h);
  const wouldHave = (would: db.WouldHave): HistoryRecord<"jobs">["wouldHave"] =>
    would.kind === "question" ? would : { kind: would.kind, items: would.items.map((i) => ({ tool: i.tool, action: i.action ?? null, input: json(i.input) })) };
  const proof = (items: db.JobProof[]): HistoryRecord<"jobs">["proof"] =>
    items.map((p) =>
      p.kind === "wrote"
        ? { ...p, tableId: named("tables", p.tableId) }
        : p.kind === "row"
          ? { kind: p.kind, passed: p.passed, gone: p.version === null, at: p.at }
          : p.kind === "claim"
            ? { ...p, text: text(p.text) }
            : p.kind === "published"
              ? { kind: p.kind, repository: p.repository, branch: p.branch, sha: p.sha, confirmed: p.confirmed, at: p.at }
              : {
                  ...{ kind: p.kind, runnerId: nameOrNull("runners", p.runnerId), repository: p.repository, branch: p.branch, sha: p.sha, passed: p.passed },
                  expected: p.expected ?? null,
                  ...{ exitCode: p.exitCode ?? null, timedOut: !!p.timedOut, error: p.error ?? null, output: p.output === undefined ? null : text(p.output) },
                  ...{ startedAt: p.startedAt, at: p.at },
                  ...{ corrected: !!p.corrected, retried: !!p.retried, more: p.more ?? 0, askingId: nameOrNull("questions", p.asking ?? null) },
                  early: !!p.early,
                  github: p.github ? { until: p.github.until } : null,
                  decided: p.decided ? { outcome: p.decided.outcome, personId: named("people", p.decided.by), at: p.decided.at } : null,
                },
    );
  const input = (i: db.CaseInput): HistoryRecord<"cases">["input"] => {
    if (i.kind === "poll") return { kind: i.kind, itemId: named("items", i.itemId), content: text(i.content) };
    if (i.kind === "webhook") return { kind: i.kind, itemId: named("items", i.itemId), outputs: values(i.outputs) };
    return { kind: i.kind, eventId: event(i.eventId), outputs: values(i.outputs) };
  };
  /** Of the page being made. */
  let changed = new Map<string, boolean>();
  const revisions = new Map(agentRows.map((a) => [a.id, a.revision]));
  return {
    roots: each(db.roots, { where: eq(db.roots.workspaceId, w), order: [db.roots.createdAt, db.roots.id] }, (r) => ({
      ...r,
      id: named("roots", r.id),
      ownerId: its("people", r.ownerId),
      jobId: nameOrNull("jobs", r.runId),
      declinedJobId: nameOrNull("jobs", r.declinedJobId),
      createdAt: r.createdAt,
    })),
    jobs: each(
      db.runs,
      { where: eq(db.runs.workspaceId, w), order: [db.runs.createdAt, db.runs.id], more: { cut: cutAt(db.runs.id) } },
      (r) => ({
        ...{
          id: job(r.id),
          ownerId: its("people", r.ownerId),
          source: r.source,
          workflowId: its(["workflows", "deletedWorkflows"], r.workflowId),
          version: r.version,
        },
        ...{ agentId: its("agents", r.agentId), agentName: r.agentName, triggerId: its("triggers", r.triggerId) },
        madeBy: r.jobTriggerId ? { triggerId: named("triggers", r.jobTriggerId), name: r.jobTriggerName, limitCents: r.jobLimitCents } : null,
        def: r.def && defOf(r.def),
        agent: r.snapshot && snapshot(r.snapshot, revisions.get(r.snapshot.id)),
        remembered: { allow: r.remembered.allow.map(subject), deny: r.remembered.deny.map(subject) },
        ...{ cause: r.cause && cause(r.cause), trigger: firing(r.trigger), rootId: its("roots", r.rootId) },
        ...{ trial: "trial" in r.trigger && !!r.trigger.trial, byOther: "byOther" in r.trigger && !!r.trigger.byOther },
        ...{ caseId: nameOrNull("cases", caseOf(r.trigger)), wouldHave: r.wouldHave && wouldHave(r.wouldHave), proof: r.proof && proof(r.proof) },
        ...{ doneWhen: check(r.trigger.doneWhen), rerunOfId: its("jobs", r.rerunOf) },
        ...(r.cut ? CUT : { status: r.status, error: r.error }),
        ...{
          createdAt: r.createdAt,
          finishedAt: r.cut ?? r.finishedAt,
          failureSeenAt: r.failureAcknowledgedAt,
          failureSeenById: its("people", r.failureAcknowledgedBy),
        },
        ...{
          contentRemovedAt: r.contentRemovedAt,
          steeredAt: r.steeredAt,
          conversationId: its("jobs", r.conversationId),
          sharedAt: r.sharedAt,
        },
        shareVersion: r.shareVersion,
        managersOnly: r.managersOnly,
        privateStart: r.privateStart,
        agentChanged: r.agentPrint === null ? null : changed.get(r.id)!,
        ...{ setupWakeAt: r.setupWakeAt, setupPostponedAt: r.setupPostponedAt, planOverrideUntil: r.planOverrideUntil },
      }),
      async (page) => void (changed = await agentsChanged(page)),
    ),
    cases: each(db.cases, { where: eq(db.cases.workspaceId, w), order: [db.cases.createdAt, db.cases.id] }, (c) => ({
      ...{ id: named("cases", c.id), agentId: named("agents", c.agentId), input: input(c.input), title: text(c.title), note: c.note },
      ...{ jobId: its("jobs", c.sourceRunId), keptById: its("people", c.createdBy), createdAt: c.createdAt, contentUntil: c.contentUntil },
    })),
  };
}

/** What a Tool step's call that hasn't ended is written as, and its run: it may have run, for a person to see to. */
const CUT = { status: "failed" as const, error: TOOL_RESTARTED };

function stepKinds(h: Ground): Pick<HistoryModel, "steps"> {
  const { in_, each, named, nameOrNull, its, values, job, resume, harness, holder, start } = h;
  const { messages, stepRuns } = db;
  /** A step's last message of its person as its turn was interrupted. */
  const lastBefore = sql<string | null>`(select ${messages.id} from ${messages} where ${messages.stepRunId} = ${stepRuns.id} and ${messages.role} = 'user'
    and ${messages.position} <= ${stepRuns.interruptAfterPosition} order by ${messages.position} desc limit 1)`;
  /** The step whose call it is, and the loop it is in, which nothing else would close. */
  const cut = sql<string | null>`case when ${stepRuns.status} = 'running' and ${stepRuns.harnessId} is null and ${stepRuns.sessionId} is null
    then ${cutAt(stepRuns.runId)} end`;
  /** Its open wait, which stays in this install. */
  const wait = sql<{ kind: db.WaitKind; until: string } | null>`(select jsonb_build_object('kind', ${db.waits.kind}, 'until', ${utc(db.waits.dueAt)})
    from ${db.waits} where ${db.waits.stepRunId} = ${stepRuns.id} and ${db.waits.state} = 'waiting')`;
  return {
    steps: each(stepRuns, { where: in_.run(stepRuns.runId), order: [stepRuns.id], more: { lastBefore, cut, wait } }, (s) => ({
      ...{
        id: named("steps", s.id),
        jobId: job(s.runId),
        nodeId: s.nodeId,
        iteration: s.iteration,
        status: s.cut ? CUT.status : s.status,
        sessionId: nameOrNull("sessions", s.sessionId),
      },
      chatSelection: s.chatSelection && {
        ...{ harnessId: named("harnesses", s.chatSelection.harnessId), model: s.chatSelection.model, effort: s.chatSelection.effort },
        pending: !!s.chatSelection.pending,
      },
      ...{
        harness: s.harness && harness(s.harness),
        runsOn: s.runnerId && (s.runnerId === "cloud" ? "cloud" : named("runners", s.runnerId)),
        start: s.start && start(s.start),
      },
      ...{ startDeliveredAt: s.startDeliveredAt, lastActivityAt: s.lastActivityAt, idleSince: s.idleSince, resume: resume(s.cliSessionId) },
      shareVersion: s.shareVersion,
      resumeAfter: s.resumeAfterSession && { sessionId: named("sessions", s.resumeAfterSession.sessionId), ended: s.resumeAfterSession.ended },
      ...{ eventSeq: s.eventSeq, inputsNumbered: s.inputsNumbered, inputsReceived: s.inputsReceived, startInput: s.startInput, carryFrom: s.carryFrom },
      ...{
        outputs: s.outputs && values(s.outputs),
        error: s.cut ? CUT.error : s.error,
        startedAt: s.startedAt,
        finishedAt: s.cut ?? s.finishedAt,
        harnessId: its("harnesses", s.harnessId),
      },
      matched: s.matched && { ...s.matched, harnessId: named("harnesses", s.matched.harnessId) },
      candidates: s.candidates?.map((c) => ({ ...c, harnessId: named("harnesses", c.harnessId), runnerId: nameOrNull("runners", c.runnerId) })) ?? null,
      ...{ working: s.working, turnStatus: s.turnStatus, turnId: s.turnId, interruptible: s.interruptible },
      interruptedAfter: s.interruptAfterPosition === null ? null : { messageId: its("messages", s.lastBefore) },
      ...{
        codexInputId: nameOrNull(["messages", "questions"], s.codexInputId),
        workerStartedForId: nameOrNull(["messages", "questions"], s.workerStartedFor),
      },
      ...{ queuedAt: s.queuedAt, queueClass: s.queueClass },
      pendingAction: s.pendingAction && {
        ...{ kind: s.pendingAction.kind, paused: s.pendingAction.paused ?? null, need: s.pendingAction.need ?? null, call: s.pendingAction.call ?? null },
        by: s.pendingAction.by ? { ...holder(s.pendingAction.by), name: s.pendingAction.by.name ?? null, never: !!s.pendingAction.by.never } : null,
        plan: s.pendingAction.plan ? { ...s.pendingAction.plan, runnerId: nameOrNull("runners", s.pendingAction.plan.runnerId) } : null,
      },
      wait: s.wait,
      placement:
        s.placement &&
        (s.placement.kind === "workspace"
          ? s.placement
          : { kind: s.placement.kind, enrollmentId: named("enrollments", s.placement.enrollmentId), personId: named("people", s.placement.actorId) }),
      nativePlugins: s.nativePlugins?.map((p) => ({ pluginId: named("plugins", p.pluginId), name: p.name })) ?? null,
      narrowed: s.narrowed?.map((p) => ({ server: p.name, unasked: p.unasked, denied: p.denied ?? null })) ?? null,
      tokens: { input: s.inputTokens, output: s.outputTokens, cacheRead: s.cacheReadTokens, cacheWrite: s.cacheWriteTokens },
    })),
  };
}

/** What a message shows in place of words. */
function shownBy(h: Ground) {
  const { named, nameOrNull, text, job } = h;
  const shown = (r: NonNullable<(typeof db.messages.$inferSelect)["result"]>): HistoryRecord<"messages">["shown"] => {
    if ("record" in r) {
      const { tableId, rowId, fields } = r.record;
      return {
        ...{ kind: "record", callId: r.toolCallId, turnId: r.turnId, asked: text(r.args.id), tableId: named("tables", tableId), rowId: named("rows", rowId) },
        fields: fields.map(({ id, name, type, value }) => {
          const field = { fieldId: named("fields", id), name };
          if (type === "reference") return { ...field, type, rowId: nameOrNull("rows", value as string | null) };
          if (type === "attachment") return { ...field, type, fileIds: (value as string[] | null)?.map((f) => named("files", f)) ?? null };
          return { ...field, type, value: value as string | number | boolean | null };
        }),
      };
    }
    if (r.kind === "artifact")
      return {
        ...{ kind: r.kind, artifactId: named("artifacts", r.artifactId), title: r.title, format: r.format, size: r.size },
        replacesId: nameOrNull("artifacts", r.replaces),
      };
    if (r.kind === "job") return { kind: r.kind, jobId: job(r.runId) };
    if (r.kind === "setup") return { kind: r.kind };
    if (r.kind === "file") return { kind: r.kind, fileId: named("files", r.attachmentId), name: r.name, size: r.size };
    if (r.kind === "switch") return { kind: r.kind, from: r.from, to: r.to };
    if (r.kind === "limit") return { kind: r.kind, outcome: r.outcome, rule: r.rule ?? null };
    if (r.event === "steps-changed" || r.event === "session-ended" || r.event === "wait-over" || r.event === "fresh-session") return { kind: r.event };
    if (r.event === "answer-may-have-run") return { kind: r.event, questionId: named("questions", r.questionId) };
    if ("toolId" in r) return { kind: r.event, toolId: named("tools", r.toolId), name: r.name };
    if ("harnessId" in r) return { kind: r.event, harnessId: named("harnesses", r.harnessId), name: r.name };
    return { kind: r.event, agentId: named("agents", r.agentId), name: r.name };
  };
  return shown;
}

function messageKinds(h: Ground): Pick<HistoryModel, "messages" | "artifacts" | "reads" | "limits" | "queued"> {
  const { in_, each, named, nameOrNull, its, those, text, files, job } = h;
  const { artifacts, artifactConsents, messageParts, messages } = db;
  const shown = shownBy(h);
  /** What was still streaming into a message: the end of its text. */
  const streaming = sql<string>`(select coalesce(string_agg(${messageParts.text}, '' order by ${messageParts.id}), '') from ${messageParts} where ${messageParts.messageId} = ${messages.id})`;
  const consents = sql<
    string[]
  >`(select coalesce(jsonb_agg(${artifactConsents.userId} order by ${artifactConsents.userId}), '[]') from ${artifactConsents} where ${artifactConsents.artifactId} = ${artifacts.id})`;
  return {
    messages: each(messages, { where: in_.run(messages.runId), order: [messages.position], more: { streaming } }, (m) => ({
      ...{ id: named("messages", m.id), jobId: job(m.runId), stepId: its("steps", m.stepRunId), authorId: its("people", m.ownerId), role: m.role },
      text: text(m.text + m.streaming),
      files: files(m.files),
      toolCall: m.toolCall && { callId: m.toolCall.toolCallId, turnId: m.toolCall.turnId, asked: text(m.toolCall.args.id) },
      shown: m.result && shown(m.result),
      args: m.args?.map((a) => ({ name: a.name, value: text(a.value), cut: a.cut ?? false })) ?? null,
      ...{
        createdAt: m.createdAt,
        endedAt: m.endedAt,
        doneAt: m.doneAt,
        denied: m.denied,
        deliveredAt: m.deliveredAt,
        writtenAt: m.writtenAt,
        input: m.input,
        carriedIn: m.carriedIn,
      },
    })),
    artifacts: each(artifacts, { where: in_.run(artifacts.runId), order: [artifacts.createdAt, artifacts.id], more: { consents } }, (a) => ({
      ...{
        id: named("artifacts", a.id),
        jobId: job(a.runId),
        stepId: its("steps", a.stepRunId),
        messageId: named("messages", a.messageId),
        title: a.title,
        format: a.format,
      },
      ...{ code: text(a.code), replacesId: nameOrNull("artifacts", a.replaces), createdAt: a.createdAt },
      runsForIds: those("people", a.consents),
    })),
    reads: each(
      db.conversationReads,
      { where: in_.run(db.conversationReads.conversationId), order: [db.conversationReads.conversationId, db.conversationReads.source] },
      (r, n) => ({
        ...{ id: `rd${n}`, conversationId: job(r.conversationId) },
        source:
          r.source === MEMORY
            ? { kind: "memory" }
            : r.source === "before"
              ? { kind: "before" }
              : r.source.startsWith(RAN_ON)
                ? { kind: "ranOn", runnerId: named("runners", r.source.slice(RAN_ON.length)) }
                : { kind: "conversation", jobId: job(r.source) },
      }),
    ),
    // An item gone since still restricts who may read the run: it keeps a gone id.
    limits: each(db.runLimits, { where: in_.run(db.runLimits.runId), order: [db.runLimits.runId, db.runLimits.itemType, db.runLimits.itemId] }, (l, n) => ({
      id: `lm${n}`,
      jobId: job(l.runId),
      item: { kind: l.itemType, id: named(ACCESS_ITEMS[l.itemType], l.itemId) },
      createdAt: l.createdAt,
    })),
    queued: each(db.chatQueue, { where: in_.run(db.chatQueue.runId), order: [db.chatQueue.position] }, (q) => ({
      ...{
        id: named("queued", q.id),
        authorId: its("people", q.ownerId),
        jobId: job(q.runId),
        stepId: named("steps", q.stepRunId),
        state: q.state,
        text: text(q.text),
      },
      ...{ skillId: nameOrNull("skills", q.skillId), files: files(q.files), error: q.error, steerTurn: q.steerTurn, messageId: its("messages", q.id) },
      ...{ acknowledgedAt: q.ackedAt, createdAt: q.createdAt, updatedAt: q.updatedAt },
    })),
  };
}

/** What was asked, and what was answered. */
function askedWords(h: Ground) {
  const { named, nameOrNull, text, json, values, job } = h;
  const payload = (p: (typeof db.questions.$inferSelect)["payload"]): HistoryRecord<"questions">["payload"] => {
    if (p.kind === "choice")
      return {
        kind: p.kind,
        questions: p.questions.map((q) => ({ ...q, options: q.options.map((o) => ({ label: o.label, description: o.description ?? null })) })),
      };
    if (p.kind === "permission")
      return { kind: p.kind, toolName: p.toolName, input: json(p.input), canAlwaysAllow: p.canAlwaysAllow, remembers: p.remembers ?? null };
    if (p.kind === "confirm-outputs") return { kind: p.kind, values: values(p.values) };
    if (p.kind === "consult") return { kind: p.kind, agentId: named("agents", p.agentId), question: text(p.question) };
    if (p.notice === "exported") return { kind: p.kind, notice: p.notice, personId: named("people", p.by), at: p.at, purpose: p.purpose };
    if (p.notice === "imported") return { kind: p.kind, notice: p.notice, personId: named("people", p.by), at: p.at };
    if (p.notice === "automationsHeld") return { kind: p.kind, notice: p.notice, personId: named("people", p.by) };
    if (p.notice === "accessHeld") {
      const { source, closed, ask, openedAt } = p;
      const of = { trigger: "triggers", agent: "agents", workflow: ["workflows", "deletedWorkflows"], account: "tools" } as const;
      return {
        kind: p.kind,
        notice: p.notice,
        source:
          source.kind === "trigger"
            ? { kind: source.kind, triggerId: named("triggers", source.triggerId) }
            : { kind: source.kind, workflowId: named(["workflows", "deletedWorkflows"], source.workflowId) },
        closed: { kind: closed.kind, id: named(of[closed.kind], closed.id) },
        askId: nameOrNull("people", ask),
        openedAt,
      };
    }
    if (p.notice === "pluginScan") return { kind: p.kind, notice: p.notice, scan: p.scan, count: p.count, byId: nameOrNull("people", p.by) };
    if (p.notice === "reached")
      return {
        ...{
          ...p,
          agentId: nameOrNull("agents", p.agentId),
          triggerId: nameOrNull("triggers", p.triggerId),
          name: p.name ?? null,
          agentName: p.agentName ?? null,
        },
        reopened: p.reopened
          ? { kind: p.reopened.kind, since: p.reopened.since, personId: named("people", p.reopened.for), jobId: nameOrNull("jobs", p.reopened.runId) }
          : null,
      };
    if (p.notice === "jobLimit")
      return {
        ...{ ...p, agentName: p.agentName ?? null },
        source:
          p.source.kind === "trigger"
            ? { kind: p.source.kind, triggerId: named("triggers", p.source.triggerId), name: p.source.name ?? null }
            : { kind: p.source.kind, jobId: job(p.source.runId) },
      };
    return p;
  };
  const answer = (a: NonNullable<(typeof db.questions.$inferSelect)["answer"]>): HistoryRecord<"questions">["answer"] => {
    if (a.kind === "choice") return { kind: a.kind, answers: Object.entries(a.answers).map(([question, picked]) => ({ question, picked })) };
    if (a.kind === "permission") return { kind: a.kind, decision: a.decision, message: a.message ?? null, remember: a.remember ?? null };
    if (a.kind === "confirm-outputs") return { kind: a.kind, confirmed: a.confirmed, feedback: a.feedback ?? null };
    return a;
  };
  return { payload, answer };
}

function sessionKinds(h: Ground): Pick<HistoryModel, "sessions" | "transcript"> {
  const { tx, in_, each, named, text, json, jsonOr, files, taken, toolKey, start } = h;
  const { cloudSessions } = db;
  const { payload } = askedWords(h);
  return {
    sessions: each(cloudSessions, { where: in_.step(cloudSessions.stepRunId), order: [cloudSessions.createdAt, cloudSessions.id] }, (s) => ({
      ...{ id: named("sessions", s.id), stepId: named("steps", s.stepRunId), harnessId: named("harnesses", s.harnessId), model: s.model, effort: s.effort },
      ...{ start: start(s.start), status: s.status, turnId: s.turnId },
      queued: s.queued.map((q) =>
        typeof q === "string" ? { text: text(q), files: [], messageId: null } : { text: text(q.text), files: files(q.files), messageId: taken(q.id) },
      ),
      pending: s.pending && {
        sessionQuestion: s.pending.questionId,
        callId: s.pending.callId ?? null,
        payload: payload(s.pending.payload) as never,
        tool: toolKey(s.pending.key),
      },
      approved: s.approvedCall ? { callId: s.approvedCall, tool: toolKey(s.approvedKey) } : null,
      running: s.inFlight && { callId: s.inFlight.callId, tool: toolKey(s.inFlight.key)! },
      ...{ reminded: s.reminded, seq: s.seq, lastEvent: jsonOr(s.lastEvent), createdAt: s.createdAt },
    })),
    transcript: again(async function* (): AsyncGenerator<HistoryRecord<"transcript">> {
      let n = 0;
      const pages = pagesOf(tx, cloudSessions, { where: in_.step(cloudSessions.stepRunId), order: [cloudSessions.createdAt, cloudSessions.id] });
      const item = (sessionId: string, item: Raw<typeof cloudSessions>["items"][number], place: number): HistoryRecord<"transcript"> => {
        const of = { id: `ti${place}`, sessionId: named("sessions", sessionId) };
        if (item.role === "user") return { ...of, role: item.role, text: text(item.text), files: files(item.files), messageId: taken(item.id) };
        if (item.role === "tool") return { ...of, ...item, result: text(item.result) };
        const toolCalls = item.toolCalls.map((c) => ({ callId: c.id, name: c.name, args: json(c.args ?? null) }));
        // What the provider signed goes as it is.
        return { ...of, role: item.role, text: text(item.text), toolCalls, raw: item.raw === undefined ? null : JSON.stringify(item.raw) };
      };
      for await (const items of recordsOf(pages, (s) => ({ id: s.id, items: s.items }))) {
        const from = n;
        n += items.items.length;
        yield* items.items.map((of, i) => item(items.id, of, from + i + 1));
      }
    }),
  };
}

function spendingKinds(h: Ground): Pick<HistoryModel, "spending" | "calls" | "toolEffects" | "helpers" | "endedBudgets"> {
  const { w, in_, each, named, nameOrNull, its, job } = h;
  const settler = (by: string | null): Pick<HistoryRecord<"toolEffects">, "settledBy" | "settledById"> =>
    by === null || by === "agent" || by === "nobody" ? { settledBy: by, settledById: null } : { settledBy: "person" as const, settledById: its("people", by) };
  return {
    spending: each(db.spending, { where: eq(db.spending.workspaceId, w), order: [db.spending.id] }, (s) => ({
      ...{
        ...s,
        id: named("spending", s.id),
        agentId: nameOrNull("agents", s.agentId),
        triggerId: nameOrNull("triggers", s.triggerId),
        jobId: nameOrNull("jobs", s.runId),
      },
      ...{ periodStart: s.periodStart, periodEnd: s.periodEnd, reachedAt: s.reachedAt, toppedUpById: its("people", s.toppedUpBy) },
    })),
    calls: each(db.spendingCalls, { where: eq(db.spendingCalls.workspaceId, w), order: [db.spendingCalls.at, db.spendingCalls.id] }, (c) => ({
      ...{
        ...c,
        id: named("calls", c.id),
        at: c.at,
        jobId: job(c.runId),
        stepId: named("steps", c.stepRunId),
        harnessId: nameOrNull("harnesses", c.harnessId),
      },
      ...{ agentId: nameOrNull("agents", c.agentId), triggerId: nameOrNull("triggers", c.triggerId), personId: its("people", c.userId) },
      enrollmentId: nameOrNull("enrollments", c.enrollmentId),
    })),
    toolEffects: each(db.toolEffects, { where: in_.run(db.toolEffects.runId), order: [db.toolEffects.startedAt, db.toolEffects.id] }, (e) => ({
      ...{ id: named("toolEffects", e.id), jobId: job(e.runId), toolId: named("tools", e.toolId), action: e.action },
      // Under way here, it gets no answer there.
      ...{ state: e.state === "calling" ? ("uncertain" as const) : e.state, personal: e.ownUserId !== null, personId: its("people", e.ownUserId) },
      ...{ stepId: nameOrNull("steps", e.stepRunId), questionId: nameOrNull("questions", e.questionId) },
      ...settler(e.settledBy),
      ...{ startedAt: e.startedAt, settledAt: e.settledAt },
    })),
    helpers: each(
      db.jobHelpers,
      {
        where: in_.run(db.jobHelpers.runId),
        order: [db.jobHelpers.startedAt, db.jobHelpers.id],
        // One still running ended with its Job (`helpersOfJob`): when it finished.
        more: { jobEnded: sql<string | null>`(select ${utc(db.runs.finishedAt)} from ${db.runs} where ${db.runs.id} = ${db.jobHelpers.runId})` },
      },
      (x) => ({
        ...{ id: named("helpers", x.id), jobId: job(x.runId), stepId: named("steps", x.stepRunId), key: x.key, parentKey: x.parentKey },
        // Nothing runs while its workspace moves: one still running there ends with the move.
        ...{ status: x.status === "running" ? ("stopped" as const) : x.status, description: x.description, prompt: x.prompt, text: x.text },
        ...{ toolCalls: x.toolCalls, durationMs: x.durationMs, usage: x.usage, startedAt: x.startedAt },
        endedAt: x.endedAt ?? (x.status === "running" ? x.jobEnded : null),
      }),
    ),
    endedBudgets: each(
      db.spendingLimits,
      { where: and(eq(db.spendingLimits.workspaceId, w), isNotNull(db.spendingLimits.endsAt)), order: [db.spendingLimits.id] },
      (b) => ({
        ...{ id: named("endedBudgets", b.id), kind: b.kind, triggerId: named([], b.triggerId!), name: b.name, period: b.period, cents: b.amountCents },
        ...{ setById: its("people", b.setBy), endsAt: b.endsAt! },
      }),
    ),
  };
}

function askedKinds(h: Ground): Pick<HistoryModel, "questions" | "proposals" | "setupSteps"> {
  const { in_, each, named, nameOrNull, its, text, json, jsonOr, job, targets, subject, marked } = h;
  const { payload, answer } = askedWords(h);
  return {
    questions: each(db.questions, { where: in_.question, order: [db.questions.createdAt, db.questions.id] }, (q) => ({
      ...{
        id: named("questions", q.id),
        ownerId: its("people", q.ownerId),
        jobId: its("jobs", q.runId),
        spendingId: its("spending", q.spendingId),
        pluginId: its("plugins", q.pluginId),
        stepId: its("steps", q.stepRunId),
      },
      ...{
        sessionId: nameOrNull("sessions", q.sessionId),
        sessionQuestion: q.runnerQuestionId,
        placement: q.placement,
        kind: q.kind,
        payload: payload(q.payload),
      },
      remember: q.remember && {
        ...{ scopes: q.remember.scopes, subject: subject(q.remember.subject), decisions: q.remember.decisions ?? null },
        marked: marked(q.remember.subject, q.remember.mark),
      },
      ...{ status: q.status, answer: q.answer && answer(q.answer), outcome: q.outcome, createdAt: q.createdAt, answeredAt: q.answeredAt },
      answeredBy:
        q.answeredBy &&
        (q.answeredBy.type === "user"
          ? { type: q.answeredBy.type, personId: named("people", q.answeredBy.userId), replied: !!q.answeredBy.replied }
          : q.answeredBy.type === "agent"
            ? { type: q.answeredBy.type, agentId: named("agents", q.answeredBy.agentId), jobId: job(q.answeredBy.runId), name: q.answeredBy.name }
            : q.answeredBy),
      about: q.about && { ...q.about, toolId: nameOrNull("tools", q.about.toolId), limit: q.about.limit ?? null },
      ...{
        proposalId: nameOrNull("proposals", q.proposalId),
        consumedAt: q.consumedAt,
        deliveredAt: q.deliveredAt,
        input: q.input,
        carriedIn: q.carriedIn,
      },
      ...{
        orphaned: q.orphaned,
        apart: q.apart,
        rootId: its("roots", q.rootId),
        consultJobId: its("jobs", q.consultRunId),
        addresseeAgentId: its("agents", q.addresseeAgentId),
      },
      addresseeId: its("people", q.addresseeId),
      route: q.route && {
        hop: q.route.hop,
        reason: q.route.reason,
        byId: its("people", q.route.by ?? null),
        triedIds: q.route.tried.map((id) => named("people", id)),
        left: q.route.left ?? null,
      },
      ...{ answerBy: q.answerBy, grantId: nameOrNull("personalGrants", q.grantId) },
      consent:
        q.consent &&
        (q.consent.state === "awaiting"
          ? { state: q.consent.state, enrollmentId: named("enrollments", q.consent.enrollmentId) }
          : {
              state: q.consent.state,
              enrollmentId: named("enrollments", q.consent.enrollmentId),
              personId: named("people", q.consent.userId),
              at: q.consent.at,
            }),
    })),
    proposals: each(db.proposals, { where: in_.run(db.proposals.runId), order: [db.proposals.createdAt, db.proposals.id] }, (p) => ({
      ...{ id: named("proposals", p.id), ownerId: its("people", p.ownerId), jobId: job(p.runId), agentId: named("agents", p.agentId) },
      items: p.items.map((i) => ({
        ...{ tool: i.tool, input: json(i.input), from: i.from ?? null, usedAt: i.usedAt ?? null, pending: !!i.pending, failed: !!i.failed },
        ...{ interrupted: !!i.interrupted, reason: jsonOr(i.reason), overHold: i.overHold ?? null },
        ...{ contentRemoved: !!i.contentRemoved, created: i.createdId ? text(i.createdId) : null, nameField: i.nameFieldId ? text(i.nameFieldId) : null },
        toolPermissions:
          i.toolPermissions?.map((t) => ({
            toolId: typeof t.toolId === "string" ? named("tools", t.toolId) : { $item: t.toolId.$item },
            ...{ unasked: t.unasked, strict: t.strictTarget !== undefined, current: typeof t.toolId !== "string" || targets(t.toolId, t.target) },
          })) ?? null,
        shown: jsonOr(i.shown),
      })),
      ...{
        plugin: p.plugin,
        outcome: p.outcome,
        difference: p.difference,
        groups: p.groups,
        notes: p.notes && {
          ...{ readingId: named("releaseNotes", p.notes.readingId), pluginId: named("plugins", p.notes.pluginId), sha: p.notes.sha },
          toId: nameOrNull("people", p.notes.to),
          edits: p.notes.edits.map((e) => ({
            ...{ kind: e.use.kind, useId: named(["agents", "triggers", "workflows", "deletedWorkflows"], e.use.id), field: e.field, mark: e.mark },
            ...{ before: text(e.before), after: text(e.after), answers: text(e.answers) },
          })),
        },
        setupNotes: p.setupNotes?.map(text) ?? null,
        status: p.status,
        questionId: nameOrNull("questions", p.questionId),
      },
      ...{ createdAt: p.createdAt, settledAt: p.settledAt },
    })),
    setupSteps: each(db.setupSteps, { where: in_.run(db.setupSteps.runId), order: [db.setupSteps.position] }, (s) => ({
      ...{
        id: named("setupSteps", s.id),
        jobId: job(s.runId),
        title: s.title,
        note: s.note,
        instructions: s.instructions,
        otherwise: s.otherwise,
        required: s.required,
      },
      ...{ state: s.state, createdAt: s.createdAt, changedAt: s.changedAt },
      manager: s.manager && {
        ...{
          items: s.manager.items.map((i) => ({ tool: i.tool, input: json(i.input), current: i.current ?? null, overHold: i.overHold ?? null })),
          fromId: nameOrNull("proposals", s.manager.from),
          plugin: s.manager.plugin,
          notes: s.manager.notes?.map(text) ?? null,
        },
        ...{ proposalId: nameOrNull("proposals", s.manager.proposalId), toId: nameOrNull("people", s.manager.to), stopped: !!s.manager.stopped },
      },
    })),
  };
}

function firedKinds(h: Ground): Pick<HistoryModel, "conflicts" | "releaseNotes" | "fires" | "events" | "eventFires" | "polls" | "notes"> {
  const { tx, in_, each, named, nameOrNull, its, text, jsonOr, event, job, holder, actor } = h;
  return {
    conflicts: each(
      db.pluginConflicts,
      { where: in_.plugin(db.pluginConflicts.pluginId), order: [db.pluginConflicts.createdAt, db.pluginConflicts.id] },
      (c): HistoryRecord<"conflicts"> => {
        const of = {
          ...{ id: named("conflicts", c.id), ownerId: its("people", c.ownerId), pluginId: named("plugins", c.pluginId), field: c.field, status: c.status },
          ...{
            old: jsonOr(c.old),
            mine: jsonOr(c.mine),
            next: jsonOr(c.next),
            merged: jsonOr(c.merged),
            jobId: its("jobs", c.runId),
            createdAt: c.createdAt,
          },
        };
        if (c.kind === "tool") return { ...of, kind: c.kind, toolId: named("tools", c.elementId) };
        if (c.kind === "trigger") return { ...of, kind: c.kind, triggerId: named("triggers", c.elementId) };
        if (c.kind === "table") return { ...of, kind: c.kind, tableId: named("tables", c.elementId) };
        return { ...of, kind: c.kind, skillId: named("skills", c.elementId) };
      },
    ),
    releaseNotes: each(
      db.pluginReadings,
      { where: in_.plugin(db.pluginReadings.pluginId), order: [db.pluginReadings.createdAt, db.pluginReadings.id] },
      ({ facts, ...r }) => ({
        ...{ id: named("releaseNotes", r.id), pluginId: named("plugins", r.pluginId), sha: r.sha, version: r.version, jobId: its("jobs", r.runId) },
        ...{ status: r.status, reason: r.reason, noNotes: !!facts.noNotes, createdAt: r.createdAt },
        uses: facts.uses.map(({ use, ...u }) => ({
          ...{ element: text(u.element), kind: use.kind, user: text(use.id), name: use.name, ownerId: nameOrNull("people", use.ownerId) },
          ...{ via: u.via, edited: u.edited },
        })),
        changed: facts.changed.map(text),
        shown: facts.shown ? Object.entries(facts.shown).map(([key, digest]) => ({ text: text(key), digest })) : null,
      }),
    ),
    fires: again(async function* (): AsyncGenerator<HistoryRecord<"fires">> {
      const { triggerFires, scheduleFires } = db;
      let last = 0;
      const fire = (f: Omit<Raw<typeof triggerFires>, "triggerId">, of: Pick<HistoryRecord<"fires">, "triggerId" | "workflowId">, n: number) => ({
        ...{ id: `fi${n}`, ownerId: its("people", f.ownerId), ...of, scheduledFor: f.scheduledFor },
        ...{ status: f.status, jobId: its("jobs", f.runId), message: f.message, createdAt: f.createdAt },
      });
      const ofTriggers = pagesOf(tx, triggerFires, { where: in_.trigger(triggerFires.triggerId), order: [triggerFires.createdAt, triggerFires.id] });
      yield* recordsOf(ofTriggers, (f, n) => fire(f, { triggerId: its("triggers", f.triggerId), workflowId: null }, (last = n)));
      const ofWorkflows = pagesOf(tx, scheduleFires, { where: in_.workflow(scheduleFires.workflowId), order: [scheduleFires.createdAt, scheduleFires.id] });
      const before = last;
      yield* recordsOf(ofWorkflows, (f, n) => fire(f, { triggerId: null, workflowId: its(["workflows", "deletedWorkflows"], f.workflowId) }, before + n));
    }),
    events: each(db.events, { where: in_.events, order: [db.events.createdAt, db.events.id] }, (e): HistoryRecord<"events"> => {
      const after = e.after as Record<string, string | null>;
      const cells = (held: Record<string, unknown>) =>
        Object.entries(held).map(([id, value]) => {
          const was = JSON.stringify(value);
          const marked = text(was);
          // The same text once more only where it names something.
          return { fieldId: named("fields", id), value: (marked === was ? value : JSON.parse(marked)) as Cell };
        });
      return {
        ...{ id: named("events", e.id), ownerId: its("people", e.ownerId), operation: e.operation, actor: actor(e.actor), rootId: its("roots", e.rootId) },
        ...{ createdAt: e.createdAt, processedAt: e.processedAt, contentRemovedAt: e.contentRemovedAt },
        agentId: nameOrNull("agents", e.actorAgentId),
        about:
          e.tableId === JOB
            ? {
                ...{ kind: "job", jobId: job(e.rowId), agentId: nameOrNull("agents", after.agentId), triggerId: nameOrNull("triggers", after.triggerId) },
                ...{ cause: after.causeKind ?? null, status: after.status as db.RunStatus },
              }
            : e.tableId === INTERACTION
              ? {
                  ...{
                    kind: "question",
                    questionId: named("questions", e.rowId),
                    asked: after.kind as db.QuestionKind,
                    jobId: nameOrNull("jobs", after.runId),
                  },
                  ...{ agentId: nameOrNull("agents", after.agentId), stepId: nameOrNull("steps", after.stepRunId) },
                }
              : {
                  ...{ kind: "row", tableId: named("tables", e.tableId), rowId: named("rows", e.rowId), rowVersion: e.rowVersion },
                  ...{ changedFieldIds: e.changedFieldIds.map((id) => named("fields", id)), before: cells(e.before), after: cells(e.after) },
                },
      };
    }),
    eventFires: each(db.eventFires, { where: in_.eventFires, order: [db.eventFires.createdAt, db.eventFires.id] }, (f) => ({
      ...{
        id: named("eventFires", f.id),
        ownerId: its("people", f.ownerId),
        triggerId: named("triggers", f.triggerId),
        eventId: event(f.eventId),
        status: f.status,
      },
      ...{ jobId: its("jobs", f.runId), message: f.message, heldBy: f.heldBy && holder(f.heldBy), createdAt: f.createdAt, startedAt: f.startedAt },
    })),
    notes: each(db.notes, { where: in_.run(db.notes.runId), order: [db.notes.createdAt, db.notes.id] }, (n) => ({
      ...{ id: named("notes", n.id), jobId: job(n.runId), addresseeId: named("people", n.addresseeId), text: text(n.text) },
      ...{ createdAt: n.createdAt, readAt: n.readAt, emailedAt: n.emailedAt },
    })),
    polls: each(db.polls, { where: in_.trigger(db.polls.triggerId), order: [db.polls.at, db.polls.id] }, (p) => ({
      ...p,
      id: named("polls", p.id),
      ownerId: its("people", p.ownerId),
      triggerId: named("triggers", p.triggerId),
      at: p.at,
    })),
  };
}

function auditKinds(h: Ground): Pick<HistoryModel, "audit"> {
  const { w, each, named, nameOrNull, its, actor } = h;
  const detail = (key: string, value: unknown) => (DETAIL[key] && !builtIn(String(value)) ? named(DETAIL[key], String(value)) : value);
  return {
    audit: each(db.audit, { where: eq(db.audit.workspaceId, w), order: [db.audit.at, db.audit.id] }, (a) => ({
      ...{
        id: named("audit", a.id),
        ownerId: its("people", a.ownerId),
        at: a.at,
        agentId: nameOrNull("agents", a.actorAgentId),
        jobId: nameOrNull("jobs", a.jobId),
      },
      actor:
        a.actor.type === "agent"
          ? { type: a.actor.type, agentId: named("agents", a.actor.agentId) }
          : a.actor.type === "scheduler"
            ? a.actor
            : (actor(a.actor) as never),
      ...{ action: a.action, resource: a.resourceType, result: a.result },
      resourceId: a.resourceId && (builtIn(a.resourceId) ? a.resourceId : named(RESOURCE[a.resourceType] ?? [], a.resourceId)),
      details: Object.fromEntries(
        Object.entries(a.details).map(([key, value]) => [key, Array.isArray(value) ? value.map((v) => detail(key, v)) : detail(key, value)]),
      ),
    })),
  };
}

function ownKinds(h: Ground): Pick<HistoryModel, "privateMemories" | "revisions" | "ownPages" | "widgets" | "pins"> {
  const { w, in_, each, named, its, field, job } = h;
  return {
    privateMemories: each(db.memories, { where: and(eq(db.memories.workspaceId, w), eq(db.memories.scope, "person")), order: [db.memories.id] }, (m) => ({
      ...{
        id: named("privateMemories", m.id),
        personId: named("people", m.personId!),
        agentId: named("agents", m.agentId!),
        ownerId: its("people", m.ownerId),
      },
      ...{ path: m.path, name: m.name, description: m.description, type: m.type, body: m.body },
      writtenBy: m.author.type === "agent" ? { agentId: its("agents", m.author.agentId), configure: m.author.configure } : null,
      ...{ acceptedAt: m.acceptedAt, removedAt: m.removedAt, updatedAt: m.updatedAt },
    })),
    revisions: each(
      db.memoryRevisions,
      { where: in_.memory(db.memoryRevisions.memoryId), order: [db.memoryRevisions.createdAt, db.memoryRevisions.id] },
      (r) => ({
        ...{
          id: named("revisions", r.id),
          memoryId: named(["memories", "privateMemories"], r.memoryId),
          revision: r.revision,
          removed: r.removed,
          createdAt: r.createdAt,
        },
        ...{ path: r.path, name: r.name, description: r.description, type: r.type, body: r.body },
        author:
          r.author.type === "user"
            ? r.author
            : { type: "agent", agentId: named("agents", r.author.agentId), jobId: job(r.author.runId), configure: r.author.configure },
      }),
    ),
    ownPages: each(db.pages, { where: and(eq(db.pages.workspaceId, w), not(isBuilt)), order: [db.pages.createdAt, db.pages.id] }, (p) => ({
      id: named("ownPages", p.id),
      ownerId: its("people", p.ownerId),
      access: p.access,
      title: p.title,
      createdAt: p.createdAt,
    })),
    widgets: each(db.widgets, { where: in_.page(db.widgets.pageId), order: [db.widgets.createdAt, db.widgets.id] }, (w): HistoryRecord<"widgets"> => {
      const of = { id: named("widgets", w.id), pageId: named("ownPages", w.pageId), title: w.title, layout: w.layout, createdAt: w.createdAt };
      if (w.type === "workflow-form") return { ...of, type: w.type, workflowId: named(["workflows", "deletedWorkflows"], w.workflowId!) };
      if (w.type === "trigger-form") return { ...of, type: w.type, triggerId: named("triggers", w.triggerId!) };
      if (w.type === "number" || w.type === "chart") {
        const config = w.config as NumberConfig & Partial<ChartConfig>;
        const filters = config.filters.map((f) => ({ fieldId: field(f.fieldId), op: f.op, value: f.value ?? null }));
        const measure = "fieldId" in config.measure ? { op: config.measure.op, fieldId: field(config.measure.fieldId) } : config.measure;
        const figure = { ...of, tableId: named("tables", w.tableId!), filters, measure };
        if (w.type === "number") return { ...figure, type: w.type };
        const by = config.groupBy!;
        const groupBy = "fieldId" in by ? { fieldId: field(by.fieldId), step: by.step } : { createdAt: true as const, step: by.step };
        return { ...figure, type: w.type, groupBy, showAs: config.showAs! };
      }
      const config = w.config as GridConfig | TableConfig;
      const table = { ...of, tableId: named("tables", w.tableId!), fieldIds: config.fieldIds.map(field) };
      if (w.type === "grid")
        return { ...table, type: w.type, coverFieldId: "coverFieldId" in config && config.coverFieldId ? field(config.coverFieldId) : null };
      return { ...table, type: w.type, sort: "sort" in config && config.sort ? { fieldId: field(config.sort.fieldId), dir: config.sort.dir } : null };
    }),
    pins: each(db.pagePins, { where: in_.page(db.pagePins.pageId), order: [db.pagePins.pageId, db.pagePins.userId] }, (p, n) => ({
      ...{ id: `pi${n}`, pageId: named(["pages", "ownPages"], p.pageId), personId: named("people", p.userId), createdAt: p.createdAt },
    })),
  };
}

/** The workspace's history, once everything is numbered: no stream reads anything until the writer goes through it. */
export function historyOf(at: Source, rows: SetupRows, names: Names): HistoryModel {
  const h = groundOf(at, rows, names);
  return {
    ...{ ...workflowKinds(h), ...jobKinds(h), ...stepKinds(h), ...messageKinds(h), ...sessionKinds(h), ...spendingKinds(h) },
    ...{ ...askedKinds(h), ...firedKinds(h), ...auditKinds(h), ...ownKinds(h) },
  };
}
