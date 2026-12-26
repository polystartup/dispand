import { createHash, generateKeyPairSync } from "node:crypto";
import type { ChartConfig, GridConfig, NumberConfig, TableConfig } from "../pages/config.ts";
import { call } from "@orpc/server";
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { fakeModel, type Script } from "../cloud/test-model.ts";
import { createAuth } from "../auth.ts";
import { beginConnect, pressConnect } from "../connector/connect.ts";
import { storedToken } from "../connector/grants.ts";
import { connectorAuthHandler } from "../connector/oauth.ts";
import { REFRESH_PREFIX } from "../connector/provider.ts";
import { type Cell, MAX_CHOICES, MAX_FIELDS } from "../data/fields.ts";
import { detectImage, sweepAttachments } from "../data/files.ts";
import type { Subject as AskedSubject } from "../agents/remember.ts";
import { toolPermissionTarget } from "../agents/tool-ask.ts";
import type { Db } from "../db/client.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import * as db from "../db/schema.ts";
import { agentUpdated } from "../engine/agent-print.ts";
import { type Harness, isCloud, type StartParams } from "../engine/harness.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { pollSource } from "../engine/kept-input.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { withoutCredentials } from "../harnesses/model.ts";
import { writeMemory } from "../memory/store.ts";
import { subscriptionKeysAad, vapidAad, vapidKeys } from "../push/keys.ts";
import { PushSender } from "../push/sender.ts";
import { shapeProblem } from "../plugins/definition-shape.ts";
import { buildPage } from "../pages/build.ts";
import { pinnedFiles } from "../plugins/runner-servers.ts";
import { hasPlaceholder } from "../plugins/components.ts";
import { followPlugins } from "../plugins/follow.ts";
import { fixtureRepo, installReviewed, lawFirm, lawFirmMarket, updatePlugin } from "../plugins/test-support.ts";
import { platformToolCaller } from "../platform/cloud.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { agentsWithTables } from "../platform/rights.ts";
import { removeRunContent } from "../retention/runs.ts";
import { ORGANIZATION_HEADER } from "../workspace/authorize.ts";
import { router } from "../rpc/router.ts";
import {
  approveAs,
  harnessIn,
  jobIdentity,
  ownerContext,
  pendingQuestion,
  personContext,
  runEnded,
  runnerWithClis,
  whenRun,
  setHeld,
} from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { confirmEnrollment } from "../runners/subscriptions.ts";
import { contentDigest } from "@dispand/runner-protocol/digest";
import { ofToolKey } from "../tools/cloud.ts";
import { headerAad, originOf, splitSecretUrl, toolMark, urlAad } from "../tools/store.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { receiveDelivery } from "../triggers/webhooks.ts";
import { type DoneWhen, INTERACTION, JOB, type TriggerConfig } from "../triggers/model.ts";
import { MEMORY, RAN_ON } from "../workspace/private-reads.ts";
import { memoryRateLimits } from "../connector/limits.ts";
import { memoryArchive } from "./entries.ts";
import {
  type ArchiveModel,
  HISTORY_KINDS,
  type HistoryKind,
  ID,
  INSTALL_KINDS,
  type InstallKind,
  type Kind,
  KINDS,
  recordsEntry,
  SETUP_KINDS,
  type SetupKind,
} from "./format.ts";
import type { HistoryModel, HistoryRecord } from "./history.ts";
import { inCode } from "./ids.ts";
import type { InstallModel, InstallRecord } from "./install.ts";
import { COUNTS, engineWritten, PRODUCT } from "./product.ts";
import { readArchive } from "./read.ts";
import type { SetupModel, SetupRecord } from "./setup.ts";
import { all, each } from "./test-support.ts";
import { type Model, writeArchive } from "./write.ts";

// What the product can store, the writer writes or repairs, and never refuses. Each test makes a workspace through the
// product's own procedures, drives it into a state people reach, and reads its archive back.

type Context = Awaited<ReturnType<typeof ownerContext>>;

/** Each id of the database, by its record's in the archive. */
type Numbered = {
  ids: Record<Kind, Map<string, string>>;
  number: <R extends { id: string }>(kind: Kind, rows: R[]) => R[];
};
type Names = ReturnType<typeof namesOf>;

/** How a database id is written: a record's, or `x1`, `x2`… for what the archive doesn't hold. */
function namesOf({ ids }: Numbered) {
  const gone = new Map<string, string>();
  const everywhere = new Map<string, string>();
  const find = (kinds: Kind[], id: string) => kinds.map((kind) => ids[kind].get(id)).find(Boolean);
  const named = (kinds: Kind | Kind[], id: string): string => {
    const found = find([kinds].flat(), id);
    if (found) return found;
    if (!gone.has(id)) gone.set(id, `x${gone.size + 1}`);
    return gone.get(id)!;
  };
  return {
    named,
    nameOrNull: (kinds: Kind | Kind[], id: string | null | undefined) => (id ? named(kinds, id) : null),
    /** The record's id; null once it is gone. */
    its: (kinds: Kind | Kind[], id: string | null | undefined) => (id ? (find([kinds].flat(), id) ?? null) : null),
    /** A text, or JSON as its text, with each id it holds of what is there as its mark. */
    text: (value: string) => {
      if (everywhere.size === 0) for (const held of Object.values(ids)) for (const [id, name] of held) everywhere.set(id, name);
      return value.replaceAll(/\b[a-z]+_[0-9A-Z]{26}\b/g, (id) => (everywhere.has(id) ? inCode(everywhere.get(id)!) : id));
    },
  };
}

const iso = (time: Date) => time.toISOString();
const when = (time: Date | null) => time && time.toISOString();

/** The rows whose ids the history gives, numbered in the order its records are written. */
async function numberHistory(at: Db, { number }: Numbered) {
  const rows = {
    deletedWorkflows: await at.select().from(db.workflows).where(isNotNull(db.workflows.archivedAt)).orderBy(asc(db.workflows.createdAt)),
    roots: await at.select().from(db.roots).orderBy(asc(db.roots.createdAt), asc(db.roots.id)),
    jobs: await at.select().from(db.runs).orderBy(asc(db.runs.createdAt), asc(db.runs.id)),
    steps: await at.select().from(db.stepRuns).orderBy(asc(db.stepRuns.id)),
    messages: await at.select().from(db.messages).orderBy(asc(db.messages.position)),
    artifacts: await at.select().from(db.artifacts).orderBy(asc(db.artifacts.createdAt)),
    queued: await at.select().from(db.chatQueue).orderBy(asc(db.chatQueue.position)),
    sessions: await at.select().from(db.cloudSessions).orderBy(asc(db.cloudSessions.createdAt)),
    spending: await at.select().from(db.spending).orderBy(asc(db.spending.id)),
    calls: await at.select().from(db.spendingCalls).orderBy(asc(db.spendingCalls.at)),
    endedBudgets: await at.select().from(db.spendingLimits).where(isNotNull(db.spendingLimits.endsAt)),
    questions: await at.select().from(db.questions).orderBy(asc(db.questions.createdAt), asc(db.questions.id)),
    proposals: await at.select().from(db.proposals).orderBy(asc(db.proposals.createdAt)),
    setupSteps: await at.select().from(db.setupSteps).orderBy(asc(db.setupSteps.position)),
    conflicts: await at.select().from(db.pluginConflicts).orderBy(asc(db.pluginConflicts.createdAt)),
    releaseNotes: await at.select().from(db.pluginReadings).orderBy(asc(db.pluginReadings.createdAt)),
    eventFires: await at.select().from(db.eventFires).orderBy(asc(db.eventFires.createdAt)),
    polls: await at.select().from(db.polls).orderBy(asc(db.polls.at)),
    notes: await at.select().from(db.notes).orderBy(asc(db.notes.createdAt), asc(db.notes.id)),
    audit: await at.select().from(db.audit).orderBy(asc(db.audit.at), asc(db.audit.id)),
    revisions: await at.select().from(db.memoryRevisions).orderBy(asc(db.memoryRevisions.createdAt)),
    ownPages: await at.select().from(db.pages).where(isNotNull(db.pages.ownerId)).orderBy(asc(db.pages.createdAt)),
    widgets: await at.select().from(db.widgets).orderBy(asc(db.widgets.createdAt)),
  } satisfies Partial<Record<HistoryKind, { id: string }[]>>;
  for (const [kind, held] of Object.entries(rows)) number(kind as HistoryKind, held as { id: string }[]);
  return rows;
}
type Rows = Awaited<ReturnType<typeof numberHistory>>;

/** The history. `defOf`: a definition with the archive's ids. */
async function historyOf(
  context: Context,
  rows: Rows,
  { ids }: Numbered,
  { named, nameOrNull, its, text }: Names,
  defOf: (def: (typeof db.workflowVersions.$inferSelect)["def"]) => HistoryRecord<"versions">["def"],
): Promise<HistoryModel> {
  const { db: at, secrets } = context;
  const tools = await at.select().from(db.tools);
  const json = (value: unknown) => text(JSON.stringify(value));
  const jsonOr = (value: unknown) => (value === null || value === undefined ? null : json(value));
  const values = (held: Record<string, string>) => Object.entries(held).map(([name, value]) => ({ name, value: text(value) }));
  const files = (held: db.MessageFile[] | null | undefined) =>
    (held ?? []).map((f) => ({ fileId: named("files", f.id), name: f.name, image: f.image ?? false }));
  const agents = (held: { agentId: string }[] | undefined) => held?.map((a) => named("agents", a.agentId)) ?? null;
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

  const pollSources = new Map((await at.select().from(db.triggers)).flatMap((t) => (t.config.kind === "poll" ? [[t.id, pollSource(t.config)] as const] : [])));
  const jobCheck = (d: DoneWhen | undefined): HistoryRecord<"jobs">["doneWhen"] =>
    d
      ? {
          wroteInId: nameOrNull("tables", d.wroteIn),
          rowMeets: d.rowMeets?.map(({ fieldId, op, value }) => ({ fieldId: its("fields", fieldId), op, value: value ?? null })) ?? null,
        }
      : null;
  const waits = (eventId: string) => ids.changes.has(eventId);
  const event = (id: string) => named(["events", "changes"], id);
  const job = (id: string) => named("jobs", id);
  const cause = (c: db.JobCause): HistoryRecord<"jobs">["cause"] => {
    if (c.kind === "event")
      return { kind: c.kind, eventId: event(c.eventId), jobId: nameOrNull("jobs", c.jobId), rootJobId: nameOrNull("jobs", c.rootJobId), depth: c.depth };
    if (c.kind === "poll" || c.kind === "webhook") return { ...c, triggerId: named("triggers", c.triggerId), itemId: named("items", c.itemId) };
    if (c.kind === "consult") return { ...c, questionId: named("questions", c.questionId), jobId: job(c.jobId) };
    if (c.kind === "stem" || c.kind === "notes") return { ...c, pluginId: named("plugins", c.pluginId) };
    if (c.kind === "page") return { ...c, pageId: named(["pages", "ownPages"], c.pageId) };
    return c;
  };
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
  const revisions = new Map((await at.select({ id: db.agents.id, revision: db.agents.revision }).from(db.agents)).map((a) => [a.id, a.revision]));
  const taken = (id: string | undefined) => nameOrNull(["messages", "questions"], id);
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
  /** A cloud session is resumed by its own id. */
  const resume = (id: string | null | undefined) =>
    !id ? null : ids.sessions.has(id) ? { cliSession: null, sessionId: named("sessions", id) } : { cliSession: id, sessionId: null };
  const harness = (h: Harness): HistoryRecord<"steps">["harness"] => ({
    ...{ harnessId: named("harnesses", h.id), kind: h.kind, model: h.model ?? null, effort: h.effort ?? null },
    ...(isCloud(h) ? { runnerId: null, permissionMode: null } : { runnerId: named("runners", h.runnerId), permissionMode: h.permissionMode }),
  });
  const holder = (h: { scope: db.BudgetScope; id?: string | undefined; period: db.BudgetPeriod }) => ({
    ...{ scope: h.scope, period: h.period },
    ...{ agentId: h.scope === "agent" ? nameOrNull("agents", h.id) : null, triggerId: h.scope === "trigger" ? nameOrNull("triggers", h.id) : null },
  });
  const lastBefore = (stepId: string, position: number) =>
    rows.messages.findLast((m) => m.stepRunId === stepId && m.role === "user" && m.position <= position)?.id;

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
    if (p.notice === "pluginScan") return { kind: p.kind, notice: p.notice, scan: p.scan, count: p.count, byId: nameOrNull("people", p.by) };
    return p;
  };
  const answer = (a: NonNullable<(typeof db.questions.$inferSelect)["answer"]>): HistoryRecord<"questions">["answer"] => {
    if (a.kind === "choice") return { kind: a.kind, answers: Object.entries(a.answers).map(([question, picked]) => ({ question, picked })) };
    if (a.kind === "permission") return { kind: a.kind, decision: a.decision, message: a.message ?? null, remember: a.remember ?? null };
    if (a.kind === "confirm-outputs") return { kind: a.kind, confirmed: a.confirmed, feedback: a.feedback ?? null };
    return a;
  };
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
    if (r.event === "steps-changed" || r.event === "session-ended") return { kind: r.event };
    if (r.event === "answer-may-have-run") return { kind: r.event, questionId: named("questions", r.questionId) };
    if ("toolId" in r) return { kind: r.event, toolId: named("tools", r.toolId), name: r.name };
    if ("harnessId" in r) return { kind: r.event, harnessId: named("harnesses", r.harnessId), name: r.name };
    return { kind: r.event, agentId: named("agents", r.agentId), name: r.name };
  };
  const actor = (a: db.EventActor): HistoryRecord<"events">["actor"] =>
    a.type === "user"
      ? { type: a.type, personId: named("people", a.userId) }
      : a.type === "job"
        ? { type: a.type, jobId: job(a.runId) }
        : { type: a.type, jobId: job(a.runId), stepId: named("steps", a.stepId) };

  const RESOURCE: Partial<Record<(typeof db.audit.$inferSelect)["resourceType"], Kind[]>> = {
    ...{ job: ["jobs"], root: ["roots"], question: ["questions"], consult: ["questions"], tool: ["tools"], skill: ["skills"], trigger: ["triggers"] },
    ...{ poll: ["polls", "triggers"], table: ["tables"], row: ["rows"], field: ["fields"], agent: ["agents"], harness: ["harnesses"], proposal: ["proposals"] },
    ...{ plugin: ["plugins"], marketplace: ["marketplaces"], memory: ["memories", "privateMemories"], artifact: ["artifacts"], page: ["pages", "ownPages"] },
    ...{ user: ["people"], workflow: ["workflows", "deletedWorkflows"], connector: ["connections"] },
  };
  const DETAIL: Record<string, Kind[]> = {
    ...{
      userId: ["people"],
      workspaceId: [],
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
    },
    ...{ rerunOfJobId: ["jobs"], noteId: ["notes"], attachmentId: ["files"] },
    ...{ elementId: ["agents", "tools", "triggers", "tables", "skills"], to: ["people"], from: ["people"] },
  };
  const builtIn = (id: string) => id === JOB || id === INTERACTION;

  let n = 0;
  const next = (prefix: string) => `${prefix}${++n}`;
  const current = new Map((await at.select().from(db.workflows)).map((w) => [w.id, w]));
  const versions = await at.select().from(db.workflowVersions).orderBy(asc(db.workflowVersions.createdAt));
  const memories = await at.select().from(db.memories);
  const consents = await at.select().from(db.artifactConsents);
  const parts = await at.select().from(db.messageParts).orderBy(asc(db.messageParts.id));
  const events = await at.select().from(db.events).orderBy(asc(db.events.createdAt), asc(db.events.id));
  const defs = new Map(versions.map((v) => [`${v.workflowId} ${v.version}`, v.def]));

  const model: { [K in HistoryKind]: HistoryRecord<K>[] } = {
    deletedWorkflows: rows.deletedWorkflows.map((w) => ({
      ...{ id: named("deletedWorkflows", w.id), ownerId: its("people", w.ownerId), name: w.name, version: w.currentVersion },
      ...{ createdAt: iso(w.createdAt), deletedAt: iso(w.archivedAt!) },
    })),
    versions: versions
      .filter((v) => current.get(v.workflowId)!.archivedAt !== null || v.version !== current.get(v.workflowId)!.currentVersion)
      .map((v) => ({
        ...{ id: next("v"), workflowId: its(["workflows", "deletedWorkflows"], v.workflowId)!, version: v.version, savedById: its("people", v.ownerId) },
        ...{ def: defOf(v.def), createdAt: iso(v.createdAt) },
      })),
    roots: rows.roots.map((r) => ({
      ...r,
      id: named("roots", r.id),
      ownerId: its("people", r.ownerId),
      jobId: nameOrNull("jobs", r.runId),
      createdAt: iso(r.createdAt),
    })),
    jobs: await Promise.all(
      rows.jobs.map(async (r) => ({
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
        ...{ cause: r.cause && cause(r.cause), trigger: firing(r.trigger) },
        ...{ trial: "trial" in r.trigger && !!r.trigger.trial, byOther: "byOther" in r.trigger && !!r.trigger.byOther },
        ...{ doneWhen: jobCheck(r.trigger.doneWhen), rerunOfId: its("jobs", r.rerunOf) },
        ...{ rootId: its("roots", r.rootId), status: r.status, error: r.error },
        ...{
          createdAt: iso(r.createdAt),
          finishedAt: when(r.finishedAt),
          failureSeenAt: when(r.failureAcknowledgedAt),
          failureSeenById: its("people", r.failureAcknowledgedBy),
        },
        ...{
          contentRemovedAt: when(r.contentRemovedAt),
          steeredAt: when(r.steeredAt),
          conversationId: its("jobs", r.conversationId),
          sharedAt: when(r.sharedAt),
        },
        shareVersion: r.shareVersion,
        managersOnly: r.managersOnly,
        agentChanged: r.agentPrint === null ? null : (await agentUpdated(at, r, r.def ?? defs.get(`${r.workflowId} ${r.version}`) ?? null)) !== null,
        ...{ setupWakeAt: when(r.setupWakeAt), setupPostponedAt: when(r.setupPostponedAt), planOverrideUntil: when(r.planOverrideUntil) },
      })),
    ),
    steps: rows.steps.map((s) => ({
      ...{
        id: named("steps", s.id),
        jobId: job(s.runId),
        nodeId: s.nodeId,
        iteration: s.iteration,
        status: s.status,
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
      ...{ startDeliveredAt: when(s.startDeliveredAt), lastActivityAt: when(s.lastActivityAt), idleSince: when(s.idleSince), resume: resume(s.cliSessionId) },
      shareVersion: s.shareVersion,
      resumeAfter: s.resumeAfterSession && { sessionId: named("sessions", s.resumeAfterSession.sessionId), ended: s.resumeAfterSession.ended },
      ...{ eventSeq: s.eventSeq, inputsNumbered: s.inputsNumbered, inputsReceived: s.inputsReceived, startInput: s.startInput, carryFrom: s.carryFrom },
      ...{
        outputs: s.outputs && values(s.outputs),
        error: s.error,
        startedAt: when(s.startedAt),
        finishedAt: when(s.finishedAt),
        harnessId: its("harnesses", s.harnessId),
      },
      matched: s.matched && { ...s.matched, harnessId: named("harnesses", s.matched.harnessId) },
      candidates: s.candidates?.map((c) => ({ ...c, harnessId: named("harnesses", c.harnessId), runnerId: nameOrNull("runners", c.runnerId) })) ?? null,
      ...{ working: s.working, turnStatus: s.turnStatus, turnId: s.turnId, interruptible: s.interruptible },
      interruptedAfter: s.interruptAfterPosition === null ? null : { messageId: its("messages", lastBefore(s.id, s.interruptAfterPosition)) },
      ...{ codexInputId: nameOrNull(["messages", "questions"], s.codexInputId), workerStartedForId: nameOrNull(["messages", "questions"], s.workerStartedFor) },
      ...{ queuedAt: when(s.queuedAt), queueClass: s.queueClass },
      pendingAction: s.pendingAction && {
        ...{ kind: s.pendingAction.kind, paused: s.pendingAction.paused ?? null, need: s.pendingAction.need ?? null, call: s.pendingAction.call ?? null },
        by: s.pendingAction.by ? { ...holder(s.pendingAction.by), name: s.pendingAction.by.name ?? null, never: !!s.pendingAction.by.never } : null,
        plan: s.pendingAction.plan ? { ...s.pendingAction.plan, runnerId: nameOrNull("runners", s.pendingAction.plan.runnerId) } : null,
      },
      placement:
        s.placement &&
        (s.placement.kind === "workspace"
          ? s.placement
          : { kind: s.placement.kind, enrollmentId: named("enrollments", s.placement.enrollmentId), personId: named("people", s.placement.actorId) }),
      nativePlugins: s.nativePlugins?.map((p) => ({ pluginId: named("plugins", p.pluginId), name: p.name })) ?? null,
      narrowed: s.narrowed?.map((p) => ({ server: p.name, unasked: p.unasked, denied: p.denied ?? null })) ?? null,
      tokens: { input: s.inputTokens, output: s.outputTokens, cacheRead: s.cacheReadTokens, cacheWrite: s.cacheWriteTokens },
    })),
    messages: rows.messages.map((m) => ({
      ...{ id: named("messages", m.id), jobId: job(m.runId), stepId: its("steps", m.stepRunId), authorId: its("people", m.ownerId), role: m.role },
      text: text(
        m.text +
          parts
            .filter((p) => p.messageId === m.id)
            .map((p) => p.text)
            .join(""),
      ),
      files: files(m.files),
      toolCall: m.toolCall && { callId: m.toolCall.toolCallId, turnId: m.toolCall.turnId, asked: text(m.toolCall.args.id) },
      shown: m.result && shown(m.result),
      args: m.args?.map((a) => ({ name: a.name, value: text(a.value), cut: a.cut ?? false })) ?? null,
      ...{
        createdAt: iso(m.createdAt),
        endedAt: when(m.endedAt),
        doneAt: when(m.doneAt),
        denied: m.denied,
        deliveredAt: when(m.deliveredAt),
        writtenAt: when(m.writtenAt),
        input: m.input,
        carriedIn: m.carriedIn,
      },
    })),
    artifacts: rows.artifacts.map((a) => ({
      ...{
        id: named("artifacts", a.id),
        jobId: job(a.runId),
        stepId: its("steps", a.stepRunId),
        messageId: named("messages", a.messageId),
        title: a.title,
        format: a.format,
      },
      ...{ code: text(a.code), replacesId: nameOrNull("artifacts", a.replaces), createdAt: iso(a.createdAt) },
      runsForIds: consents.filter((c) => c.artifactId === a.id).map((c) => named("people", c.userId)),
    })),
    reads: (await at.select().from(db.conversationReads)).map((r) => ({
      ...{ id: next("rd"), conversationId: job(r.conversationId) },
      source:
        r.source === MEMORY
          ? { kind: "memory" }
          : r.source === "before"
            ? { kind: "before" }
            : r.source.startsWith(RAN_ON)
              ? { kind: "ranOn", runnerId: named("runners", r.source.slice(RAN_ON.length)) }
              : { kind: "conversation", jobId: job(r.source) },
    })),
    queued: rows.queued.map((q) => ({
      ...{
        id: named("queued", q.id),
        authorId: its("people", q.ownerId),
        jobId: job(q.runId),
        stepId: named("steps", q.stepRunId),
        state: q.state,
        text: text(q.text),
      },
      ...{ skillId: nameOrNull("skills", q.skillId), files: files(q.files), error: q.error, steerTurn: q.steerTurn, messageId: its("messages", q.id) },
      ...{ acknowledgedAt: when(q.ackedAt), createdAt: iso(q.createdAt), updatedAt: iso(q.updatedAt) },
    })),
    sessions: rows.sessions.map((s) => ({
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
      ...{ reminded: s.reminded, seq: s.seq, lastEvent: jsonOr(s.lastEvent), createdAt: iso(s.createdAt) },
    })),
    transcript: rows.sessions.flatMap((s) =>
      s.items.map((item): HistoryRecord<"transcript"> => {
        const of = { id: next("ti"), sessionId: named("sessions", s.id) };
        if (item.role === "user") return { ...of, role: item.role, text: text(item.text), files: files(item.files), messageId: taken(item.id) };
        if (item.role === "tool") return { ...of, ...item, result: text(item.result) };
        const toolCalls = item.toolCalls.map((c) => ({ callId: c.id, name: c.name, args: json(c.args ?? null) }));
        // What the provider signed goes as it is.
        return { ...of, role: item.role, text: text(item.text), toolCalls, raw: item.raw === undefined ? null : JSON.stringify(item.raw) };
      }),
    ),
    spending: rows.spending.map((s) => ({
      ...{
        ...s,
        id: named("spending", s.id),
        agentId: nameOrNull("agents", s.agentId),
        triggerId: nameOrNull("triggers", s.triggerId),
        jobId: nameOrNull("jobs", s.runId),
      },
      ...{ periodStart: when(s.periodStart), periodEnd: when(s.periodEnd), reachedAt: when(s.reachedAt), toppedUpById: its("people", s.toppedUpBy) },
    })),
    calls: rows.calls.map((c) => ({
      ...{
        ...c,
        id: named("calls", c.id),
        at: iso(c.at),
        jobId: job(c.runId),
        stepId: named("steps", c.stepRunId),
        harnessId: nameOrNull("harnesses", c.harnessId),
      },
      ...{ agentId: nameOrNull("agents", c.agentId), triggerId: nameOrNull("triggers", c.triggerId), personId: its("people", c.userId) },
      enrollmentId: nameOrNull("enrollments", c.enrollmentId),
    })),
    endedBudgets: rows.endedBudgets.map((b) => ({
      ...{ id: named("endedBudgets", b.id), kind: b.kind, triggerId: named([], b.triggerId!), name: b.name, period: b.period, cents: b.amountCents },
      ...{ setById: its("people", b.setBy), endsAt: iso(b.endsAt!) },
    })),
    questions: rows.questions.map((q) => ({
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
        marked: tools.some(
          (t) => q.remember!.subject.kind === "tool" && t.id === q.remember!.subject.toolId && toolMark(secrets, { tool: t, mine: null }) === q.remember!.mark,
        ),
      },
      ...{ status: q.status, answer: q.answer && answer(q.answer), outcome: q.outcome, createdAt: iso(q.createdAt), answeredAt: when(q.answeredAt) },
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
        consumedAt: when(q.consumedAt),
        deliveredAt: when(q.deliveredAt),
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
      ...{ answerBy: when(q.answerBy), grantId: nameOrNull("personalGrants", q.grantId) },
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
    proposals: rows.proposals.map((p) => ({
      ...{ id: named("proposals", p.id), ownerId: its("people", p.ownerId), jobId: job(p.runId), agentId: named("agents", p.agentId) },
      items: p.items.map((i) => ({
        ...{ tool: i.tool, input: json(i.input), from: i.from ?? null, usedAt: i.usedAt ?? null, pending: !!i.pending, failed: !!i.failed },
        interrupted: !!i.interrupted,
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
        status: p.status,
        questionId: nameOrNull("questions", p.questionId),
      },
      ...{ createdAt: iso(p.createdAt), settledAt: when(p.settledAt) },
    })),
    setupSteps: rows.setupSteps.map((s) => ({
      ...{
        id: named("setupSteps", s.id),
        jobId: job(s.runId),
        title: s.title,
        note: s.note,
        instructions: s.instructions,
        otherwise: s.otherwise,
        required: s.required,
      },
      ...{ state: s.state, createdAt: iso(s.createdAt), changedAt: when(s.changedAt) },
      manager: s.manager && {
        ...{
          items: s.manager.items.map((i) => ({ tool: i.tool, input: json(i.input), current: i.current ?? null })),
          fromId: nameOrNull("proposals", s.manager.from),
          plugin: s.manager.plugin,
        },
        ...{ proposalId: nameOrNull("proposals", s.manager.proposalId), toId: nameOrNull("people", s.manager.to), stopped: !!s.manager.stopped },
      },
    })),
    conflicts: rows.conflicts.map((c) => {
      const of = {
        ...{ id: named("conflicts", c.id), ownerId: its("people", c.ownerId), pluginId: named("plugins", c.pluginId), field: c.field, status: c.status },
        ...{
          old: jsonOr(c.old),
          mine: jsonOr(c.mine),
          next: jsonOr(c.next),
          merged: jsonOr(c.merged),
          jobId: its("jobs", c.runId),
          createdAt: iso(c.createdAt),
        },
      };
      if (c.kind === "agent") return { ...of, kind: c.kind, agentId: named("agents", c.elementId) };
      if (c.kind === "tool") return { ...of, kind: c.kind, toolId: named("tools", c.elementId) };
      if (c.kind === "trigger") return { ...of, kind: c.kind, triggerId: named("triggers", c.elementId) };
      if (c.kind === "table") return { ...of, kind: c.kind, tableId: named("tables", c.elementId) };
      return { ...of, kind: c.kind, skillId: named("skills", c.elementId) };
    }),
    releaseNotes: rows.releaseNotes.map((r) => ({
      ...{ id: named("releaseNotes", r.id), pluginId: its("plugins", r.pluginId)!, sha: r.sha, version: r.version, jobId: its("jobs", r.runId) },
      ...{ status: r.status, reason: r.reason, noNotes: !!r.facts.noNotes, createdAt: iso(r.createdAt) },
      uses: r.facts.uses.map(({ use, ...u }) => ({
        ...{ element: text(u.element), kind: use.kind, user: text(use.id), name: use.name, ownerId: nameOrNull("people", use.ownerId) },
        ...{ via: u.via, edited: u.edited },
      })),
      changed: r.facts.changed.map(text),
      shown: r.facts.shown ? Object.entries(r.facts.shown).map(([key, digest]) => ({ text: text(key), digest })) : null,
    })),
    fires: [...(await at.select().from(db.triggerFires)), ...(await at.select().from(db.scheduleFires))].map((f) => ({
      ...{ id: next("fi"), ownerId: its("people", f.ownerId), triggerId: "triggerId" in f ? its("triggers", f.triggerId) : null },
      ...{ workflowId: "workflowId" in f ? its(["workflows", "deletedWorkflows"], f.workflowId) : null, scheduledFor: iso(f.scheduledFor) },
      ...{ status: f.status, jobId: its("jobs", f.runId), message: f.message, createdAt: iso(f.createdAt) },
    })),
    events: events
      .filter((e) => !waits(e.id))
      .map((e) => {
        const after = e.after as Record<string, string | null>;
        const cells = (held: Record<string, unknown>) =>
          Object.entries(held).map(([id, value]) => ({ fieldId: named("fields", id), value: JSON.parse(json(value)) as Cell }));
        return {
          ...{ id: named("events", e.id), ownerId: its("people", e.ownerId), operation: e.operation, actor: actor(e.actor), rootId: its("roots", e.rootId) },
          ...{ createdAt: iso(e.createdAt), processedAt: when(e.processedAt), contentRemovedAt: when(e.contentRemovedAt) },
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
    eventFires: rows.eventFires
      .filter((f) => f.status !== "deferred" || !waits(f.eventId))
      .map((f) => ({
        ...{
          id: named("eventFires", f.id),
          ownerId: its("people", f.ownerId),
          triggerId: named("triggers", f.triggerId),
          eventId: event(f.eventId),
          status: f.status,
        },
        ...{ jobId: its("jobs", f.runId), message: f.message, heldBy: f.heldBy && holder(f.heldBy), createdAt: iso(f.createdAt), startedAt: when(f.startedAt) },
      })),
    notes: rows.notes.map((n) => ({
      ...{ id: named("notes", n.id), jobId: job(n.runId), addresseeId: its("people", n.addresseeId)!, text: n.text },
      ...{ createdAt: iso(n.createdAt), readAt: when(n.readAt), emailedAt: when(n.emailedAt) },
    })),
    polls: rows.polls.map((p) => ({
      ...p,
      id: named("polls", p.id),
      ownerId: its("people", p.ownerId),
      triggerId: named("triggers", p.triggerId),
      at: iso(p.at),
    })),
    audit: rows.audit.map((a) => ({
      ...{
        id: named("audit", a.id),
        ownerId: its("people", a.ownerId),
        at: iso(a.at),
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
        Object.entries(a.details).map(([key, value]) => [key, DETAIL[key] && !builtIn(String(value)) ? named(DETAIL[key], String(value)) : value]),
      ),
    })),
    privateMemories: memories
      .filter((m) => m.scope === "person")
      .map((m) => ({
        ...{
          id: named("privateMemories", m.id),
          personId: named("people", m.personId!),
          agentId: named("agents", m.agentId!),
          ownerId: its("people", m.ownerId),
        },
        ...{ path: m.path, name: m.name, description: m.description, type: m.type, body: m.body },
        writtenBy: m.author.type === "agent" ? { agentId: its("agents", m.author.agentId), configure: m.author.configure } : null,
        ...{ acceptedAt: when(m.acceptedAt), removedAt: when(m.removedAt), updatedAt: iso(m.updatedAt) },
      })),
    revisions: rows.revisions.map((r) => ({
      ...{
        id: named("revisions", r.id),
        memoryId: named(["memories", "privateMemories"], r.memoryId),
        revision: r.revision,
        removed: r.removed,
        createdAt: iso(r.createdAt),
      },
      ...{ path: r.path, name: r.name, description: r.description, type: r.type, body: r.body },
      author:
        r.author.type === "user"
          ? r.author
          : { type: "agent", agentId: named("agents", r.author.agentId), jobId: job(r.author.runId), configure: r.author.configure },
    })),
    ownPages: rows.ownPages.map((p) => ({ id: named("ownPages", p.id), ownerId: named("people", p.ownerId!), title: p.title, createdAt: iso(p.createdAt) })),
    widgets: rows.widgets.map((w): HistoryRecord<"widgets"> => {
      const of = { id: named("widgets", w.id), pageId: named("ownPages", w.pageId), title: w.title, layout: w.layout, createdAt: iso(w.createdAt) };
      if (w.type === "workflow-form") return { ...of, type: w.type, workflowId: named(["workflows", "deletedWorkflows"], w.workflowId!) };
      if (w.type === "trigger-form") return { ...of, type: w.type, triggerId: named("triggers", w.triggerId!) };
      // A field that is gone is given by an id no field has: the writer leaves it out.
      const field = (id: string) => ids.fields.get(id) ?? `f${ids.fields.size + 1}`;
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
    pins: (await at.select().from(db.pagePins)).map((p) => ({
      ...{ id: next("pi"), pageId: named(["pages", "ownPages"], p.pageId), personId: named("people", p.userId), createdAt: iso(p.createdAt) },
    })),
  };
  return Object.fromEntries(Object.entries(model).map(([kind, records]) => [kind, each(records as unknown[])])) as unknown as HistoryModel;
}

/** What the install holds for the workspace: its rows, numbered before anything names them. */
async function numberInstall(at: Db, { number }: Numbered) {
  return {
    accounts: number("accounts", await at.select().from(db.account)),
    organizations: number("organizations", await at.select().from(db.organizations)),
    enrollments: number("enrollments", await at.select().from(db.subscriptionEnrollments)),
    personalGrants: number("personalGrants", await at.select().from(db.personalGrants)),
    planCaps: await at.select().from(db.subscriptionPlanCaps),
    clients: number("clients", await at.select().from(db.oauthClient)),
    resources: number("resources", await at.select().from(db.oauthResource)),
    clientResources: number("clientResources", await at.select().from(db.oauthClientResource)),
    connections: number("connections", await at.select().from(db.connectorGrants)),
    refreshTokens: number("refreshTokens", await at.select().from(db.oauthRefreshToken)),
    accessTokens: number("accessTokens", await at.select().from(db.oauthAccessToken)),
    consents: number("consents", await at.select().from(db.oauthConsent)),
    assertions: number("assertions", await at.select().from(db.oauthClientAssertion)),
    pushKeys: number("pushKeys", await at.select().from(db.pushKeys)),
    pushSubscriptions: number("pushSubscriptions", await at.select().from(db.pushSubscriptions)),
  };
}

const capsOf = (held: Record<string, number> = {}) => Object.entries(held).map(([window, percent]) => ({ window, percent }));

async function installOf(
  { db: at, secrets }: Context,
  rows: Awaited<ReturnType<typeof numberInstall>>,
  { named, nameOrNull, its }: Names,
): Promise<InstallModel> {
  const person = (id: string) => named("people", id);
  const client = (clientId: string) => named("clients", rows.clients.find((c) => c.clientId === clientId)?.id ?? clientId);
  const json = (value: unknown) => (value === null || value === undefined ? null : JSON.stringify(value));
  const limits = await at.select().from(db.subscriptionLimits);
  const issued = (t: (typeof rows.refreshTokens)[number] | (typeof rows.accessTokens)[number]) => ({
    ...{ clientId: client(t.clientId), connectionId: nameOrNull("connections", t.referenceId), inSession: t.sessionId !== null, code: t.authorizationCodeId },
    ...{ resources: t.resources, requestedUserInfoClaims: t.requestedUserInfoClaims, scopes: t.scopes, confirmation: json(t.confirmation) },
    ...{ expiresAt: when(t.expiresAt), createdAt: when(t.createdAt), revoked: when(t.revoked) },
  });
  const model: { [K in InstallKind]: InstallRecord<K>[] } = {
    accounts: rows.accounts.map((a) => ({
      ...{ ...a, id: named("accounts", a.id), personId: person(a.userId), accountId: a.accountId === a.userId ? null : a.accountId },
      ...{ createdAt: iso(a.createdAt), updatedAt: iso(a.updatedAt) },
      twoFactor: null,
    })),
    organizations: rows.organizations.map((o) => ({ ...o, id: named("organizations", o.id) })),
    enrollments: rows.enrollments.map((e) => {
      const held = limits.find((l) => l.enrollmentId === e.id);
      const windows = held?.limits.windows.map((w) => ({ ...w, resetsAt: w.resetsAt ?? null, model: w.model ?? null, reportedAt: w.reportedAt ?? null })) ?? [];
      return {
        ...{
          ...e,
          id: named("enrollments", e.id),
          enrolledAs: e.id,
          runnerId: named("runners", e.runnerId),
          personId: person(e.userId),
          createdAt: iso(e.createdAt),
        },
        limits: held ? { windows, reached: held.limits.reached, reportedAt: iso(held.reportedAt) } : null,
      };
    }),
    personalGrants: rows.personalGrants.map((g) => ({
      ...{ id: named("personalGrants", g.id), stepId: named("steps", g.stepRunId), runnerId: named("runners", g.runnerId) },
      ...{ enrollmentId: named("enrollments", g.enrollmentId), personId: person(g.actorId), expiresAt: iso(g.expiresAt), createdAt: iso(g.createdAt) },
    })),
    planCaps: rows.planCaps.map((c, i) => ({
      ...{ id: `pc${i + 1}`, personId: person(c.userId), harness: c.harness, caps: capsOf(c.caps), updatedAt: iso(c.updatedAt) },
    })),
    clients: rows.clients.map(({ clientId, clientSecret, clientDiscoveryId, ...c }) => ({
      ...{ ...c, id: named("clients", c.id), identifier: clientId, secret: clientSecret, discoveryId: clientDiscoveryId, personId: its("people", c.userId) },
      ...{ createdAt: when(c.createdAt), updatedAt: when(c.updatedAt), metadata: json(c.metadata) },
    })),
    resources: rows.resources.map((r) => ({
      ...{ ...r, id: named("resources", r.id), customClaims: json(r.customClaims), metadata: json(r.metadata) },
      ...{ createdAt: when(r.createdAt), updatedAt: when(r.updatedAt) },
    })),
    clientResources: rows.clientResources.map((r) => ({
      ...{ id: named("clientResources", r.id), clientId: client(r.clientId), metadata: json(r.metadata), createdAt: when(r.createdAt) },
      resourceId: named("resources", rows.resources.find((of) => of.identifier === r.resourceId)!.id),
    })),
    connections: rows.connections.map((c) => ({
      ...{ id: named("connections", c.id), personId: person(c.userId), clientId: client(c.clientId), label: c.label },
      ...{ createdAt: iso(c.createdAt), endedAt: when(c.endedAt), endReason: c.endReason },
    })),
    refreshTokens: rows.refreshTokens.map((t) => ({
      ...{ ...issued(t), id: named("refreshTokens", t.id), hash: t.token!, personId: person(t.userId) },
      ...{ rotatedAt: when(t.rotatedAt), rotationReplayExpiresAt: when(t.rotationReplayExpiresAt), authTime: when(t.authTime) },
    })),
    accessTokens: rows.accessTokens.map((t) => ({
      ...{ ...issued(t), id: named("accessTokens", t.id), hash: t.token, personId: its("people", t.userId) },
      refreshTokenId: its("refreshTokens", t.refreshId),
    })),
    consents: rows.consents.map((c) => ({
      ...{ ...c, id: named("consents", c.id), clientId: client(c.clientId), personId: its("people", c.userId) },
      ...{ connectionId: nameOrNull("connections", c.referenceId), createdAt: when(c.createdAt), updatedAt: when(c.updatedAt) },
    })),
    assertions: rows.assertions.map((a) => ({ id: named("assertions", a.id), digest: a.id, expiresAt: iso(a.expiresAt) })),
    pushKeys: rows.pushKeys.map((k) => ({
      ...{ id: named("pushKeys", k.id), publicKey: k.publicKey, privateKey: secrets.open(k.privateKey, vapidAad), createdAt: iso(k.createdAt) },
    })),
    pushSubscriptions: rows.pushSubscriptions.map((s) => ({
      ...{ ...s, id: named("pushSubscriptions", s.id), personId: person(s.ownerId), createdAt: iso(s.createdAt) },
      keys: JSON.parse(secrets.open(s.keys, subscriptionKeysAad(s.endpoint))) as { p256dh: string; auth: string },
    })),
    pushDeliveries: [
      ...(await at.select().from(db.pushDeliveries)).map((d) => ({ ...d, aboutId: named("questions", d.questionId) })),
      ...(await at.select().from(db.pushFailureDeliveries)).map((d) => ({ ...d, aboutId: named("jobs", d.runId) })),
      ...(await at.select().from(db.notePushDeliveries)).map((d) => ({ ...d, aboutId: named("notes", d.noteId) })),
    ].map((d, i) => ({ id: `pd${i + 1}`, aboutId: d.aboutId, subscriptionId: named("pushSubscriptions", d.subscriptionId), sentAt: iso(d.sentAt) })),
    notificationSettings: (await at.select().from(db.notificationSettings)).map((s, i) => ({
      ...{ ...s, id: `ns${i + 1}`, personId: person(s.userId), emailOnAt: when(s.emailOnAt), updatedAt: iso(s.updatedAt) },
    })),
    emailSends: (await at.select().from(db.emailSends)).map((s, i) => ({ id: `es${i + 1}`, personId: person(s.userId), sentAt: iso(s.sentAt) })),
    emailDeliveries: [
      ...(await at.select().from(db.emailDeliveries)).map((d) => ({ ...d, aboutId: named("questions", d.questionId) })),
      ...(await at.select().from(db.emailFailureDeliveries)).map((d) => ({ ...d, aboutId: named("jobs", d.runId) })),
    ].map((d, i) => ({ id: `ed${i + 1}`, aboutId: d.aboutId, personId: person(d.userId), sentAt: iso(d.sentAt) })),
  };
  return Object.fromEntries(Object.entries(model).map(([kind, records]) => [kind, each(records as unknown[])])) as unknown as InstallModel;
}

/**
 * The workspace as an export gives it to the writer: every row where `TABLES` puts it, each id as the archive's. What a
 * record names that is gone is null, or left out of its list; cells are given as they are stored.
 */
async function modelOf(context: Context) {
  const { db: at, secrets } = context;
  const numbered = {} as Record<Kind, Map<string, string>>;
  for (const kind of KINDS) numbered[kind] = new Map();
  /** Gives each its id in the archive, by its id in the database. */
  const number = <R extends { id: string }>(kind: Kind, rows: R[]) => {
    const prefix = /^\^([a-z]+)/.exec(ID[kind].source)![1]!;
    for (const { id } of rows) numbered[kind].set(id, `${prefix}${numbered[kind].size + 1}`);
    return rows;
  };
  const its = (kind: Kind, id: string) => numbered[kind].get(id)!;
  const to = (kind: Kind, id: string | null | undefined) => (id ? (numbered[kind].get(id) ?? null) : null);
  const those = (kind: Kind, ids: Iterable<string>) => [...ids].flatMap((id) => numbered[kind].get(id) ?? []);
  const iso = (time: Date | null) => time && time.toISOString();

  const numbering = { ids: numbered, number };
  const people = number("people", await at.select().from(db.user));
  const members = await at.select().from(db.workspaceMembers);
  const tables = number("tables", await at.select().from(db.tables).orderBy(asc(db.tables.createdAt), asc(db.tables.id)));
  const fields = number("fields", await at.select().from(db.fields).orderBy(asc(db.fields.tableId), asc(db.fields.position)));
  const rows = number("rows", await at.select().from(db.rows).orderBy(asc(db.rows.createdAt), asc(db.rows.id)));
  const attachments = number("files", await at.select().from(db.attachments));
  const runners = number("runners", await at.select().from(db.runners));
  const harnesses = number("harnesses", await at.select().from(db.harnesses));
  const marketplaces = number("marketplaces", await at.select().from(db.marketplaces));
  const plugins = number("plugins", await at.select().from(db.plugins));
  const tools = number("tools", await at.select().from(db.tools));
  const packages = number("skills", await at.select().from(db.skillPackages));
  const agents = number("agents", await agentsWithTables(at));
  const triggers = number("triggers", await at.select().from(db.triggers));
  const late = await at
    .select({ delivery: db.heldDeliveries, ownerId: db.triggers.ownerId })
    .from(db.heldDeliveries)
    .innerJoin(db.triggers, eq(db.triggers.id, db.heldDeliveries.triggerId))
    .orderBy(asc(db.heldDeliveries.receivedAt));
  const items = number("items", [
    ...(await at.select().from(db.pollItems)),
    ...late.map(({ delivery: { id, triggerId, itemId, content, receivedAt }, ownerId }): typeof db.pollItems.$inferSelect => ({
      ...{ id, ownerId, triggerId, itemId, content, firstSeen: receivedAt, status: "deferred" },
      ...{ runId: null, message: null, heldBy: null, startedAt: null, contentRemovedAt: null },
    })),
  ]);
  const fires = await at.select().from(db.eventFires).where(eq(db.eventFires.status, "deferred"));
  const waiting = (event: typeof db.events.$inferSelect) =>
    event.tableId !== JOB && (!event.processedAt || fires.some((f) => f.eventId === event.id)) && numbered.tables.has(event.tableId);
  const changes = number("changes", (await at.select().from(db.events).orderBy(asc(db.events.createdAt))).filter(waiting));
  const workflows = number("workflows", await at.select().from(db.workflows).where(isNull(db.workflows.archivedAt)).orderBy(asc(db.workflows.createdAt)));
  const versions = await at.select().from(db.workflowVersions);
  const schedules = await at.select().from(db.schedules);
  const pages = number("pages", await at.select().from(db.pages).where(isNull(db.pages.ownerId)));
  const approvals = await at.select().from(db.pageVersions).orderBy(asc(db.pageVersions.version));
  const budgets = number("budgets", await at.select().from(db.spendingLimits).where(isNull(db.spendingLimits.endsAt)));
  const memories = number(
    "memories",
    (await at.select().from(db.memories)).filter((m) => m.scope !== "person"),
  );
  number(
    "events",
    (await at.select().from(db.events)).filter((e) => !waiting(e)),
  );
  number(
    "privateMemories",
    (await at.select().from(db.memories)).filter((m) => m.scope === "person"),
  );
  const past = await numberHistory(at, numbering);
  const held = await numberInstall(at, numbering);
  const inOrganization = await at.select().from(db.organizationMembers);
  const names = namesOf(numbering);

  const made: ArchiveModel["files"] = [];
  const file = (name: string, content: Uint8Array) => {
    const id = `a${numbered.files.size + made.length + 1}`;
    made.push({ id, ownerId: null, jobId: null, name, mediaType: "application/octet-stream", size: content.length, bytes: each([content]) });
    return id;
  };
  const packaged = (files: { path: string; content: Uint8Array }[]) =>
    files.map(({ path, content }) => ({ path, fileId: file(path.split("/").at(-1)!, content) }));
  const cells = (values: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(values).map(([id, cell]) => {
        const field = fields.find((f) => f.id === id);
        const named = (kind: Kind, value: unknown) => numbered[kind].get(String(value)) ?? value;
        const value =
          field?.type === "reference" ? named("rows", cell) : field?.type === "attachment" && Array.isArray(cell) ? cell.map((f) => named("files", f)) : cell;
        return [to("fields", id) ?? id, value];
      }),
    ) as ArchiveModel["rows"] extends AsyncIterable<{ cells: infer C }> ? C : never;
  const conditionsOf = (conditions: DoneWhen["rowMeets"]) =>
    conditions?.map(({ fieldId, op, value }) => ({ fieldId: to("fields", fieldId), op, value: value ?? null })) ?? null;
  const configOf = (config: TriggerConfig): SetupRecord<"triggers">["config"] => {
    if (config.kind === "poll")
      return { ...config, toolId: to("tools", config.toolId), arguments: JSON.stringify(config.arguments), continuation: config.continuation ?? null };
    if (config.kind !== "primitive") return config;
    if (config.tableId === JOB) return { kind: "job", operations: config.operations as never };
    const watched = config.fields?.map((id) => to("fields", id) ?? `f${numbered.fields.size + 1}`) ?? null;
    const conditions = conditionsOf(config.conditions);
    return { kind: "primitive", tableId: to("tables", config.tableId), operations: config.operations as never, fieldIds: watched, conditions };
  };
  const checkOf = (check: DoneWhen | null) =>
    check && { wroteIn: check.wroteIn === undefined ? null : { tableId: to("tables", check.wroteIn) }, rowMeets: conditionsOf(check.rowMeets) };
  /** What an element of a plugin keeps of it, its values as `read` gives them. */
  const kept = (
    row: { pluginId: string | null; pluginComponent: string | null; upstream: Record<string, unknown> | null; overridden: string[] },
    read: Record<string, (value: never) => unknown> = {},
  ) =>
    row.pluginId === null
      ? null
      : ({
          pluginId: its("plugins", row.pluginId),
          component: row.pluginComponent,
          upstream: row.upstream && Object.fromEntries(Object.entries(row.upstream).map(([key, value]) => [key, read[key]?.(value as never) ?? value])),
          overridden: row.overridden,
        } as never);
  /** A definition, the ids of its steps each where a step of its type has one. */
  const definition = (def: (typeof versions)[number]["def"]): SetupRecord<"workflows">["def"] => {
    const gone = `f${numbered.fields.size + 1}`;
    const step = (s: (typeof def)["steps"][number]) => ({
      ...s,
      ...("agentId" in s ? { agentId: to("agents", s.agentId) } : {}),
      ...("toolId" in s ? { toolId: to("tools", s.toolId) } : {}),
      ...("tableId" in s ? { tableId: to("tables", s.tableId) } : {}),
      ...(s.type === "data" && "inputs" in s ? { inputs: s.inputs.map((i) => ({ ...i, fieldId: to("fields", i.fieldId) ?? gone })) } : {}),
      ...("filters" in s ? { filters: s.filters.map((f) => ({ ...f, fieldId: to("fields", f.fieldId) ?? gone })) } : {}),
    });
    const { trigger } = def;
    const field = "agentId" in trigger.field ? { ...trigger.field, agentId: to("agents", trigger.field.agentId) } : trigger.field;
    return { ...def, trigger: { ...trigger, field }, steps: def.steps.map(step) } as never;
  };
  const scope = (tables: "all" | string[]) => (tables === "all" ? tables : those("tables", tables));

  /** Where the approved native files are read again; the files themselves once a Job's update moved the plugin from there. */
  const nativeOf = async (p: (typeof plugins)[number], sha: string) =>
    sha === p.sha ? { url: p.url, root: p.nativeRoot, files: [] } : { url: null, root: null, files: packaged(await pinnedFiles(at, p.id)) };

  const setup: Omit<SetupModel, "items" | "changes" | "secrets"> = {
    people: people.map((p) => ({
      ...{ id: its("people", p.id), name: p.name, email: p.email, description: p.description },
      role: members.find((m) => m.userId === p.id)?.role ?? "manager",
      organizationRole: inOrganization.find((m) => m.userId === p.id)?.role ?? null,
      ...{ emailVerified: p.emailVerified, image: p.image, language: p.language as "en" | "fr" | null, lastHere: p.lastWorkspaceId === context.workspaceId },
      archived: p.archivedAt && { at: p.archivedAt.toISOString(), here: p.archivedBy === context.organizationId },
      ...{ createdAt: p.createdAt.toISOString(), updatedAt: p.updatedAt.toISOString() },
    })),
    invitations: [],
    runners: runners.map((r) => ({
      ...{ id: its("runners", r.id), ownerId: to("people", r.ownerId), name: r.name, lastSeq: r.lastSeq },
      ...{ createdAt: r.createdAt.toISOString(), revokedAt: iso(r.revokedAt) },
      planCaps: { "claude-code": capsOf(r.planCaps["claude-code"]), codex: capsOf(r.planCaps.codex) },
    })),
    harnesses: harnesses.map(
      (h) =>
        ({
          ...{ ...h, id: its("harnesses", h.id), ownerId: to("people", h.ownerId), runnerId: to("runners", h.runnerId) },
          ...{ baseUrl: h.baseUrl && withoutCredentials(h.baseUrl), systemPrompt: h.systemPrompt ?? "", addressChangedAt: iso(h.addressChangedAt) },
        }) as never,
    ),
    marketplaces: marketplaces.map((m) => ({ ...m, id: its("marketplaces", m.id), ownerId: to("people", m.ownerId) })),
    plugins: await Promise.all(
      plugins.map(async (p) => {
        const list = (kind: "table" | "field" | "agent" | "trigger" | "tool") =>
          those(`${kind}s`, p.created[kind] ?? []).map((id) => ({ [`${kind}Id`]: id, from: null }) as never);
        const common = {
          ...{ id: its("plugins", p.id), ownerId: to("people", p.ownerId), name: p.name, description: p.description },
          created: { tables: list("table"), fields: list("field"), agents: list("agent"), triggers: list("trigger"), tools: list("tool") },
        };
        if (p.source === "generated") return { ...common, source: "generated" as const, drafts: p.definitions.agents };
        const entry = marketplaces.find((m) => m.id === p.marketplaceId)!.entries.find((e) => e.name === p.entryName);
        const { skills, manifest } = entry ?? {};
        return {
          ...{ ...common, source: "git" as const, marketplaceId: its("marketplaces", p.marketplaceId!), entryName: p.entryName!, url: p.url!, sha: p.sha! },
          ...{ community: p.community, version: p.version, root: p.nativeRoot, contentDigest: p.contentDigest, autoUpdateById: to("people", p.autoUpdateBy) },
          updatedAt: p.updatedAt.toISOString(),
          entry: skills || manifest ? { ...(skills ? { skills } : {}), ...(manifest ? { manifest: JSON.stringify(manifest) } : {}) } : null,
          native:
            p.nativeSha && p.nativeDigest
              ? { sha: p.nativeSha, digest: p.nativeDigest, scanDigest: p.nativeScanDigest, ...(await nativeOf(p, p.nativeSha)) }
              : null,
        };
      }),
    ),
    pluginTables: tables
      .filter((t) => t.pluginId !== null)
      .map((t, i) => ({
        ...{ id: `pt${i + 1}`, pluginId: its("plugins", t.pluginId!), tableId: its("tables", t.id), component: t.pluginComponent, definition: t.definition },
        fields: fields.filter((f) => f.tableId === t.id && f.pluginField).map((f) => ({ fieldId: its("fields", f.id), name: f.pluginField! })),
      })),
    tools: tools.map(
      (t) =>
        ({
          ...{ ...t, id: its("tools", t.id), ownerId: to("people", t.ownerId), runnerId: to("runners", t.runnerId), catalog: t.catalogId },
          actions: t.actions.map(({ inputSchema, ...action }) => ({ ...action, inputSchema: JSON.stringify(inputSchema) })),
          ...{ refreshedAt: iso(t.refreshedAt), signedInAt: iso(t.signedInAt), signedInById: to("people", t.signedInBy), plugin: kept(t) },
          connectedById: to("people", t.connectedBy),
        }) as never,
    ),
    skills: await Promise.all(
      packages.map(async (s) => ({
        ...{ ...s, id: its("skills", s.id), ownerId: to("people", s.ownerId), pluginId: to("plugins", s.pluginId) },
        requiredToolIds: those(
          "tools",
          (await at.select().from(db.skillPackageTools).where(eq(db.skillPackageTools.packageId, s.id))).map((r) => r.toolId),
        ),
        files: s.builtIn ? [] : packaged(await at.select().from(db.skillFiles).where(eq(db.skillFiles.packageId, s.id))),
        upstream: packaged(await at.select().from(db.skillFileUpstream).where(eq(db.skillFileUpstream.packageId, s.id))),
      })),
    ),
    agents: await Promise.all(
      agents.map(async (a) => {
        const of = eq(db.agentSkills.agentId, a.id);
        return {
          ...{ ...a, id: its("agents", a.id), ownerId: to("people", a.ownerId), harnessId: its("harnesses", a.harnessId), dataTables: scope(a.dataTables) },
          skillPackageIds: those(
            "skills",
            (await at.select().from(db.agentSkills).where(of)).map((r) => r.packageId),
          ),
          toolIds: those(
            "tools",
            (await at.select().from(db.agentTools).where(eq(db.agentTools.agentId, a.id))).map((r) => r.toolId),
          ),
          consults: those(
            "agents",
            (await at.select().from(db.agentConsults).where(eq(db.agentConsults.agentId, a.id))).map((r) => r.consultedId),
          ),
          escalations: [],
          nativePluginIds: those(
            "plugins",
            (await at.select().from(db.agentNativePlugins).where(eq(db.agentNativePlugins.agentId, a.id))).map((r) => r.pluginId),
          ),
          modelRule: null,
          plugin: kept(a, {
            dataTables: scope,
            skillPackageIds: (ids: string[]) => those("skills", ids),
            toolIds: (ids: string[]) => those("tools", ids),
            consults: (list: { agentId: string }[]) =>
              those(
                "agents",
                list.map((c) => c.agentId),
              ),
          }),
        };
      }),
    ),
    triggers: triggers.map((t) => ({
      ...{ ...t, id: its("triggers", t.id), ownerId: to("people", t.ownerId), agentId: its("agents", t.agentId), changedById: to("people", t.changedBy) },
      ...{ config: configOf(t.config), doneWhen: checkOf(t.doneWhen), plugin: kept(t, { config: configOf, doneWhen: checkOf }) },
      ...{ nextFireAt: iso(t.nextFireAt), lastCheckedAt: iso(t.lastCheckedAt), webhookUrlAt: iso(t.webhookUrlAt), pollCursor: null },
      ...{ createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString() },
    })),
    workflows: workflows.map((w) => {
      const { def, ownerId } = versions.find((v) => v.workflowId === w.id && v.version === w.currentVersion)!;
      const schedule = schedules.find((s) => s.workflowId === w.id);
      return {
        ...{ id: its("workflows", w.id), ownerId: to("people", w.ownerId), name: w.name, version: w.currentVersion, savedById: to("people", ownerId) },
        def: definition(def),
        schedule: schedule
          ? {
              ...{ ownerId: to("people", schedule.ownerId), enabled: schedule.enabled, workspaceKey: schedule.workspaceKey },
              ...{ nextFireAt: schedule.nextFireAt.toISOString(), lastCheckedAt: schedule.lastCheckedAt.toISOString() },
            }
          : null,
      };
    }),
    pages: pages.map((p) => ({
      ...{ id: its("pages", p.id), title: p.title, createdAt: p.createdAt.toISOString() },
      approvals: approvals
        .filter((v) => v.pageId === p.id)
        .map((v) => ({
          version: v.version,
          code: v.code.replaceAll(/\b(?:tbl|fld|row)_\w+/g, (id) => {
            const named = to("tables", id) ?? to("fields", id) ?? to("rows", id);
            return named ? inCode(named) : id;
          }),
          powers: Object.fromEntries(Object.entries(v.powers).map(([power, on]) => [power, Array.isArray(on) ? those("tables", on) : on])),
          ...{ agentId: to("agents", v.agentId), approvedById: to("people", v.approvedBy), approvedAt: v.createdAt.toISOString() },
        })),
    })),
    memories: memories.map((m) => ({
      ...{ ...m, id: its("memories", m.id), ownerId: to("people", m.ownerId), tableId: to("tables", m.tableId), agentId: to("agents", m.agentId) },
      writtenBy: m.author.type === "agent" ? { agentId: to("agents", m.author.agentId), configure: m.author.configure } : null,
      ...{ acceptedAt: iso(m.acceptedAt), removedAt: iso(m.removedAt), updatedAt: m.updatedAt.toISOString() },
    })),
    settings: [],
    budgets: budgets.map((b) => ({
      ...{ id: its("budgets", b.id), kind: b.kind, period: b.period, cents: b.amountCents, setById: to("people", b.setBy) },
      ...{ agentId: to("agents", b.agentId), triggerId: to("triggers", b.triggerId) },
    })),
    prices: [],
    decisions: [],
  };
  let secret = 0;
  const secretsOf: SetupModel["secrets"] = [
    ...runners.flatMap((r) =>
      r.tokenHash ? [{ id: `s${++secret}`, runnerId: its("runners", r.id), field: "runnerTokenHash" as const, value: r.tokenHash }] : [],
    ),
    ...harnesses.flatMap((h) =>
      h.baseUrl && h.baseUrl !== withoutCredentials(h.baseUrl)
        ? [{ id: `s${++secret}`, harnessId: its("harnesses", h.id), field: "baseUrl" as const, value: h.baseUrl }]
        : [],
    ),
    ...tools.flatMap((t) => {
      const url = t.urlSealed
        ? (JSON.parse(secrets.open(t.urlSealed, urlAad(t.id))) as { url: string; secrets: string[] })
        : t.url && splitSecretUrl(t.url).secretUrl;
      return [
        ...(url ? [{ id: `s${++secret}`, toolId: its("tools", t.id), field: "url" as const, value: url }] : []),
        ...Object.entries(t.headersSealed).map(([name, sealed]) => ({
          ...{ id: `s${++secret}`, toolId: its("tools", t.id), field: "header" as const, name, origin: originOf(t.url!) },
          value: secrets.open(sealed, headerAad(t.id, name, t.url!)),
        })),
      ];
    }),
  ];
  const files = await Promise.all(
    attachments.map(async (a) => {
      const bytes = (await context.files.read(a.ownerId, a.id))!;
      const mediaType = detectImage(bytes) ?? ("application/octet-stream" as const);
      return {
        id: its("files", a.id),
        ownerId: to("people", a.ownerId),
        jobId: to("jobs", a.jobId),
        name: a.name,
        mediaType,
        size: a.size,
        bytes: each([bytes]),
      };
    }),
  );
  const model: Model = {
    ...(await historyOf(context, past, numbering, names, definition)),
    ...(await installOf(context, held, names)),
    ...{ ...setup, secrets: secretsOf, workspace: "Acme", address: context.auth.options.baseURL },
    tables: tables.map((t) => ({ ...t, id: its("tables", t.id), ownerId: to("people", t.ownerId), parentFieldId: to("fields", t.parentFieldId) })),
    fields: fields.map((f) => ({
      ...{ ...f, id: its("fields", f.id), ownerId: to("people", f.ownerId) },
      ...{ tableId: its("tables", f.tableId), referencesTableId: to("tables", f.referencesTableId) },
    })),
    rows: each(
      rows.map((r) => ({
        ...{ id: its("rows", r.id), tableId: its("tables", r.tableId), ownerId: to("people", r.ownerId), cells: cells(r.values) },
        ...{ createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(), version: r.version },
      })),
    ),
    files: [...files, ...made],
    items: each(
      items.map((i) => ({
        ...{ ...i, id: its("items", i.id), triggerId: its("triggers", i.triggerId), key: i.itemId, jobId: to("jobs", i.runId) },
        ...{ firstSeen: i.firstSeen.toISOString(), startedAt: iso(i.startedAt), contentRemovedAt: iso(i.contentRemovedAt) },
      })),
    ),
    changes: each(
      changes.map((c) => ({
        ...{ id: its("changes", c.id), ownerId: to("people", c.ownerId), tableId: its("tables", c.tableId), rowId: to("rows", c.rowId) },
        operation: c.operation as never,
        rowVersion: c.rowVersion,
        changedFieldIds: c.changedFieldIds.map((id) => to("fields", id) ?? `f${numbered.fields.size + 1}`),
        ...{ before: cells(c.before), after: cells(c.after) },
        personId: c.actor.type === "user" ? to("people", c.actor.userId) : null,
        agentId: c.actor.type === "user" ? null : to("agents", past.jobs.find((r) => r.id === (c.actor as { runId: string }).runId)?.agentId),
        ...{
          jobId: names.nameOrNull("jobs", c.actorRunId),
          stepId: c.actor.type === "step" ? names.named("steps", c.actor.stepId) : null,
          rootId: to("roots", c.rootId),
        },
        createdAt: c.createdAt.toISOString(),
        matched: c.processedAt !== null,
        waitingTriggerIds: those(
          "triggers",
          fires.filter((f) => f.eventId === c.id).map((f) => f.triggerId),
        ),
      })),
    ),
  };
  return { model, its };
}

/** The workspace once exported and read back, and the archive's id of a thing of it. */
async function exported(context: Context) {
  const { model, its } = await modelOf(context);
  const archive = memoryArchive();
  const { repairs } = await writeArchive(archive, model, "dispand 0.1.0");
  const read = await readArchive(archive);
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const files = await all(read.model.files);
  const bytes = async (fileId: string) => Buffer.concat(await all(files.find((f) => f.id === fileId)!.bytes));
  const lists = async (kinds: readonly (SetupKind | HistoryKind | InstallKind)[]) =>
    Object.fromEntries(await Promise.all(kinds.map(async (kind) => [kind, await all(read.model[kind] as AsyncIterable<unknown>)] as const)));
  const setup = (await lists(SETUP_KINDS)) as { [K in SetupKind]: SetupRecord<K>[] };
  const history = (await lists(HISTORY_KINDS)) as { [K in HistoryKind]: HistoryRecord<K>[] };
  const install = (await lists(INSTALL_KINDS)) as { [K in InstallKind]: InstallRecord<K>[] };
  const [tables, rows] = [await all(read.model.tables), await all(read.model.rows)];
  return { ...read.model, ...setup, files, bytes, tables, rows, history, install, archive, its, repairs };
}

/** A workspace with an agent on a CLI, whose $0 a day budget holds what its triggers would start. */
async function workspace() {
  const context = { ...(await ownerContext()), gitFileUrls: true };
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context });
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 0 } }, { context });
  const engine = new Engine(context.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  const scheduler = new Scheduler(context.db, engine);
  return { context, agent, scheduler };
}

test("a webhook's delivery that came while the workspace was held goes with it as one its trigger still waits for", async () => {
  const { context, agent } = await workspace();
  const config = { kind: "webhook" as const };
  const hook = await call(router.triggers.create, { agentId: agent.id, name: "Hook", instructions: "Look.", config }, { context });
  const { path } = await call(router.triggers.replaceUrl, { id: hook.id }, { context });
  await setHeld(context, true);
  const [body, now] = ['{"order":7}', new Date("2026-05-04T03:02:01.000Z")];
  const signatures = { github: null, githubEvent: null, stripe: null, hmac: null, standard: null, standardId: null, standardTimestamp: null };
  const sent = {
    secret: path.slice("/hooks/".length),
    body,
    raw: Buffer.from(body),
    signatures,
    bytes: body.length,
    contentType: "application/json",
    key: "d1",
  };
  expect((await receiveDelivery(context.db, context.secrets, sent, now)).result).toBe("stored");
  const { history: _history, ...out } = await exported(context);
  expect(out.items).toMatchObject([
    {
      ...{ triggerId: out.its("triggers", hook.id), key: "key:d1", status: "deferred", jobId: null, firstSeen: now.toISOString() },
      content: JSON.stringify({ contentType: "application/json", event: null, body }),
    },
  ]);
});

test("a field edited, a row deleted and a file swept while changes of rows still wait for a trigger", async () => {
  const { context, agent, scheduler } = await workspace();
  const table = await call(router.tables.create, { name: "Deals" }, { context });
  const field = (name: string, type: "text" | "single-select" | "attachment" | "reference" | "number", more: object = {}) =>
    call(router.fields.create, { tableId: table.id, name, type, ...more } as never, { context });
  const stage = await field("Stage", "single-select", {
    choices: [
      { id: "won", label: "Won" },
      { id: "lost", label: "Lost" },
    ],
  });
  const [amount, note, size, logo, gone, parent] = [
    await field("Amount", "text"),
    await field("Note", "text"),
    await field("Size", "number"),
    await field("Logo", "attachment"),
    await field("Gone", "text"),
    await field("Parent", "reference", { referencesTableId: table.id }),
  ];
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context });
  const watch = await call(
    router.triggers.create,
    {
      agentId: agent.id,
      name: "On change",
      instructions: "Look at the change.",
      config: {
        ...{ kind: "primitive", tableId: table.id, operations: ["created", "updated"], fields: [stage.id, gone.id] },
        conditions: [
          { fieldId: stage.id, op: "is", value: "won" },
          { fieldId: gone.id, op: "not-empty" },
        ],
      },
      doneWhen: { wroteIn: table.id, rowMeets: [{ fieldId: gone.id, op: "is", value: "x" }] },
    },
    { context },
  );
  const def = {
    trigger: { type: "manual" as const, field: { id: "start", key: "start", type: "button" as const, label: "Start" } },
    steps: [
      {
        ...{ id: "add", key: "add", name: "Add", type: "data" as const, action: "create-row" as const, tableId: table.id },
        inputs: [{ fieldId: gone.id, source: { type: "value" as const, value: "x" } }],
      },
      {
        ...{ id: "find", key: "find", name: "Find", type: "data" as const, action: "find-rows" as const, tableId: table.id, limit: 5 },
        filters: [{ fieldId: gone.id, op: "is" as const, value: { type: "value" as const, value: "x" } }],
      },
    ],
    edges: [
      { from: "start", to: "add" },
      { from: "add", to: "find" },
    ],
  };
  const { id: workflowId } = await call(router.workflows.create, { name: "Add a deal" }, { context });
  await call(router.workflows.update, { id: workflowId, name: "Add a deal", def }, { context });
  // As an approved proposal makes it (`pages_build`), its code naming a field, and holding what looks like the archive's own mark.
  await context.db.transaction((tx) =>
    buildPage(tx, {
      ...{ workspaceId: context.workspaceId, title: "Deals", agentId: agent.id, approvedBy: context.ownerId, powers: { read: [table.id] } },
      code: `<script>show("${table.id}", "${stage.id}", "${gone.id}", "{{dispand:f999}} {{dispand:r999}}")</script>`,
    }),
  );
  const file = await call(router.files.upload, { tableId: table.id, file: new File(["logo"], "logo.txt") }, { context });
  const values = { [stage.id]: "won", [amount.id]: "12,5", [note.id]: "plain words", [size.id]: 3, [logo.id]: [file.id], [gone.id]: "x" };
  const top = await call(router.rows.create, { tableId: table.id, values: { [note.id]: "top" } }, { context });
  const deal = await call(router.rows.create, { tableId: table.id, values: { ...values, [parent.id]: top.id } }, { context });
  await scheduler.claim();
  // Another, no trigger was matched with yet.
  const late = await call(router.rows.create, { tableId: table.id, values: { ...values, [parent.id]: top.id } }, { context });

  // Each an ordinary edit, which converts the rows and leaves the changes.
  await call(router.fields.update, { id: stage.id, choices: [{ id: "lost", label: "Lost" }] }, { context });
  await call(router.fields.retype, { id: amount.id, type: "number", dryRun: false }, { context });
  await call(router.fields.retype, { id: note.id, type: "number", dryRun: false }, { context });
  await call(router.fields.retype, { id: size.id, type: "text", dryRun: false }, { context });
  // As one was deleted before the product refused it while a trigger that is on watches it.
  const on = (enabled: boolean) => context.db.update(db.triggers).set({ enabled }).where(eq(db.triggers.id, watch.id));
  await on(false);
  await call(router.fields.delete, { id: gone.id }, { context });
  await on(true);
  for (const row of [deal, late]) await call(router.rows.update, { id: row.id, values: { [logo.id]: null } }, { context });
  await call(router.rows.delete, { ids: [top.id] }, { context });
  await sweepAttachments(context.db, context.files, new Date(Date.now() + 48 * 3600_000));
  expect(await context.db.select().from(db.attachments)).toEqual([]);

  const { its, changes, rows, triggers, workflows, pages, repairs } = await exported(context);
  const of = (id: string) => its("fields", id);
  const converted = { [of(stage.id)]: null, [of(amount.id)]: 12.5, [of(note.id)]: null, [of(size.id)]: "3", [of(logo.id)]: null, [of(parent.id)]: null };
  // As the rows were converted.
  for (const row of [deal, late]) expect(rows.find((r) => r.id === its("rows", row.id))!.cells).toEqual(converted);
  const createdOf = (row: { id: string }) => changes.find((c) => c.rowId === its("rows", row.id) && c.operation === "created")!;
  for (const row of [deal, late]) {
    expect(createdOf(row).after).toEqual(converted);
    expect(createdOf(row).changedFieldIds.toSorted()).toEqual(Object.keys(converted).toSorted());
  }
  expect([createdOf(deal), createdOf(late)].map((c) => [c.matched, c.waitingTriggerIds])).toEqual([
    [true, [its("triggers", watch.id)]],
    [false, []],
  ]);
  expect(triggers.find((t) => t.id === its("triggers", watch.id))!.config).toMatchObject({
    fieldIds: [of(stage.id)],
    conditions: [
      { fieldId: of(stage.id), op: "is", value: "won" },
      { fieldId: null, op: "not-empty", value: null },
    ],
  });
  expect(triggers.find((t) => t.id === its("triggers", watch.id))!.doneWhen).toEqual({
    wroteIn: { tableId: its("tables", table.id) },
    rowMeets: [{ fieldId: null, op: "is", value: "x" }],
  });
  expect(workflows[0]!.def.steps).toMatchObject([{ inputs: [{ fieldId: null }] }, { filters: [{ fieldId: null }] }]);
  expect(pages[0]!.approvals[0]!.code).toBe(
    `<script>show("${inCode(its("tables", table.id))}", "${inCode(of(stage.id))}", "${gone.id}", "dispand:f999 dispand:r999")</script>`,
  );
  // Each is said: of what, and where in it.
  const said = new Set(repairs.map((r) => `${r.kind} ${r.name}: ${r.at} ${r.change}`));
  for (const repair of [
    "changes Deals: changedFieldIds removed",
    `changes Deals: after.${of(stage.id)} removed`,
    `changes Deals: after.${of(amount.id)} changed`,
    `changes Deals: after.${of(logo.id)} removed`,
    "triggers On change: config.fieldIds removed",
    "workflows Add a deal: def.steps.0.inputs.0.fieldId removed",
    "pages Deals: approvals.0.code changed",
  ])
    expect([...said], repair).toContain(repair);
});

/** A marketplace of one plugin in a repository of its own, whose entry says what `entry` does. */
async function market(context: Context, files: Record<string, string>, entry: object = {}) {
  const plugin = fixtureRepo(files);
  const listing = (more: object) => ({
    ".claude-plugin/marketplace.json": JSON.stringify({ name: "firms", plugins: [{ name: "crm", source: { source: "url", url: plugin.url }, ...more }] }),
  });
  const repo = fixtureRepo(listing(entry));
  onTestFinished(() => (plugin.remove(), repo.remove()));
  const { id: marketplaceId } = await call(router.marketplaces.add, { url: repo.url }, { context });
  /** Changes the entry, and has the marketplace read again. */
  const relist = async (more: object) => (repo.commit(listing(more)), call(router.marketplaces.sync, { id: marketplaceId }, { context }));
  return { plugin, repo, relist, ref: { marketplaceId, entryName: "crm" } };
}
/** Nothing answers there: a tool's actions are then not listed, and it is kept. */
/** The owner's requests about their organization, which name it. */
const inOrganization = (context: Context) => ({
  ...context,
  headers: new Headers({ cookie: context.headers.get("cookie")!, [ORGANIZATION_HEADER]: context.organizationId }),
});
const CALLBACK = "https://app.example.com/callback";
const NOWHERE = "http://127.0.0.1:9/mcp";

test("a plugin's addresses with a setting or a query, its entry's large manifest, and an address of many secrets", async () => {
  const { context } = await workspace();
  const TOKEN = "t0ken-value";
  const servers = (search: string) => ({
    ".mcp.json": JSON.stringify({ mcpServers: { crm: { type: "http", url: `${NOWHERE}?auth=Bearer%20\${TOKEN}` }, search: { type: "http", url: search } } }),
  });
  // Under what the product reads of a marketplace, and past a line of the archive.
  const manifest = { commands: { note: `é${"x".repeat(3 * 1024 * 1024)}` } };
  const { plugin, ref } = await market(context, { ...servers(NOWHERE), "skills/greet/SKILL.md": "---\nname: greet\ndescription: Greets\n---\n" }, manifest);
  const { pluginId } = await installReviewed(context, { ...ref, skills: ["greet"], mcpServers: ["crm", "search"], settings: { crm: { TOKEN } } });
  plugin.commit(servers(`${NOWHERE}?design=compact`));
  await updatePlugin(context, pluginId);
  // Each secret of the address, as it is sent and decoded: one decodes to what no text may hold.
  const many = `${NOWHERE}?${Array.from({ length: 105 }, (_, i) => `key${i}=v${i}`).join("&")}&token=a%00b&k}key=v`;
  await call(router.tools.create, { name: "Many", url: many, transport: "streamable-http", headers: {} }, { context });

  const { tools, plugins, secrets, texts, repairs } = await exported(context);
  // One secret decodes to what no text may hold, and says nothing of it.
  expect(repairs.map(({ kind, at, now }) => [kind, at, now])).toEqual([["secrets", "value.secrets", null]]);
  const http = (name: string) => tools.find((t) => t.name === name) as Extract<SetupRecord<"tools">, { kind: "http" }>;
  const secretOf = (name: string) => secrets.find((s) => s.field === "url" && s.toolId === http(name).id)?.value as { url: string; secrets: string[] };
  expect(http("crm")).toMatchObject({ url: `${NOWHERE}?auth=\${auth}`, plugin: { upstream: { url: `${NOWHERE}?auth=\${auth}` } } });
  expect(secretOf("crm")).toEqual({ url: `${NOWHERE}?auth=Bearer%20${TOKEN}`, secrets: [TOKEN] });
  expect(http("search")).toMatchObject({ url: `${NOWHERE}?design=\${design}`, plugin: { upstream: { url: `${NOWHERE}?design=\${design}` } } });
  expect(secretOf("search").url).toBe(`${NOWHERE}?design=compact`);
  expect(secretOf("Many")).toMatchObject({ url: many });
  expect(secretOf("Many").secrets).toEqual(expect.arrayContaining(["v0", "v104", "a%00b"]));
  const git = plugins.find((p) => p.source === "git")!;
  // It is too long for its plugin's record.
  expect(git.entry!.manifest).toEqual({ textId: "tx1" });
  for await (const { bytes } of texts) expect(JSON.parse(Buffer.concat(await all(bytes)).toString())).toEqual(manifest);
});

/** Puts a tool's addresses back as an import does (`docs/architecture/workspace-archive.md`), and nothing else of it. */
async function restoreAddresses(context: Context, toolId: string, { tools, secrets, its }: Awaited<ReturnType<typeof exported>>) {
  const tool = tools.find((t) => t.id === its("tools", toolId)) as Extract<SetupRecord<"tools">, { kind: "http" }>;
  const secret = <F extends "url" | "pluginUrl">(field: F) =>
    secrets.find((s) => s.field === field && s.toolId === tool.id) as Extract<SetupRecord<"secrets">, { field: F }> | undefined;
  const [whole, own] = [secret("url")?.value, secret("pluginUrl")?.value];
  const upstream = { ...tool.plugin!.upstream, ...(own === undefined ? {} : { url: own }) };
  const same = own !== undefined && hasPlaceholder(own) && splitSecretUrl(own).url === tool.url;
  await context.db
    .update(db.tools)
    .set({ url: same ? own : tool.url, urlSealed: whole ? context.secrets.seal(JSON.stringify(whole), urlAad(toolId)) : null, upstream })
    .where(eq(db.tools.id, toolId));
}

test("a plugin's own address, once a manager points its tool elsewhere: a reset and the next update find it after an export as before", async () => {
  const { context } = await workspace();
  const TOKEN = "t0ken-value";
  const servers = (search: string) => ({
    ".mcp.json": JSON.stringify({ mcpServers: { crm: { type: "http", url: `${NOWHERE}?auth=Bearer%20\${TOKEN}` }, search: { type: "http", url: search } } }),
  });
  const { plugin, ref } = await market(context, servers(NOWHERE));
  const { pluginId } = await installReviewed(context, { ...ref, mcpServers: ["crm", "search"], settings: { crm: { TOKEN } } });
  // Its query's name says it holds a secret, which it doesn't.
  plugin.commit(servers(`${NOWHERE}?design=compact`));
  await updatePlugin(context, pluginId);
  const toolOf = async (name: string) => (await context.db.select().from(db.tools)).find((t) => t.pluginComponent === name)!;
  const [crm, search] = [await toolOf("crm"), await toolOf("search")];
  const reset = () => call(router.plugins.resetOverride, { kind: "tool", id: search.id, field: "url" }, { context });
  /** The address the tool is at, and what its owner changed. */
  const addressOf = async (name: string) => {
    const { id, url, urlSealed, overridden } = await toolOf(name);
    return { url, whole: urlSealed && (JSON.parse(context.secrets.open(urlSealed, urlAad(id))) as object), overridden };
  };
  const own = () => call(router.tools.update, { id: search.id, url: `${NOWHERE}?own=1` }, { context });
  await own();
  await reset();
  const atPlugins = await addressOf("search");
  expect(atPlugins).toMatchObject({ url: `${NOWHERE}?design=\${design}`, whole: { url: `${NOWHERE}?design=compact` } });
  await own();
  const preview = async () => {
    const { conflicts, changes } = await call(router.plugins.updatePreview, { id: pluginId }, { context });
    return { conflicts, changes };
  };
  const before = await preview();
  expect(before).toEqual({ conflicts: [], changes: [] });

  const archive = await exported(context);
  expect(archive.secrets.filter((s) => s.field === "pluginUrl").map((s) => s.value)).toEqual(
    expect.arrayContaining([`${NOWHERE}?auth=Bearer%20\${TOKEN}`, `${NOWHERE}?design=compact`]),
  );
  // With its template alone, the plugin's address was lost: the reset was refused, and the preview gave a conflict the plugin never made.
  const template = { ...search.upstream, url: `${NOWHERE}?design=\${design}` };
  await context.db.update(db.tools).set({ upstream: template }).where(eq(db.tools.id, search.id));
  await expect(reset()).rejects.toThrow();
  expect((await preview()).conflicts).toHaveLength(1);

  for (const { id } of [crm, search]) await restoreAddresses(context, id, archive);
  expect(await preview()).toEqual(before);
  // Its plugin's address still: another name is all its owner changed.
  await call(router.tools.update, { id: crm.id, name: "Clients" }, { context });
  expect((await toolOf("crm")).overridden).toEqual(["name"]);
  await reset();
  expect(await addressOf("search")).toEqual(atPlugins);
});

test("an address a plugin gives that no tool can have, kept by an update under its owner's own", async () => {
  const { context } = await workspace();
  const servers = (url: string) => ({ ".mcp.json": JSON.stringify({ mcpServers: { search: { type: "http", url } } }) });
  const { plugin, ref } = await market(context, servers(NOWHERE));
  const { pluginId, toolIds } = await installReviewed(context, { ...ref, mcpServers: ["search"] });
  await call(router.tools.update, { id: toolIds[0]!, url: `${NOWHERE}?own=1` }, { context });
  const long = `${NOWHERE}?q=${"x".repeat(3000)}`;
  plugin.commit(servers(long));
  await updatePlugin(context, pluginId);
  expect((await context.db.select().from(db.tools))[0]!.upstream).toMatchObject({ url: long });
  const { tools, repairs } = await exported(context);
  // As the update keeps it: the tool can be set back to it no more than before.
  expect(tools[0]!.plugin!.upstream).toEqual({ name: "search", url: long, transport: "streamable-http" });
  expect(repairs).toEqual([]);
});

test("an address a plugin's update gives that isn't of the web, whose long template keeps its space", async () => {
  const { context } = await workspace();
  const servers = (url: string) => ({ ".mcp.json": JSON.stringify({ mcpServers: { search: { type: "http", url } } }) });
  const { plugin, ref } = await market(context, servers(NOWHERE));
  const { pluginId, toolIds } = await installReviewed(context, { ...ref, mcpServers: ["search"] });
  await call(router.tools.update, { id: toolIds[0]!, url: `${NOWHERE}?own=1` }, { context });
  // Each character is nine once encoded, but the space, which such an address keeps.
  const whole = `x:${"\u6F22".repeat(130_000)} y?key=1`;
  plugin.commit(servers(whole));
  await updatePlugin(context, pluginId);
  expect((await context.db.select().from(db.tools))[0]!.upstream).toMatchObject({ url: whole });
  const { tools, secrets, repairs } = await exported(context);
  expect(tools[0]!.plugin!.upstream!.url === `null${"%E6%BC%A2".repeat(130_000)} y?key=\${key}`).toBe(true);
  expect(secrets.find((s) => s.field === "pluginUrl")!.value === whole).toBe(true);
  expect(repairs).toEqual([]);
});

test("an agent whose plugin's file is named with a space alone, and what was stored under a blank name before", async () => {
  const { context, agent } = await workspace();
  const { ref } = await market(context, { "agents/ .md": "Answer the phone.\n" });
  const { pluginId, agentIds } = await installReviewed(context, { ...ref, agents: [" "], harnessId: agent.harnessId });
  const [made] = await context.db.select().from(db.agents).where(eq(db.agents.id, agentIds[0]!));
  // Its component is still the file's, so that an update finds it.
  expect(made).toMatchObject({ name: "Agent", pluginComponent: " ", upstream: { name: "Agent" }, overridden: [] });
  expect((await call(router.plugins.updatePreview, { id: pluginId }, { context })).removals).toEqual([]);

  // As they were made before.
  await context.db
    .update(db.agents)
    .set({ name: " ", upstream: { ...made!.upstream, name: " " } })
    .where(eq(db.agents.id, made!.id));
  await context.db.update(db.plugins).set({ name: " ", entryName: " " });
  await context.db.update(db.marketplaces).set({ name: "\t" }).where(eq(db.marketplaces.id, ref.marketplaceId));
  const { agents, plugins, marketplaces, its, repairs } = await exported(context);
  // They work so, and an export changes none.
  expect(agents.find((a) => a.id === its("agents", made!.id))).toMatchObject({ name: " ", plugin: { component: " ", upstream: { name: " " } } });
  expect(plugins).toMatchObject([{ name: " ", entryName: " " }]);
  expect(marketplaces.find((m) => m.id === its("marketplaces", ref.marketplaceId))!.name).toBe("\t");
  expect(repairs).toEqual([]);
});

test("a marketplace that names itself or a plugin with spaces alone: none of it is listed", async () => {
  const { context } = await workspace();
  const listing = (name: string, plugins: string[]) => ({
    ".claude-plugin/marketplace.json": JSON.stringify({ name, plugins: plugins.map((plugin) => ({ name: plugin, source: "./" })) }),
  });
  const [blank, listed] = [fixtureRepo(listing(" ", ["crm"])), fixtureRepo(listing("firms", [" ", "crm"]))];
  onTestFinished(() => (blank.remove(), listed.remove()));
  await expect(call(router.marketplaces.add, { url: blank.url }, { context })).rejects.toThrow();
  expect((await call(router.marketplaces.add, { url: listed.url }, { context })).plugins).toBe(1);
});

test("a plugin's table and one of the workspace's own under the same name, and names told apart by the database alone", async () => {
  const { context } = await workspace();
  await call(router.tables.create, { name: "NOTES" }, { context });
  // As the plugin's setup makes one.
  const { ref } = await market(context, { "skills/greet/SKILL.md": "---\nname: greet\ndescription: Greets\n---\n" });
  const { pluginId } = await installReviewed(context, { ...ref, skills: ["greet"] });
  const pluginElement = { pluginId, component: "Notes", definition: { name: "Notes", primitive: false, fields: [] } };
  await call(router.tables.create, { name: "Notes" }, { context: { ...context, pluginElement } as never });
  // PGlite lets both in, PostgreSQL only the first.
  await call(router.tables.create, { name: "\u24B6" }, { context });
  const second = await call(router.tables.create, { name: "\u24D0" }, { context }).then(
    () => ["\u24D0 (2)"],
    () => [],
  );
  expect(second).toHaveLength(onPostgres ? 0 : 1);
  const { tables, pluginTables, repairs } = await exported(context);
  expect(tables.map((t) => t.name)).toEqual(["NOTES", "Notes", "\u24B6", ...second]);
  expect(pluginTables.map((t) => t.tableId)).toEqual([tables[1]!.id]);
  expect(repairs.map((r) => [r.kind, r.name, r.at, r.now])).toEqual(second.map((now) => ["tables", "\u24D0", "name", now]));
});

test("a native plugin a manager approved, once a Job's update moved the plugin to another repository and folder", async () => {
  const { context, agent } = await workspace();
  const { plugin, relist, ref } = await market(context, {
    "skills/greet/SKILL.md": "---\nname: greet\ndescription: Greets\n---\n",
    "run.sh": "echo approved\n",
  });
  const { pluginId } = await installReviewed(context, { ...ref, skills: ["greet"] });
  await call(router.agents.setNativePlugins, { agentId: agent.id, pluginIds: [pluginId] }, { context });
  const gitOf = async () => {
    const { plugins, agents, its, bytes } = await exported(context);
    expect(agents.find((a) => a.id === its("agents", agent.id))!.nativePluginIds).toEqual([its("plugins", pluginId)]);
    const git = plugins[0] as Extract<SetupRecord<"plugins">, { source: "git" }>;
    const files = await Promise.all(git.native!.files.map(async ({ path, fileId }) => ({ path, content: await bytes(fileId) })));
    return { git, files };
  };
  const approved = (await gitOf()).git;
  // Read again where the plugin is.
  expect(approved.native).toMatchObject({ sha: approved.sha, url: approved.url, root: ".", files: [] });

  const moved = fixtureRepo({ "plugins/crm/skills/greet/SKILL.md": "---\nname: greet\ndescription: Greets\n---\n", "plugins/crm/run.sh": "echo later\n" });
  onTestFinished(moved.remove);
  await relist({ source: { source: "git-subdir", url: moved.url, path: "plugins/crm" } });
  await updatePlugin({ ...context, job: await jobIdentity(context) }, pluginId);
  const { git, files } = await gitOf();
  expect(git).toMatchObject({ url: moved.url, root: "plugins/crm", sha: moved.sha });
  // The commit approved isn't there: its files, as the product keeps them, travel.
  expect(git.native).toMatchObject({ sha: plugin.sha, digest: approved.native!.digest, url: null, root: null });
  expect(contentDigest(files)).toBe(approved.native!.digest);
  expect(files.find((f) => f.path === "run.sh")!.content.toString()).toBe("echo approved\n");
});

test("deleted workflows, by hand and on a schedule, and a deleted trigger's budget, which stay in the database, are not in the setup", async () => {
  const { context, agent } = await workspace();
  const workflow = async (name: string, scheduled: boolean) => {
    const { id, def } = await call(router.workflows.create, { name }, { context });
    const field = { id: "at", key: "at", type: "schedule" as const, label: "Mondays", cron: "0 9 * * 1", timezone: "UTC" };
    if (scheduled) await call(router.workflows.update, { id, name, def: { ...def, trigger: { type: "schedule", field }, edges: [] } }, { context });
    return id;
  };
  const kept = [await workflow("By hand", false), await workflow("Weekly", true)];
  const gone = [await workflow("Old by hand", false), await workflow("Old weekly", true)];
  const trigger = (name: string) =>
    call(router.triggers.create, { agentId: agent.id, name, instructions: "Go.", config: { kind: "manual", placement: "button" } }, { context });
  const [live, old] = [await trigger("Live"), await trigger("Old")];
  for (const { id } of [live, old])
    await call(router.spending.setBudget, { scope: "trigger", triggerId: id, budget: { period: "month", cents: 500 } }, { context });
  for (const id of gone) await call(router.workflows.delete, { id }, { context });
  await call(router.triggers.delete, { id: old.id }, { context });
  // Both stay: the runs of the ones are history, and the other holds the trigger's Jobs until its month ends.
  expect(await context.db.select().from(db.workflows)).toHaveLength(4);
  expect(await context.db.select().from(db.spendingLimits)).toHaveLength(3);

  const { workflows, budgets, its } = await exported(context);
  expect(workflows.map((w) => [w.id, w.name, w.schedule !== null])).toEqual([
    [its("workflows", kept[0]!), "By hand", false],
    [its("workflows", kept[1]!), "Weekly", true],
  ]);
  expect(budgets.map((b) => b.triggerId ?? b.agentId).toSorted()).toEqual([its("agents", agent.id), its("triggers", live.id)].toSorted());
});

test("a schedule's times as the database gives them, and a page of as many characters as it may have, none of them Latin", async () => {
  const { context, agent } = await workspace();
  const config = { kind: "schedule" as const, cron: "0 9 * * 1", timezone: "Europe/Paris" };
  await call(router.triggers.create, { agentId: agent.id, name: "Mondays", instructions: "Go.", config }, { context });
  const code = "\u6F22".repeat(200_000);
  await context.db.transaction((tx) =>
    buildPage(tx, { workspaceId: context.workspaceId, title: "Full", agentId: agent.id, approvedBy: context.ownerId, powers: {}, code }),
  );
  const [stored] = await context.db.select().from(db.triggers);
  const { triggers, pages } = await exported(context);
  expect(triggers[0]).toMatchObject({ nextFireAt: stored!.nextFireAt!.toISOString(), createdAt: stored!.createdAt.toISOString() });
  expect(pages[0]!.approvals[0]!.code === code).toBe(true);
});

test("a model's address saved with a password in it", async () => {
  const { context } = await workspace();
  const { id } = await call(
    router.harnesses.create,
    { type: "cloud", name: "Gateway", kind: "openai-compatible", baseUrl: "https://models.example.com", model: "some-model", systemPrompt: "" },
    { context },
  );
  // As one was saved before an address carried none: it is still used, and shown without them.
  const saved = "https://ada:pass%20word@models.example.com";
  await context.db.update(db.harnesses).set({ baseUrl: saved }).where(eq(db.harnesses.id, id));
  const { harnesses, secrets, its } = await exported(context);
  const shown = (await call(router.harnesses.list, undefined, { context })).find((h) => h.id === id) as { baseUrl?: string };
  expect(harnesses.find((h) => h.id === its("harnesses", id))).toMatchObject({ baseUrl: shown.baseUrl });
  expect(secrets.filter((s) => s.field === "baseUrl")).toMatchObject([{ field: "baseUrl", harnessId: its("harnesses", id), value: saved }]);
});

/** A workspace whose agent runs on a model of the test's own, which answers as `script` says, with a tool that asks before it sends. */
async function working(...script: Script[]) {
  const server = await startFakeMcp([{ name: "send", call: () => ({ content: [{ type: "text", text: "sent" }] }) }]);
  onTestFinished(() => server.close());
  const model = fakeModel(...script);
  const base = await ownerContext();
  const own = platformToolCaller(() => context);
  const engine = createEngine(base.db, base.hub, base.secrets, base.dataEvents, { client: model.client, tools: own, connector: base.tools, files: base.files });
  onTestFinished(() => engine.stop());
  const context = { ...base, engine };
  const tool = await call(router.tools.create, { name: "Mail", url: server.url, transport: "streamable-http", headers: {} }, { context });
  const cloud = {
    type: "cloud" as const,
    name: "API",
    kind: "openai-compatible" as const,
    baseUrl: "https://llm.example.com/v1",
    model: "m",
    systemPrompt: "",
  };
  const harness = await call(router.harnesses.create, cloud, { context });
  // Unpriced, a model counts at the dearest rates, and its Jobs would be held.
  await context.db
    .insert(db.modelPrices)
    .values({ harnessId: harness.id, model: "m", inputMicros: 1e6, outputMicros: 1e6, cacheReadMicros: 1e6, cacheWriteMicros: 1e6 });
  const agent = await call(
    router.agents.create,
    { name: "Clerk", harnessId: harness.id, systemPrompt: "Be brief.", toolIds: [tool.id], bundles: ["data"] },
    { context },
  );
  const trigger = (name: string, config: TriggerConfig) =>
    call(router.triggers.create, { agentId: agent.id, name, instructions: "Work.", config }, { context });
  const chat = await trigger("Chat", { kind: "manual", placement: "chat" });
  /** The run's record, once `ok` holds for its row. */
  const once = (runId: string, ok: (run: typeof db.runs.$inferSelect) => boolean) =>
    whenRun(engine, runId, async () => {
      const [run] = await context.db.select().from(db.runs).where(eq(db.runs.id, runId));
      return run && ok(run) ? run : undefined;
    });
  /**
   * A chat, once its opening turn is over: a message sent before that joins it or takes a turn of its own, as it comes, and the script
   * then has a turn too many or too few.
   */
  const chatOf = async (person: Context, more: object = {}) => {
    const { runId } = await call(router.jobs.start, { triggerId: chat.id, ...more }, { context: person });
    await answered(runId, 1);
    return runId;
  };
  /** Waits until a chat's agent answered so many times. */
  const answered = (runId: string, times: number) =>
    whenRun(engine, runId, async () => {
      const said = await context.db.select().from(db.messages).where(eq(db.messages.runId, runId));
      return said.filter((m) => m.role === "assistant" && m.endedAt).length >= times || undefined;
    });
  return { context, engine, model, tool, harness, agent, trigger, chat, chatOf, answered, once };
}
const usage = { input: 1000, output: 100 };

/** A proposal of the Job's that made a table, deleted since. */
async function proposed(context: Context, job: JobIdentity) {
  const act = async (name: string, input: object) => {
    const result = await callPlatformTool(context as never, job, name, input);
    if (!result.ok) throw new Error(result.error);
    return result.output;
  };
  const items = [{ tool: "tables_create", input: { name: "Leads" } }];
  const { proposalId } = (await act("propose", { outcome: "Leads are kept", difference: "Nobody kept them", items })) as { proposalId: string };
  await approveAs(context.db, proposalId, job.ownerId);
  await act("proposal_apply", { proposalId });
  const [made] = await context.db.select().from(db.tables).where(eq(db.tables.name, "Leads"));
  await call(router.tables.delete, { id: made!.id }, { context });
}
/** A workflow's run that added a row, deleted since, then failed on a row of another table than its step's. */
async function failedStep(context: Context, engine: Engine, tableId: string) {
  const other = await call(router.tables.create, { name: "Other" }, { context });
  const foreign = await call(router.rows.create, { tableId: other.id }, { context });
  const data = (id: string, more: object) => ({ id, key: id, name: id, type: "data", tableId, inputs: [], ...more });
  const def = {
    trigger: { type: "manual", field: { id: "start", key: "start", type: "button", label: "Start" } },
    steps: [data("add", { action: "create-row" }), data("change", { action: "update-row", rowId: { type: "value", value: foreign.id } })],
    edges: [
      { from: "start", to: "add" },
      { from: "add", to: "change" },
    ],
  };
  const { id } = await call(router.workflows.create, { name: "Change" }, { context });
  await call(router.workflows.update, { id, name: "Change", def } as never, { context });
  const { runId } = await call(router.runs.start, { workflowId: id }, { context });
  await runEnded(engine, runId);
  const [added] = await context.db
    .select()
    .from(db.stepRuns)
    .where(and(eq(db.stepRuns.runId, runId), eq(db.stepRuns.nodeId, "add")));
  await call(router.rows.delete, { ids: [added!.outputs!.row_id!] }, { context });
}

test("a private conversation with a file, whose session waits for an approval: all it needs to carry on, and whose it is", async () => {
  const send = { toolCalls: [{ id: "call-1", name: "Mail_send", args: { to: "eve@example.com" } }], usage };
  let shown = "";
  const { context, engine, tool, harness, agent, chatOf } = await working(
    () => ({ text: "Hello.", usage }),
    () => ({ toolCalls: [{ id: "call-0", name: "rows_get", args: { id: shown } }], usage }),
    () => send,
  );
  const may = { name: "Clerk", harnessId: harness.id, systemPrompt: "Be brief.", toolIds: [tool.id], bundles: ["data" as const, "configure" as const] };
  await call(router.agents.update, { id: agent.id, ...may }, { context });
  const bob = { ...(await personContext(context, "bob", "member")), engine };
  const runId = await chatOf(bob);
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const photo = await call(router.files.hold, { file: new File([png], "photo.png") }, { context: bob });
  const table = await call(router.tables.create, { name: "Deals" }, { context });
  shown = (await call(router.rows.create, { tableId: table.id }, { context })).id;
  await call(router.runs.sendChat, { runId, text: `Send ${table.id} to Eve`, attachmentIds: [photo.id] }, { context: bob });
  const asked = await pendingQuestion(engine, runId);
  await call(router.runs.sendChat, { runId, text: "And then?" }, { context: bob });
  // What Bob keeps with this agent, written twice.
  const scope = { scope: "person" as const, personId: "bob", agentId: agent.id };
  const entry = { path: "tone.md", name: "Tone", description: "How he likes it", type: "practice", body: "Short." };
  for (const body of ["Long.", "Short."])
    await writeMemory(context.db, {
      ...{ ownerId: "bob", workspaceId: context.workspaceId, where: scope, entry: { ...entry, body } },
      ...{ author: { type: "user" }, mode: "upsert" },
    });
  const [session] = await context.db.select().from(db.cloudSessions);
  expect(session).toMatchObject({ status: "waiting", pending: { callId: "call-1" } });
  await proposed(context, { runId, ownerId: "bob", workspaceId: context.workspaceId, agentId: agent.id });
  await failedStep(context, engine, table.id);

  // What the engine still writes is written: an export reads one moment.
  await engine.stop();
  const { history, its, bytes, files, archive } = await exported(context);
  const of = its("jobs", runId);
  const job = history.jobs.find((j) => j.id === of)!;
  expect(job).toMatchObject({ ownerId: its("people", "bob"), conversationId: of, sharedAt: null, status: "waiting", agent: { current: true } });
  const steps = history.steps.filter((s) => s.jobId === of);
  expect(steps).toHaveLength(1);
  expect(steps[0]).toMatchObject({ sessionId: history.sessions[0]!.id, runsOn: "cloud", harness: { kind: "openai-compatible" } });
  // The call it waits on, for the tool as it is; its transcript, whole and in order; its question.
  expect(history.sessions[0]).toMatchObject({
    status: "waiting",
    pending: { callId: "call-1", tool: { toolId: its("tools", tool.id), action: "send", current: true } },
  });
  expect(history.transcript.map((i) => i.role)).toEqual(session!.items.map((i) => i.role));
  const question = history.questions.find((q) => q.id === its("questions", asked.id))!;
  expect(question).toMatchObject({ jobId: of, status: "pending", sessionId: history.sessions[0]!.id, addresseeId: its("people", "bob") });
  expect(question.sessionQuestion).toBe(history.sessions[0]!.pending!.sessionQuestion);
  expect(question.remember).toMatchObject({ marked: true, subject: { toolId: its("tools", tool.id), current: true } });
  // His message, its file with it, and the table he named by the archive's id.
  const said = history.messages.find((m) => m.files.length > 0)!;
  expect(said).toMatchObject({ jobId: of, authorId: its("people", "bob"), text: `Send ${inCode(its("tables", table.id))} to Eve` });
  const sent = files.find((f) => f.id === said.files[0]!.fileId)!;
  expect(sent).toMatchObject({ name: "photo.png", mediaType: "image/png", jobId: of, ownerId: its("people", "bob") });
  expect(Uint8Array.from(await bytes(sent.id))).toEqual(png);
  expect(history.privateMemories).toMatchObject([{ personId: its("people", "bob"), agentId: its("agents", agent.id), body: "Short." }]);
  expect(history.revisions.map((r) => [r.memoryId, r.revision, r.body])).toEqual([
    [history.privateMemories[0]!.id, 1, "Long."],
    [history.privateMemories[0]!.id, 2, "Short."],
  ]);
  // The database's own ids and the Job's token are nowhere in it, but in the name of a folder.
  const [row] = await context.db.select().from(db.runs).where(eq(db.runs.id, runId));
  for (const [name, held] of archive.bytes) {
    const text = Buffer.from(held).toString();
    for (const secret of [row!.tokenSealed, row!.tokenHash].filter((s) => s !== null)) expect(text, name).not.toContain(secret);
    expect(text.replaceAll(/"runKey":"[^"]*"/g, ""), name).not.toContain(runId);
  }
  // Those that do travel are where `docs/architecture/workspace-archive.md` lists them, under "What it never holds".
  const places = new Set<string>();
  const look = (value: unknown, at: string): void => {
    if (typeof value === "string" && /\b[a-z]+_[0-9A-Z]{26}\b/.test(value)) places.add(at);
    if (typeof value === "object" && value !== null)
      for (const [key, held] of Object.entries(value)) look(held, Array.isArray(value) ? `${at}[]` : `${at}.${key}`);
  };
  for (const kind of [...SETUP_KINDS, ...HISTORY_KINDS])
    for (const line of Buffer.from(archive.bytes.get(recordsEntry(kind))!)
      .toString()
      .split("\n"))
      if (line) look(JSON.parse(line), kind);
  expect([...places].toSorted()).toEqual([
    ...["jobs.def.trigger.field.id", "jobs.error"],
    ...["messages.shown.callId", "messages.shown.turnId", "messages.toolCall.callId", "messages.toolCall.turnId"],
    ...["proposals.items[].created", "proposals.items[].nameField", "questions.sessionQuestion"],
    ...["sessions.lastEvent", "sessions.pending.sessionQuestion", "sessions.start.runKey", "sessions.turnId"],
    ...["steps.error", "steps.nodeId", "steps.outputs[].value", "steps.start.runKey", "steps.turnId"],
    ...["versions.def.trigger.field.id", "workflows.def.steps[].rowId.value"],
  ]);
});

test("marks a member types in a chat and a page's code holds, of a long text's id and one within another", async () => {
  const { context, engine, agent, chatOf, answered } = await working(...Array.from({ length: 2 }, () => () => ({ text: "Hello.", usage })));
  const typed = "{{dispand:tx1}} {{{{dispand:t999}}}} {{{{{dispand:t99}}9}}";
  const runId = await chatOf(context);
  await call(router.runs.sendChat, { runId, text: typed }, { context });
  await answered(runId, 2);
  await context.db.transaction((tx) =>
    buildPage(tx, { workspaceId: context.workspaceId, title: "Marks", agentId: agent.id, approvedBy: context.ownerId, powers: {}, code: typed }),
  );
  await engine.stop();
  const { history, pages, repairs } = await exported(context);
  const left = "dispand:tx1 dispand:t999 {dispand:t999";
  expect(history.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual([left]);
  expect(pages[0]!.approvals[0]!.code).toBe(left);
  expect(repairs.map((r) => `${r.kind} ${r.at}`)).toEqual(expect.arrayContaining(["pages approvals.0.code", "messages text"]));
});

test("calls a model names with ids and tools of any length, answered and waiting for an approval", async () => {
  const [name, id, waits] = ["n".repeat(5_000), "i".repeat(1_100_000), "w".repeat(5_000)];
  const { context, engine, chat } = await working(
    () => ({ toolCalls: [{ id, name, args: {} }], usage }),
    () => ({ toolCalls: [{ id: waits, name: "Mail_send", args: {} }], usage }),
  );
  const { runId } = await call(router.jobs.start, { triggerId: chat.id }, { context });
  await call(router.runs.sendChat, { runId, text: "Send it" }, { context });
  await pendingQuestion(engine, runId);
  await engine.stop();
  const { history, archive, repairs } = await exported(context);
  expect(repairs).toEqual([]);
  const [first, second] = history.transcript.filter((i) => i.role === "assistant");
  const answered = history.transcript.find((i) => i.role === "tool")!;
  expect([first!.toolCalls[0]!.name === name, answered.name === name, second!.toolCalls[0]!.callId === waits]).toEqual([true, true, true]);
  expect(history.sessions[0]!.pending!.callId === waits).toBe(true);
  // Past what a record keeps, it is a text of its own.
  for (const { callId } of [first!.toolCalls[0]!, answered])
    expect(Buffer.from(archive.bytes.get(`texts/${(callId as unknown as { textId: string }).textId}`)!).toString() === id).toBe(true);
});

test("a Job made when its agent had a bundle that is gone since", async () => {
  const { context, engine, chat } = await working(() => ({ text: "Hello.", usage }));
  const { runId } = await call(router.jobs.start, { triggerId: chat.id }, { context });
  await engine.stop();
  // As one made before migration 0099 is: it took the bundle from the agents, not from their Jobs.
  await context.db.update(db.runs).set({ snapshot: sql`jsonb_set(${db.runs.snapshot}, '{bundles}', '["inbox", "data"]')` });
  const { history, its, repairs } = await exported(context);
  expect(history.jobs.find((j) => j.id === its("jobs", runId))!.agent!.bundles).toEqual(["data"]);
  expect(repairs).toMatchObject([{ kind: "jobs", id: its("jobs", runId), at: "agent.bundles", change: "removed" }]);
});

test("a plugin's newer version Stem read, with the fix it drafted, and a person's limit on their plan their Job goes past", async () => {
  let edit: Record<string, string> = {};
  const { context, engine, agent, once } = await working(
    () => ({ toolCalls: [{ id: "n1", name: "notes_propose", args: { outcome: "Plain words", difference: "It writes plainly now.", edits: [edit] } }], usage }),
    () => ({ text: "Drafted.", usage }),
  );
  const { harnessId } = agent;
  const app = { ...context, gitFileUrls: true };
  const fx = lawFirmMarket();
  onTestFinished(() => fx.remove());
  const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: app });
  await call(router.agents.ensureAssistant, { harnessId }, { context: app });
  const entry = { marketplaceId: market.id, entryName: "law-firm" };
  const { reviewed } = await call(router.plugins.preview, entry, { context: app });
  const setup = { primitives: ["Clients", "Matters", "Research"], agents: [{ name: "Drafting", harnessId }] };
  const { pluginId } = await call(router.plugins.install, { ...entry, reviewed, setup }, { context: app });
  const [drafting] = await context.db.select().from(db.agents).where(eq(db.agents.pluginComponent, "Drafting"));
  await context.db.insert(db.agentConsults).values({ agentId: agent.id, consultedId: drafting!.id });
  await call(router.plugins.setReleaseNotes, { on: true }, { context: app });
  edit = { use: `agent:${agent.id}`, field: "instructions", value: "Be brief and plain.", answers: `agent:${drafting!.id}` };
  const file = "com.dispand/agents/drafting.md";
  const sha = fx.plugin.commit({ [file]: lawFirm()[file]!.replace(/\n---\n[\s\S]*$/, "\n---\nPlain words.\n"), "CHANGELOG.md": "# Changelog\n\nPlain words." });
  await inScope(SYSTEM, () => followPlugins(app, new Date()));
  const [run] = await context.db.select().from(db.runs);
  await once(run!.id, (r) => r.status === "succeeded");
  await engine.stop();
  const until = new Date("2099-01-01T00:00:00Z");
  await context.db.update(db.runs).set({ planOverrideUntil: until });
  const { history, its, plugins, repairs } = await exported(app);
  const [plugin, reading] = [its("plugins", pluginId), its("releaseNotes", (await context.db.select().from(db.pluginReadings))[0]!.id)];
  expect(plugins[0]).toMatchObject({ version: "1.0.0" });
  expect(history.jobs).toMatchObject([
    { cause: { kind: "notes", pluginId: plugin }, trigger: { type: "notes", readingId: reading }, planOverrideUntil: until.toISOString() },
  ]);
  const [used, answered_] = [inCode(its("agents", agent.id)), `agent:${inCode(its("agents", drafting!.id))}`];
  expect(history.releaseNotes).toMatchObject([
    {
      ...{ id: reading, pluginId: plugin, sha, status: "drafted", uses: [{ element: answered_, user: used, via: "consults" }], changed: [answered_] },
      shown: [{ text: `agent:${used}|instructions` }],
    },
  ]);
  expect(history.proposals).toMatchObject([
    {
      status: "draft",
      notes: { readingId: reading, sha, edits: [{ kind: "agent", useId: its("agents", agent.id), before: "Be brief.", answers: answered_ }] },
    },
  ]);
  expect(repairs).toEqual([]);
});

test("a Job that left nothing where its trigger asks, run again, one tried by a person, and the note one left", async () => {
  const { context, engine, agent, once } = await working(
    () => ({ text: "Done.", usage }),
    () => ({ text: "Done.", usage }),
    () => ({ toolCalls: [{ id: "call-1", name: "notes_leave", args: { text: "Nothing to add today." } }], usage }),
    () => ({ text: "Done.", usage }),
  );
  const table = await call(router.tables.create, { name: "Leads" }, { context });
  const made = (name: string, config: TriggerConfig) =>
    call(router.triggers.create, { agentId: agent.id, name, instructions: "Work.", config, doneWhen: { wroteIn: table.id } }, { context });
  const button = await made("Button", { kind: "manual", placement: "button" });
  const daily = await made("Daily", { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" });
  const failed = (runId: string) => once(runId, (run) => run.status === "failed");
  const { runId: first } = await call(router.jobs.start, { triggerId: button.id }, { context });
  await failed(first);
  const { runId: again } = await call(router.jobs.rerun, { runId: first }, { context });
  await failed(again);
  const { runId: tried } = await call(router.jobs.try, { triggerId: daily.id }, { context });
  await failed(tried);
  await engine.stop();
  const { history, its, repairs } = await exported(context);
  const jobOf = (id: string) => history.jobs.find((j) => j.id === its("jobs", id))!;
  const doneWhen = { wroteInId: its("tables", table.id), rowMeets: null };
  expect(jobOf(first)).toMatchObject({ status: "failed", rerunOfId: null, trial: false, doneWhen });
  expect(jobOf(again)).toMatchObject({ rerunOfId: its("jobs", first), byOther: false, doneWhen });
  expect(jobOf(tried)).toMatchObject({ trial: true, steeredAt: expect.any(String), doneWhen });
  expect(history.notes).toMatchObject([
    { jobId: its("jobs", tried), addresseeId: its("people", context.ownerId), text: "Nothing to add today.", readAt: null },
  ]);
  expect(history.audit.find((a) => a.action === "job.rerun")!.details).toMatchObject({ rerunOfJobId: its("jobs", first) });
  expect(repairs).toEqual([]);
});

test("a widget added below one that is as low on its page as a person may drag it", async () => {
  const { context, engine, trigger, chat } = await working();
  const { id: pageId } = await call(router.pages.create, { title: "Long" }, { context });
  const widget = (triggerId: string) => call(router.widgets.create, { pageId, type: "trigger-form", triggerId } as never, { context });
  const { id: i } = await widget(chat.id);
  await call(router.widgets.saveLayout, { pageId, layouts: { lg: [{ i, x: 0, y: 10_000, w: 12, h: 11 }] } }, { context });
  await widget((await trigger("Button", { kind: "manual", placement: "button" })).id);
  await engine.stop();
  const { history } = await exported(context);
  expect(history.widgets.map((w) => w.layout.lg.y)).toEqual([10_000, 10_011]);
});

test("a finished Job with a question answered, a shared conversation, and what they spent under budgets, one of a trigger deleted since", async () => {
  const ask = { questions: [{ question: "Which?", header: "Pick", options: [{ label: "A" }, { label: "B" }], multiSelect: false }] };
  const { context, engine, agent, trigger, chatOf, answered, once } = await working(
    () => ({ toolCalls: [{ id: "call-1", name: "ask_user", args: ask }], usage }),
    () => ({ text: "A it is.", usage }),
    () => ({ text: "Hello.", usage }),
    () => ({ text: "Hello all.", usage }),
  );
  const button = await trigger("Button", { kind: "manual", placement: "button" });
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "month", cents: 500 } }, { context });
  await call(router.spending.setBudget, { scope: "trigger", triggerId: button.id, budget: { period: "month", cents: 300 } }, { context });
  const { runId } = await call(router.jobs.start, { triggerId: button.id }, { context });
  const question = await pendingQuestion(engine, runId);
  await call(router.questions.answer, { questionId: question.id, answer: { kind: "choice", answers: { "Which?": "A" } } }, { context });
  await once(runId, (run) => run.status === "succeeded");
  const shared = await chatOf(context);
  await call(router.runs.sendChat, { runId: shared, text: "Hi" }, { context });
  await answered(shared, 2);
  await engine.idle();
  await call(router.runs.share, { runId: shared, version: 0 }, { context });
  await call(router.triggers.delete, { id: button.id }, { context });

  // What the engine still writes is written: an export reads one moment.
  await engine.stop();
  const { history, its, budgets } = await exported(context);
  const of = its("jobs", runId);
  expect(history.jobs.find((j) => j.id === of)).toMatchObject({ conversationId: null, status: "succeeded", triggerId: null, madeBy: { name: "Button" } });
  expect(history.jobs.find((j) => j.id === its("jobs", shared))!.sharedAt).not.toBeNull();
  expect(history.questions.find((q) => q.jobId === of)).toMatchObject({
    status: "answered",
    answer: { kind: "choice", answers: [{ question: "Which?", picked: "A" }] },
    answeredBy: { type: "user", personId: its("people", context.ownerId) },
  });
  // The deleted trigger is one thing everywhere it is still named: its budget, what it spent, its calls and its Job.
  const [ended] = history.endedBudgets;
  expect(ended).toMatchObject({ name: "Button", kind: "budget", cents: 300 });
  expect(history.jobs.find((j) => j.id === of)!.madeBy!.triggerId).toBe(ended!.triggerId);
  const calls = history.calls.filter((c) => c.jobId === of);
  expect(calls.map((c) => [c.triggerId, c.inputTokens, c.outputTokens])).toEqual([
    [ended!.triggerId, 1000, 100],
    [ended!.triggerId, 1000, 100],
  ]);
  const sum = (held: { costMicros: number }[]) => held.reduce((n, c) => n + c.costMicros, 0);
  expect(history.spending.find((s) => s.triggerId === ended!.triggerId && s.period === "month")!.settledMicros).toBe(sum(calls));
  const month = history.spending.find((s) => s.agentId === its("agents", agent.id) && s.period === "month")!;
  expect(month.settledMicros).toBe(sum(history.calls));
  expect(budgets.map((b) => b.agentId)).toEqual([its("agents", agent.id)]);
  // Each row of the Audit, in its order, by the names it has.
  const rows = await context.db.select().from(db.audit).orderBy(asc(db.audit.at), asc(db.audit.id));
  expect(history.audit.map((a) => a.action)).toEqual(rows.map((r) => r.action));
  expect(history.audit.find((a) => a.action === "job.created" && a.jobId === of)).toMatchObject({ resource: "job", resourceId: of });

  // Once retention took what they held, their records still travel.
  await context.db
    .update(db.runs)
    .set({ finishedAt: new Date("2025-01-01T00:00:00Z"), createdAt: new Date("2025-01-01T00:00:00Z") })
    .where(eq(db.runs.id, runId));
  await context.db
    .update(db.stepRuns)
    .set({ lastActivityAt: new Date("2025-01-01T00:00:00Z"), finishedAt: new Date("2025-01-01T00:00:00Z") })
    .where(eq(db.stepRuns.runId, runId));
  await context.db
    .update(db.messages)
    .set({ createdAt: new Date("2025-01-01T00:00:00Z") })
    .where(eq(db.messages.runId, runId));
  expect(await removeRunContent(context.db, runId, new Date())).toBe(true);
  const emptied = await exported(context);
  expect(emptied.history.jobs.find((j) => j.id === emptied.its("jobs", runId))!.contentRemovedAt).not.toBeNull();
  expect(emptied.history.messages.filter((m) => m.jobId === emptied.its("jobs", runId)).every((m) => m.text === "")).toBe(true);
});

test("models of the longest names the product takes: a harness's, chosen by a rule, and the one a person or an agent picks", async () => {
  const { context, engine, harness, agent, trigger, chatOf, answered, once } = await working(
    ...Array.from({ length: 4 }, () => () => ({ text: "Done.", usage })),
  );
  const [long, picked] = ["m".repeat(200), "p".repeat(100)];
  const fields = { type: "cloud" as const, name: "n".repeat(100), kind: "openai-compatible" as const, baseUrl: "https://llm.example.com/v1", systemPrompt: "" };
  await expect(call(router.harnesses.update, { ...fields, id: harness.id, model: `${long}m` }, { context })).rejects.toThrow();
  await call(router.harnesses.update, { ...fields, id: harness.id, model: long }, { context });
  const price = { inputMicros: 1e6, outputMicros: 1e6, cacheReadMicros: 1e6, cacheWriteMicros: 1e6 };
  for (const model of [long, picked]) await context.db.insert(db.modelPrices).values({ harnessId: harness.id, model, ...price });
  const button = await trigger("Button", { kind: "manual", placement: "button" });
  const named = { id: agent.id, name: "Clerk", harnessId: harness.id, systemPrompt: "" };
  const ended = async () => {
    const { runId } = await call(router.jobs.start, { triggerId: button.id }, { context });
    await once(runId, (run) => run.status === "succeeded");
    return runId;
  };
  // Matched by tags, then the agent's own.
  const modelRule = { v: 1 as const, class: [], provider: [], billing: [], harness: [harness.id], effort: null };
  await call(router.agents.update, { ...named, modelRule }, { context });
  const byRule = await ended();
  await expect(call(router.agents.update, { ...named, modelRule: null, model: `${picked}p` }, { context })).rejects.toThrow();
  await call(router.agents.update, { ...named, modelRule: null, model: picked }, { context });
  const byAgent = await ended();
  // A person's, for one conversation.
  const chatSelection = { harnessId: harness.id, model: picked, effort: null };
  const byPerson = await chatOf(context, { chatSelection });
  await call(router.runs.sendChat, { runId: byPerson, text: "Hi" }, { context });
  await answered(byPerson, 2);
  await engine.idle();

  await engine.stop();
  const { history, harnesses, agents, its, repairs } = await exported(context);
  expect(repairs).toEqual([]);
  expect(harnesses[0]!.model).toBe(long);
  expect(agents.find((a) => a.id === its("agents", agent.id))!.model).toBe(picked);
  const stepOf = (runId: string) => history.steps.find((s) => s.jobId === its("jobs", runId) && s.sessionId !== null)!;
  expect(stepOf(byRule)).toMatchObject({ matched: { model: long }, harness: { model: long } });
  expect(stepOf(byAgent)).toMatchObject({ matched: null, harness: { model: picked } });
  expect(history.jobs.find((j) => j.id === its("jobs", byAgent))!.agent!.model).toBe(picked);
  expect(stepOf(byPerson)).toMatchObject({ chatSelection: { model: picked }, harness: { model: picked } });
  for (const [runId, ...models] of [
    [byRule, long],
    [byAgent, picked],
    [byPerson, picked, picked],
  ] as const) {
    expect(history.sessions.find((s) => s.stepId === stepOf(runId).id)!.model).toBe(models[0]);
    expect(history.calls.filter((c) => c.jobId === its("jobs", runId)).map((c) => c.model)).toEqual(models);
  }
});

test("a deleted workflow with a past run, fires of a schedule and of a change, and a person's page with a widget of each type", async () => {
  const { context, trigger, chat, agent, engine } = await working(() => ({ text: "Done.", usage }));
  const table = await call(router.tables.create, { name: "Deals" }, { context });
  const stage = await call(router.fields.create, { tableId: table.id, name: "Stage", type: "text" }, { context });
  const logo = await call(router.fields.create, { tableId: table.id, name: "Logo", type: "attachment" }, { context });
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context });
  const watch = await trigger("On change", { kind: "primitive", tableId: table.id, operations: ["created"] });
  const weekly = await trigger("Mondays", { kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" });
  const def = {
    trigger: { type: "manual" as const, field: { id: "start", key: "start", type: "button" as const, label: "Start" } },
    steps: [
      {
        ...{ id: "add", key: "add", name: "Add", type: "data" as const, action: "create-row" as const, tableId: table.id },
        inputs: [{ fieldId: stage.id, source: { type: "value" as const, value: "Won" } }],
      },
    ],
    edges: [{ from: "start", to: "add" }],
  };
  const workflow = async (name: string) => {
    const { id } = await call(router.workflows.create, { name }, { context });
    await call(router.workflows.update, { id, name, def }, { context });
    return id;
  };
  const [old, kept] = [await workflow("Old"), await workflow("Kept")];
  const { runId } = await call(router.runs.start, { workflowId: old }, { context });
  await runEnded(engine, runId);
  await call(router.workflows.delete, { id: old }, { context });
  const { id: pageId } = await call(router.pages.create, { title: "Mine" }, { context });
  const widget = (input: object) => call(router.widgets.create, { pageId, ...input } as never, { context });
  await widget({ type: "workflow-form", workflowId: kept });
  await widget({ type: "trigger-form", triggerId: chat.id });
  await widget({ type: "grid", tableId: table.id, config: { fieldIds: [stage.id], coverFieldId: logo.id } });
  await widget({ type: "table", tableId: table.id, config: { fieldIds: [stage.id, logo.id], sort: { fieldId: stage.id, dir: "asc" } } });
  await call(router.fields.delete, { id: logo.id }, { context });
  await context.db
    .update(db.triggers)
    .set({ nextFireAt: new Date(Date.now() - 1000), lastCheckedAt: new Date(Date.now() - 8 * 24 * 3600_000) })
    .where(eq(db.triggers.id, weekly.id));
  const scheduler = new Scheduler(context.db, engine);
  await scheduler.claim();
  await engine.idle();

  // What the engine still writes is written: an export reads one moment.
  await engine.stop();
  const { history, its, workflows, rows } = await exported(context);
  const [gone] = history.deletedWorkflows;
  expect(gone).toMatchObject({ name: "Old" });
  expect(workflows.map((w) => w.name)).toEqual(["Kept"]);
  const run = history.jobs.find((j) => j.id === its("jobs", runId))!;
  expect(run).toMatchObject({ source: "workflow", workflowId: gone!.id, status: "succeeded", conversationId: null });
  // The version it ran, its step naming the table by the archive's id; and the step's row, by its text.
  const version = history.versions.find((v) => v.workflowId === gone!.id && v.version === run.version)!;
  expect(version.def.steps).toMatchObject([{ tableId: its("tables", table.id), inputs: [{ fieldId: its("fields", stage.id) }] }]);
  const added = history.steps.find((s) => s.jobId === run.id && s.nodeId === "add")!;
  expect(added.outputs!.some((o) => String(o.value).includes(inCode(rows[0]!.id)))).toBe(true);
  const changed = history.events.find((e) => e.about.kind === "row")!;
  expect(changed).toMatchObject({ about: { tableId: its("tables", table.id), rowId: rows[0]!.id }, actor: { type: "step", jobId: run.id, stepId: added.id } });
  const [fired] = history.eventFires;
  expect(fired).toMatchObject({ triggerId: its("triggers", watch.id), eventId: changed.id, status: "started" });
  expect(history.jobs.find((j) => j.id === fired!.jobId)).toMatchObject({ cause: { kind: "event", eventId: changed.id }, agentId: its("agents", agent.id) });
  expect(history.fires).toMatchObject([{ triggerId: its("triggers", weekly.id), workflowId: null, status: "started" }]);
  // Hers alone: her page, its widgets, its pin. The field deleted since left them.
  const owner = its("people", context.ownerId);
  expect(history.ownPages).toMatchObject([{ title: "Mine", ownerId: owner }]);
  expect(history.pins).toMatchObject([{ pageId: history.ownPages[0]!.id, personId: owner }]);
  const fields = [its("fields", stage.id)];
  expect(history.widgets).toMatchObject([
    { type: "workflow-form", workflowId: its("workflows", kept) },
    { type: "trigger-form", triggerId: its("triggers", chat.id) },
    { type: "grid", tableId: its("tables", table.id), fieldIds: fields, coverFieldId: null },
    { type: "table", tableId: its("tables", table.id), fieldIds: fields, sort: { fieldId: fields[0], dir: "asc" } },
  ]);
});

test("a plugin's table whose new parent waits for a table the update adds, updated with its default ticks, then offered again", async () => {
  const { context, agent } = await workspace();
  const definition = (parent: string, required = true) =>
    JSON.stringify({
      ...{ name: "Deals", primitive: true, parent: { field: parent, required } },
      fields: [
        { name: "Name", type: "text" },
        { name: parent, type: "reference", references: parent === "Company" ? "Companies" : "Accounts" },
      ],
    });
  const own = (name: string) => JSON.stringify({ name, primitive: true, fields: [{ name: "Name", type: "text" }] });
  const file = (name: string) => `com.dispand/primitives/${name}.json`;
  const standard = JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "crm", version: "1.0.0" });
  const { plugin, ref } = await market(context, {
    "plugin.json": standard,
    [file("companies")]: own("Companies"),
    [file("deals")]: definition("Company", false),
  });
  const { pluginId } = await installReviewed(context, { ...ref });
  const [stored] = await context.db.select().from(db.plugins).where(eq(db.plugins.id, pluginId));
  // As its setup makes them, each through the procedures of the grid.
  const made: Record<string, string> = {};
  for (const table of stored!.definitions.primitives.toSorted((a) => (a.name === "Companies" ? -1 : 1))) {
    const pluginElement = { pluginId, component: table.name, definition: table };
    const { id, fields } = await call(router.tables.create, { name: table.name }, { context: { ...context, pluginElement } as never });
    made[table.name] = id;
    await context.db.update(db.fields).set({ pluginField: "Name" }).where(eq(db.fields.id, fields[0]!.id));
    await call(router.tables.setPrimitive, { id, primitive: true }, { context });
  }
  const element = { ...context, pluginElement: { pluginId, component: "Company" } } as never;
  await call(router.fields.create, { tableId: made.Deals!, name: "Company", type: "reference", referencesTableId: made.Companies! }, { context: element });
  await call(router.tables.setPrimitive, { id: made.Deals!, primitive: true, parent: { tableId: made.Companies!, required: false } }, { context });
  expect(agent.id).toBeTruthy();

  plugin.commit({ [file("deals")]: definition("Account", false), [file("accounts")]: own("Accounts") });
  const { reviewed, tables } = await call(router.plugins.updatePreview, { id: pluginId }, { context });
  const changes = tables.find((t) => t.tableId === made.Deals)!.changes;
  expect(changes.map((c) => [c.key, c.ticked, c.waiting])).toEqual([
    ["add:Account", false, "Accounts"],
    ["remove:Company", false, undefined],
    ["parent", false, "Accounts"],
  ]);
  const ticks = changes.filter((c) => c.ticked).map((c) => c.key);
  await call(router.plugins.update, { id: pluginId, reviewed, tables: { [made.Deals!]: ticks } }, { context });
  const kept = async () => (await context.db.select().from(db.tables).where(eq(db.tables.id, made.Deals!)))[0]!.definition!;
  // The parent it keeps still names a field of it, and what waits is offered again once the table is there.
  expect(await kept()).toMatchObject({ parent: { field: "Company" }, fields: [{ name: "Name" }, { name: "Company" }] });
  expect(shapeProblem(await kept())).toBeNull();
  const { pluginTables, repairs, its } = await exported(context);
  expect(pluginTables.find((t) => t.tableId === its("tables", made.Deals!))!.definition).toEqual(await kept());
  expect(repairs).toEqual([]);
  // As its setup makes it: one of a person's own by that name isn't the plugin's.
  const accounts = { ...context, pluginElement: { pluginId, component: "Accounts" } } as never;
  await call(router.tables.create, { name: "Accounts" }, { context: accounts });
  const again = await call(router.plugins.updatePreview, { id: pluginId }, { context });
  expect(again.tables.find((t) => t.tableId === made.Deals)!.changes.map((c) => [c.key, c.waiting, c.stale])).toEqual([
    ["add:Account", undefined, undefined],
    ["remove:Company", undefined, undefined],
    ["parent", undefined, undefined],
  ]);

  // One an update kept before, whose parent names a field it doesn't have: the product runs with it, and so it travels.
  const before = { ...(await kept()), fields: [{ name: "Name", type: "text" as const }] };
  expect(shapeProblem(before)).not.toBeNull();
  await context.db.update(db.tables).set({ definition: before }).where(eq(db.tables.id, made.Deals!));
  expect((await call(router.plugins.updatePreview, { id: pluginId }, { context })).tables).not.toEqual([]);
  const old = await exported(context);
  expect(old.pluginTables.find((t) => t.tableId === old.its("tables", made.Deals!))!.definition).toEqual(before);
  expect(old.repairs).toEqual([]);
});

test("a plugin's table of 200 fields whose update names another parent, of which a manager ticks only the old one's removal", async () => {
  const { context } = await workspace();
  const others = Array.from({ length: MAX_FIELDS - 2 }, (_, i) => ({ name: `F${i}`, type: "text" as const }));
  const definition = (parent: string, references: string) =>
    JSON.stringify({
      ...{ name: "Deals", primitive: true, parent: { field: parent, required: false } },
      fields: [{ name: "Name", type: "text" }, { name: parent, type: "reference", references }, ...others],
    });
  const own = (name: string) => JSON.stringify({ name, primitive: true, fields: [{ name: "Name", type: "text" }] });
  const file = (name: string) => `com.dispand/primitives/${name}.json`;
  const standard = JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "crm", version: "1.0.0" });
  const { plugin, ref } = await market(context, {
    ...{ "plugin.json": standard, [file("companies")]: own("Companies"), [file("accounts")]: own("Accounts") },
    [file("deals")]: definition("Company", "Companies"),
  });
  const { pluginId } = await installReviewed(context, { ...ref });
  const [stored] = await context.db.select().from(db.plugins).where(eq(db.plugins.id, pluginId));
  const made: Record<string, string> = {};
  for (const table of stored!.definitions.primitives.toSorted((a, b) => a.fields.length - b.fields.length)) {
    const pluginElement = { pluginId, component: table.name, definition: table };
    const { id, fields } = await call(router.tables.create, { name: table.name }, { context: { ...context, pluginElement } as never });
    made[table.name] = id;
    await context.db.update(db.fields).set({ pluginField: "Name" }).where(eq(db.fields.id, fields[0]!.id));
    await call(router.tables.setPrimitive, { id, primitive: true }, { context });
  }
  const field = (name: string, more: object) =>
    call(router.fields.create, { tableId: made.Deals!, name, ...more } as never, {
      context: { ...context, pluginElement: { pluginId, component: name } } as never,
    });
  await field("Company", { type: "reference", referencesTableId: made.Companies! });
  for (const { name, type } of others) await field(name, { type });
  await call(router.tables.setPrimitive, { id: made.Deals!, primitive: true, parent: { tableId: made.Companies!, required: false } }, { context });

  plugin.commit({ [file("deals")]: definition("Account", "Accounts") });
  const { reviewed } = await call(router.plugins.updatePreview, { id: pluginId }, { context });
  // Refused, as it is still the parent: it is offered again.
  await call(router.plugins.update, { id: pluginId, reviewed, tables: { [made.Deals!]: ["remove:Company"] } }, { context });
  const [deals] = await context.db.select().from(db.tables).where(eq(db.tables.id, made.Deals!));
  expect(deals!.definition!.fields).toHaveLength(MAX_FIELDS + 1);
  const { pluginTables, repairs, its } = await exported(context);
  expect(pluginTables.find((t) => t.tableId === its("tables", made.Deals!))!.definition).toEqual(deals!.definition);
  expect(repairs).toEqual([]);

  // The most one may keep: each field of the old one beside as many new ones, all with as many choices as a field has.
  const choices = Array.from({ length: MAX_CHOICES }, (_, i) => ({ id: `c${i}`, label: `Choice ${i}` }));
  const fields = Array.from({ length: 2 * MAX_FIELDS }, (_, i) => ({ name: `F${i}`, type: "single-select" as const, choices }));
  const most = { name: "Deals", primitive: true, fields };
  await context.db.update(db.tables).set({ definition: most }).where(eq(db.tables.id, made.Deals!));
  const full = await exported(context);
  expect(full.pluginTables.find((t) => t.tableId === full.its("tables", made.Deals!))!.definition).toEqual(most);
});

test("how people sign in, a runner's token, a subscription, a connected app and notifications, as the product made each", async () => {
  const base = await ownerContext();
  const auth = createAuth(base.db, {
    ...{ baseURL: "https://dispand.example.com", secret: "test-secret-test-secret-test-secret", rateLimit: false },
    fetchClientDocument: async (input) =>
      Response.json({
        ...{ client_id: input instanceof Request ? input.url : String(input), client_name: "An app", redirect_uris: [CALLBACK] },
        ...{ token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
      }),
  });
  const context = { ...base, auth };
  await personContext(context, "bob", "member");
  await call(router.organization.archiveMember, { userId: "bob" }, { context: inOrganization(context) });
  await call(router.organization.setRetention, { personDays: 30, auditDays: 400, contentDays: 45 }, { context: inOrganization(context) });
  await auth.api.updateUser({ body: { image: "https://example.com/ada.png", language: "fr", lastWorkspaceId: context.workspaceId }, headers: context.headers });

  // Ada's own subscription on the runner's Codex, and a Job of hers that spends it.
  const { runnerId, token } = await runnerWithClis(context);
  const { challenge } = await call(router.runners.startEnrollment, { runnerId }, { context });
  const place = { id: runnerId, organizationId: context.organizationId, workspaceId: context.workspaceId };
  const enrolled = await confirmEnrollment(context.db, place, { harness: "codex", identity: `sha256:${"a".repeat(64)}`, challenge });
  // As the hub keeps a runner's report of them.
  await context.db.insert(db.subscriptionLimits).values({
    ...{ enrollmentId: enrolled!, workspaceId: context.workspaceId, userId: context.ownerId, reportedAt: new Date() },
    limits: { windows: [{ minutes: 300, usedPercent: 40 }], reached: false },
  });
  const harness = await call(router.harnesses.create, { name: "Codex", runnerId, kind: "codex", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  const button = { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual" as const, placement: "button" as const } };
  const trigger = await call(router.triggers.create, button, { context });
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());

  // A browser that gets her questions, told of the one the Job asks, and so is she by e-mail.
  await context.db.update(db.user).set({ emailVerified: true }).where(eq(db.user.id, context.ownerId));
  await context.db.insert(db.notificationSettings).values({ userId: context.ownerId, note: true, email: true, emailOnAt: new Date(0) });
  const endpoint = "https://push.example.com/a-capability";
  await call(router.push.subscribe, { endpoint, keys: { p256dh: "p256dh-key", auth: "auth-key" }, language: "fr" }, { context });
  const by = { ownerId: context.ownerId, agentId: agent.id, triggerId: trigger.id };
  const runId = await context.db.transaction((tx) => engine.createJob(tx, { ...by, cause: { kind: "user", depth: 0 }, firing: { type: "manual" } }));
  await engine.continueRun(runId);
  const asks = { kind: "choice" as const, questions: [{ question: "Which?", header: "Pick", multiSelect: false, options: [{ label: "A" }] }] };
  await engine.onHarnessEvent(adapter.starts[0]!.start.sessionId, { type: "question", questionId: "rq", payload: asks }, { runnerId, seq: 1 });
  const [sent, mailed]: [string[], string[]] = [[], []];
  const send = (subscription: { endpoint: string }) => Promise.resolve(sent.push(subscription.endpoint));
  const sender = new PushSender(context.db, engine, context.secrets, {
    ...{ subject: "mailto:push@example.com", send },
    email: { appUrl: "https://dispand.example.com", send: ({ to }) => Promise.resolve(void mailed.push(to)) },
  });
  onTestFinished(() => sender.stop());
  await sender.flush();
  expect([sent, mailed.length]).toEqual([[endpoint], 1]);

  // An app she connects, whose first refresh token is rotated.
  const app = { ...context, authDb: context.db, rateLimits: memoryRateLimits(), appUrl: "https://dispand.example.com" };
  const verifier = "v".repeat(43);
  const [client, resource] = ["https://app.example.com/client.json", `${app.appUrl}/mcp`];
  const request = {
    ...{ response_type: "code", client_id: client, redirect_uri: CALLBACK, scope: "offline_access", resource, code_challenge_method: "S256" },
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
  const begun = beginConnect(app, new URL(`${app.appUrl}/connect/authorize?${new URLSearchParams(request).toString()}`), null)!;
  const cookie = `${context.headers.get("cookie")}; ${begun.setCookies[0]!.split(";")[0]}`;
  const pressed = await pressConnect(app, begun.handle, new Headers({ cookie, origin: app.appUrl }), { workspaceId: context.workspaceId });
  const code = new URL((pressed as { url: string }).url).searchParams.get("code")!;
  const http = connectorAuthHandler((r) => auth.handler(r), app);
  const tokens = async (body: Record<string, string>) => {
    const headers = { "content-type": "application/x-www-form-urlencoded" };
    const url = `${app.appUrl}/api/auth/oauth2/token`;
    const answer = await http(new Request(url, { method: "POST", headers, body: new URLSearchParams({ client_id: client, ...body }) }));
    expect(answer.status).toBe(200);
    return (await answer.json()) as { access_token: string; refresh_token: string };
  };
  const first = await tokens({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, code_verifier: verifier, resource });
  const second = await tokens({ grant_type: "refresh_token", refresh_token: first.refresh_token });

  await engine.stop();
  await call(router.spending.setPlanLimit, { enrollmentId: enrolled!, window: "300", percent: 80 }, { context });
  await call(router.runners.setPlanLimit, { runnerId, harness: "codex", window: "10080:Opus", percent: 60 }, { context });
  const { address, people, runners, secrets, install, history, archive, its, repairs } = await exported(context);
  expect(repairs).toEqual([]);
  expect(address).toBe("https://dispand.example.com");
  const [ada, bob] = [its("people", context.ownerId), its("people", "bob")];
  expect(people.find((p) => p.id === ada)).toMatchObject({
    ...{ organizationRole: "owner", image: "https://example.com/ada.png", language: "fr", lastHere: true, archived: null },
  });
  expect(people.find((p) => p.id === bob)).toMatchObject({ organizationRole: null, archived: { here: true } });
  expect(install.organizations).toMatchObject([{ personRetentionDays: 30, auditRetentionDays: 400, contentRetentionDays: 45 }]);
  // Her password still opens her account.
  const account = install.accounts.find((a) => a.personId === ada)!;
  expect(account).toMatchObject({ providerId: "credential", accountId: null });
  expect(await (await base.auth.$context).password.verify({ hash: account.password!, password: "correct horse battery" })).toBe(true);
  // The runner's token is the one whose hash it has.
  const machine = its("runners", runnerId);
  expect(runners).toMatchObject([{ id: machine, ownerId: ada, lastSeq: 0, revokedAt: null }]);
  const runnerHash = createHash("sha256").update(token).digest("hex");
  expect(secrets).toContainEqual({ id: expect.any(String), runnerId: machine, field: "runnerTokenHash", value: runnerHash });
  // The subscription, everywhere the history names it, and what lets the Job's step spend it.
  const [enrollment] = install.enrollments;
  expect(install.enrollments).toMatchObject([{ runnerId: machine, personId: ada, harness: "codex", limits: { windows: [{ minutes: 300, resetsAt: null }] } }]);
  expect(install.planCaps).toMatchObject([{ personId: ada, harness: "codex", caps: [{ window: "300", percent: 80 }] }]);
  expect(runners[0]!.planCaps).toEqual({ "claude-code": [], codex: [{ window: "10080:Opus", percent: 60 }] });
  // Her runner keeps it by its id there, and takes no other.
  expect(enrollment!.enrolledAs).toBe(enrolled);
  const step = history.steps.find((s) => s.jobId === its("jobs", runId) && s.placement !== null)!;
  expect(step.placement).toEqual({ kind: "personal", enrollmentId: enrollment!.id, personId: ada });
  expect(install.personalGrants).toMatchObject([{ stepId: step.id, runnerId: machine, enrollmentId: enrollment!.id, personId: ada }]);
  expect(history.audit.find((a) => a.action === "job.grantIssued")!.details).toMatchObject({
    ...{ grantId: install.personalGrants[0]!.id, enrollmentId: enrollment!.id },
  });
  // The app's connection, with the tokens it holds: one rotated, by the grant they are of.
  expect(install.clients).toMatchObject([{ identifier: client, name: "An app", redirectUris: [CALLBACK], secret: null }]);
  const [connection] = install.connections;
  expect(install.connections).toMatchObject([{ personId: ada, clientId: install.clients[0]!.id, label: "app.example.com", endedAt: null }]);
  expect(history.audit.find((a) => a.action === "connector.granted")!.resourceId).toBe(connection!.id);
  const refresh = (t: string) => install.refreshTokens.find((held) => held.hash === storedToken(t, REFRESH_PREFIX))!;
  expect(refresh(first.refresh_token)).toMatchObject({
    connectionId: connection!.id,
    personId: ada,
    revoked: expect.any(String),
    rotatedAt: expect.any(String),
  });
  expect(refresh(second.refresh_token)).toMatchObject({ connectionId: connection!.id, clientId: install.clients[0]!.id, revoked: null });
  const access = install.accessTokens.find((t) => t.hash === storedToken(second.access_token))!;
  expect(access).toMatchObject({ connectionId: connection!.id, resources: [`${address}/mcp`], refreshTokenId: refresh(second.refresh_token).id });
  // The key pair every browser subscribed with, opened, and the question this one was told of.
  const { privateKey, publicKey } = await vapidKeys(context.db, context.secrets);
  expect(install.pushKeys).toMatchObject([{ publicKey, privateKey }]);
  expect(install.pushSubscriptions).toMatchObject([{ personId: ada, endpoint, keys: { p256dh: "p256dh-key", auth: "auth-key" }, language: "fr" }]);
  expect(install.pushDeliveries).toMatchObject([{ aboutId: history.questions[0]!.id, subscriptionId: install.pushSubscriptions[0]!.id }]);
  expect(install.notificationSettings).toMatchObject([{ personId: ada, jobFailed: true, note: true, email: true, emailOnAt: new Date(0).toISOString() }]);
  expect(install.emailSends).toMatchObject([{ personId: ada }]);
  expect(install.emailDeliveries).toMatchObject([{ aboutId: history.questions[0]!.id, personId: ada }]);
  // Every one of those is in the secrets' folder alone, and no token itself is anywhere.
  const held = [account.password!, runnerHash, access.hash!, refresh(second.refresh_token).hash, privateKey, endpoint];
  const never = [token, first.access_token, second.access_token, second.refresh_token, context.ownerId, begun.handle];
  for (const [name, bytes] of archive.bytes) {
    const text = Buffer.from(bytes)
      .toString()
      .replaceAll(/"runKey":"[^"]*"/g, "");
    for (const value of never) expect(text.includes(value), name).toBe(false);
    if (!name.startsWith("secrets/")) for (const value of held) expect(text.includes(value), name).toBe(false);
  }

  // A runner revoked has no token to come back with; a subscription ended is no more.
  const spare = await runnerWithClis(context, "Spare");
  await call(router.runners.revoke, { runnerId: spare.runnerId }, { context: { ...context, engine } });
  await call(router.runners.endSubscription, { enrollmentId: enrolled! }, { context });
  const after = await exported(context);
  expect(after.runners.find((r) => r.name === "Spare")!.revokedAt).toEqual(expect.any(String));
  expect(after.secrets.flatMap((s) => (s.field === "runnerTokenHash" ? [s.runnerId] : []))).toEqual([after.its("runners", runnerId)]);
  expect(after.install.enrollments).toEqual([]);
  // What the history named by it is gone, one thing everywhere.
  const gone = after.history.steps.find((s) => s.placement !== null)!.placement;
  expect(gone).toMatchObject({ enrollmentId: expect.stringMatching(/^x\d+$/) });
});

test("an app a member connects whose keys hold what JSON writes and no JSON of the database can", async () => {
  const base = await ownerContext();
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const client = "https://app.example.com/client.json";
  const keys = (note: string) => ({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: note }] });
  const auth = createAuth(base.db, {
    ...{ baseURL: "https://dispand.example.com", secret: "test-secret-test-secret-test-secret", rateLimit: false },
    fetchClientDocument: async () =>
      Response.json({
        ...{ client_id: client, client_name: "An app", redirect_uris: [CALLBACK], jwks: keys("\u0000 \ud800") },
        ...{ token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
      }),
  });
  const context = { ...base, auth };
  await harnessIn(context.db, context.workspaceId, context.ownerId);
  const bob = await personContext(context, "bob", "member");
  const app = { ...context, authDb: context.db, appUrl: "https://dispand.example.com" };
  const request = {
    ...{ response_type: "code", client_id: client, redirect_uri: CALLBACK, scope: "offline_access", resource: `${app.appUrl}/mcp` },
    ...{ code_challenge_method: "S256", code_challenge: createHash("sha256").update("v".repeat(43)).digest("base64url") },
  };
  const begun = beginConnect(app, new URL(`${app.appUrl}/connect/authorize?${new URLSearchParams(request).toString()}`), null)!;
  const cookie = `${bob.headers.get("cookie")}; ${begun.setCookies[0]!.split(";")[0]}`;
  const pressed = await pressConnect(app, begun.handle, new Headers({ cookie, origin: app.appUrl }), { workspaceId: context.workspaceId });
  expect(pressed).toMatchObject({ url: expect.stringContaining("code=") });
  const stored = JSON.stringify(keys("\u0000 \ud800"));
  expect((await context.db.select().from(db.oauthClient))[0]!.jwks).toBe(stored);
  const { install, repairs } = await exported(context);
  expect(install.clients.map((c) => c.jwks)).toEqual([stored]);
  expect(repairs).toEqual([]);
});

const AS_MADE = "Every procedure that makes or changes one parses it with this same schema, and nothing else writes it";
/**
 * Each check of `product.ts`, with what drives the product to the state it refuses, which the product then doesn't store, or
 * why it can't be reached. A state it does store is no check of the reader's: it is a test above.
 */
const REFUSED: Record<string, string | ((context: Context, agentId: string) => Promise<unknown>)> = {
  "people.fields": "An address is held to `Email` by each way to make an account, and a profile to `Description` by the one procedure that writes it",
  "invitations.fields": AS_MADE,
  "runners.fields": AS_MADE,
  "harnesses.cli": AS_MADE,
  "harnesses.cloud": AS_MADE,
  // A temperature, then a provider whose models take none.
  "harnesses.temperature": async (context) => {
    const model = { type: "cloud" as const, name: "Gateway", model: "m", systemPrompt: "", temperature: 0.5 };
    const { id } = await call(router.harnesses.create, { ...model, kind: "openai-compatible", baseUrl: "https://models.example.com" }, { context });
    return call(router.harnesses.update, { ...model, id, kind: "openai", apiKey: "k" }, { context });
  },
  // An address in clear, then a key to send there.
  "harnesses.address": async (context) => {
    const model = {
      type: "cloud" as const,
      name: "Local",
      kind: "openai-compatible" as const,
      model: "m",
      systemPrompt: "",
      baseUrl: "http://models.example.com",
    };
    const { id } = await call(router.harnesses.create, model, { context });
    return call(router.harnesses.update, { ...model, id, apiKey: "k" }, { context });
  },
  "marketplaces.fields": "The one procedure that adds one parses its address with it, and no other changes it",
  "plugins.address": "It is an address its marketplace's file gave, held to 2,000 characters as it is read (`gitUrl`), or its site's own",
  "plugins.drafts": "A draft is made of an approved item its schema parsed, and `plugins/drafts.ts` keeps at most as many",
  "plugins.site": "`readWellKnownSkills` keeps only the skills `validatePackage` takes, and one of no skill has nothing to install",
  "plugins.native": "`readRunnerFiles` gives none past the size, and the plugin is installed without them",
  "pluginTables.definition": "A file's definition is held to it as it is read, and `definitionAfter` makes its fields of two that were, each once",
  "tools.actions": "A server that lists more is refused whole, before what is too large is left out",
  "tools.fields": AS_MADE,
  "tools.address": "`tools.create` and `tools.update` parse it, and an update of its plugin goes through the second",
  "tools.upstream": "`readServer` imports no server at a longer address, wherever it is declared",
  "skills.files": "Every write of a package runs `validatePackage` on the whole of it",
  "skills.upstream": "They are a plugin's skill as it was read, which `validatePackage` took",
  "agents.fields": "Each write goes through `agents.create` or `agents.update`, an update of its plugin's too, or adds one table up to the most",
  "agents.consultsItself": (context, id) => call(router.agents.update, { id, consultMode: "whitelist", consults: [{ agentId: id }] } as never, { context }),
  "agents.nativePlugins": async (context, agentId) => {
    const id = "plg_generated";
    await context.db
      .insert(db.plugins)
      .values({ id, workspaceId: context.workspaceId, ownerId: context.ownerId, name: "Generated", source: "generated", layout: "standard" } as never);
    return call(router.agents.setNativePlugins, { agentId, pluginIds: [id] }, { context });
  },
  "agents.remembered": "`writeNative` remembers none past the most, in the transaction that counts them",
  "triggers.fields": AS_MADE,
  "triggers.config": AS_MADE,
  "triggers.doneWhen": AS_MADE,
  "triggers.schedule": async (context, agentId) =>
    call(
      router.triggers.create,
      { agentId, name: "Never", instructions: "Go.", config: { kind: "schedule", cron: "0 9 31 2 *", timezone: "UTC" } },
      { context },
    ),
  "triggers.upstream": "It is made of a plugin's definition, whose config and check are parsed by the same schemas",
  // An item is of a poll or a webhook, whose trigger can't become another kind.
  "items.trigger": async (context, agentId) => {
    const webhook = await call(router.triggers.create, { agentId, name: "Hook", instructions: "Go.", config: { kind: "webhook" } }, { context });
    return call(router.triggers.update, { id: webhook.id, config: { kind: "manual", placement: "button" } }, { context });
  },
  "items.delivery": "`receiveDelivery` alone writes one, as JSON of a body the route read up to the most",
  "items.polled": "An item too long is kept without its content, and said so",
  "changes.operation": "`recordEvent` is given one of the three by each write of a row",
  "workflows.fields": AS_MADE,
  "workflows.definition": async (context) => {
    const { id, def } = await call(router.workflows.create, { name: "Loop" }, { context });
    return call(router.workflows.update, { id, name: "Loop", def: { ...def, edges: [{ from: "nowhere", to: "elsewhere" }] } }, { context });
  },
  "pages.title": AS_MADE,
  "pages.approvals": "`buildPage` alone writes a version, of an approved item its schema parsed; a table deleted since leaves its id there",
  "memories.fields": "Every write goes through `memory/store.ts`, which parses its input, or puts an earlier revision back",
  "settings.checkpoint": AS_MADE,
  "settings.timeZone": AS_MADE,
  "budgets.fields": AS_MADE,
  "prices.harness": "A CLI is never made a provider, nor the other way: `harnesses.update` refuses it, and the price is set on a provider",
  "prices.free": "A price goes when its provider or address changes, in the write that changes it (below), and is refused where one charges",
  "prices.fields": AS_MADE,
  "decisions.action": AS_MADE,
  "decisions.decision": "Its column takes no other",
  "secrets.apiKey": AS_MADE,
  "secrets.modelAddress": "It was parsed as an address when addresses took a password, and no more is stored since",
  "secrets.toolAddress": "The whole address is the one `tools.create` or `tools.update` parsed",
  // Another way to sign in, with the header it had.
  "secrets.headerOf": async (context) => {
    const { id } = await call(router.tools.create, { name: "Mail", url: NOWHERE, transport: "streamable-http", headers: { "x-key": "k" } }, { context });
    return call(router.tools.update, { id, auth: "oauth", headers: { "x-key": "k" } }, { context });
  },
  "secrets.header": AS_MADE,
  "secrets.entered": AS_MADE,
  "secrets.signing": AS_MADE,
  "deletedWorkflows.fields": "It is the workflow as it was, whose name `SaveInput` parsed",
  "versions.fields": "It is a definition a save parsed, which no write changes since",
  "versions.definition": "It is a definition a save checked, which no write changes since",
  "jobs.agent": "The engine copies it from its agent, whose prompt was parsed",
  "jobs.doneWhen": "It is its trigger's check as the Job was made, which its sheet's schema gives",
  "jobs.timeZone": "The route that starts one takes a zone only once `knownTimezone` does",
  "jobs.remembered": "`writeNative` remembers none past the most for one Job, in the transaction that counts them",
  "steps.chatSelection": AS_MADE,
  "steps.pendingAction": "The engine writes it with this type, which the schema gives",
  "artifacts.fields": "`artifacts/show.ts` alone writes one, of the input it parsed; a removal empties the title and the code together",
  "queued.text": AS_MADE,
  "sessions.pending": "The loop writes the question as it asks it, which the engine parses to show it",
  "endedBudgets.fields": "It is the budget as it was set, with when it ends",
  "questions.payload": "A runner's event is parsed by the protocol before the engine keeps it, and a cloud session's by the same",
  "questions.answer": AS_MADE,
  "proposals.fields": "`propose` parses its whole input with it before it writes any",
  "proposals.size": "`propose` refuses what is past it, and so does a setup's draft (`plugins/setup-draft.ts`)",
  "setupSteps.manager": "`propose` holds what it leaves for a manager to the same size",
  "notes.fields": "`notes_leave` alone writes one, of the input it parsed",
  "setupSteps.fields": "`setup_ask` alone writes one, of the input it parsed",
  "privateMemories.fields": "Every write goes through `memory/store.ts`, whose entries it parses whoever's they are",
  "revisions.fields": "It is the entry as a write left it",
  "ownPages.title": AS_MADE,
  "organizations.name": AS_MADE,
  "organizations.retention": (context) =>
    call(router.organization.setRetention, { personDays: 0, auditDays: 1, contentDays: 1 }, { context: inOrganization(context) }),
  "enrollments.limits": "A runner's message is parsed by the protocol before the hub keeps it",
  "clients.identifier": "Only a person's Connect stores a client, whose address `parseAuthorize` took",
  "pushKeys.pair": "`vapidKeys` alone writes one, as `web-push` made it",
  "pushSubscriptions.fields": (context) =>
    call(router.push.subscribe, { endpoint: "http://push.example.com/x", keys: { p256dh: "k", auth: "a" }, language: "en" }, { context }),
  "widgets.layout": async (context) => {
    const page = await call(router.pages.create, { title: "Mine" }, { context });
    const at = { x: 0, y: 0, w: 99, h: 4 };
    const table = await call(router.tables.create, { name: "Shown" }, { context });
    const config = { fieldIds: [table.fields[0]!.id] };
    return call(
      router.widgets.create,
      { pageId: page.id, type: "table", title: "Wide", config: { tableId: table.id, ...config }, layout: { lg: at, md: at, sm: at } } as never,
      {
        context,
      },
    );
  },
  "widgets.title": AS_MADE,
  "widgets.config": "`widgets.create` and `widgets.update` parse it by its type; a field deleted since is left out as it is read",
  "count of pages": "`pages.create` and `buildPage` count them in the transaction that adds one",
  "count of memories": "A write, a restore and a revert each count the live ones in their transaction (`full`)",
  "count of ownPages": "`pages.create` counts its person's in the transaction that adds one",
  "count of privateMemories": "They are counted as the shared ones are, each person's apart",
  "count of notes": "`notes_leave` counts those of its Job with that one locked",
  "count of setupSteps": "`setup_ask` counts those its conversation has in the transaction that adds more",
  "count of secrets": "`tools.update` counts a tool's headers, those it keeps included",
  "count of items": "`receiveDelivery` counts those that wait, and turns the rest away",
};

test("the product stores nothing the reader's checks of it refuse: each is driven there, or says why it can't be", async () => {
  const checks = Object.entries(PRODUCT).flatMap(([kind, of]) => (of === engineWritten ? [] : Object.keys(of).map((name) => `${kind}.${name}`)));
  expect(Object.keys(REFUSED).sort()).toEqual([...checks, ...Object.keys(COUNTS).map((kind) => `count of ${kind}`)].sort());
  const { context, agent } = await workspace();
  for (const [name, drive] of Object.entries(REFUSED)) {
    if (typeof drive === "string") expect(drive.length, name).toBeGreaterThan(20);
    else await expect(drive(context, agent.id), name).rejects.toThrow();
    // Whatever it did store on the way is written and read.
    if (typeof drive !== "string") expect((await exported(context)).repairs, name).toEqual([]);
  }
});

test("a price of a model that charges nothing goes with its provider, and a tool's headers with the way it signs in", async () => {
  const { context } = await workspace();
  const model = { type: "cloud" as const, name: "Gateway", model: "m", systemPrompt: "" };
  const { id } = await call(router.harnesses.create, { ...model, kind: "openai-compatible", baseUrl: "https://models.example.com" }, { context });
  await call(router.spending.setPrice, { harnessId: id, model: "m", price: { free: true } }, { context });
  expect(await context.db.select().from(db.modelPrices)).toHaveLength(1);
  await call(router.harnesses.update, { ...model, id, kind: "openai", apiKey: "k" }, { context });
  expect(await context.db.select().from(db.modelPrices)).toEqual([]);
  const tool = await call(router.tools.create, { name: "Mail", url: NOWHERE, transport: "streamable-http", headers: { "x-key": "k" } }, { context });
  await call(router.tools.update, { id: tool.id, auth: "none" }, { context });
  expect((await exported(context)).secrets.filter((s) => s.field === "header")).toEqual([]);
});
