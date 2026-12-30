import type { AuditActor } from "../audit/model.ts";
import type { AnsweredBy, EventActor, ItemHolder, MessageFile } from "../db/schema.ts";
import type * as db from "../db/schema.ts";
import type { StartParams } from "../engine/harness.ts";
import type { HistoryRecord } from "../archive/history.ts";
import type { SetupRecord } from "../archive/setup.ts";
import { CLOUD_KINDS } from "../harnesses/model.ts";
import { CHECK_REFUSALS } from "@dispand/runner-protocol";
import { CHECK_LOST, CHECK_NO_RUNNER, CHECK_NOT_IN_TRIAL, CHECK_STOPPED } from "../engine/runner-check.ts";
import { CHECK_MOVED, CHECK_NOT_PUBLISHED, CHECK_STACK } from "../engine/check-branch.ts";
import { GITHUB_REFUSALS } from "../git/github-checks.ts";
import { newId } from "../ids.ts";
import { INTERACTION, JOB, type DoneWhen, type TriggerConfig } from "../triggers/model.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { takeOf } from "../archive/product.ts";

// The JSON of the database, each made from a parsed record whose ids are this install's already (`ids.ts`): what the export makes a
// record of (`exports/setup.ts`, `exports/history.ts`), the other way. A key the product leaves out is left out, never null.

/** Stands for a thing that is gone, where the product still has its id: it names nothing. */
export const GONE = "gone";

/** An object without the keys that hold nothing. */
export function kept<T extends object>(of: T): { [K in keyof T]?: NonNullable<T[K]> } {
  return Object.fromEntries(Object.entries(of).filter(([, value]) => value !== null && value !== undefined)) as never;
}
/** A flag the product writes only once it is set. */
const flag = <K extends string>(key: K, on: boolean) => (on ? { [key]: true as const } : {}) as { [P in K]?: true };

type Conditions = { fieldId: string | null; op: string; value: unknown }[] | null;
const conditionsOf = (conditions: Conditions) => conditions?.map(({ fieldId, op, value }) => ({ fieldId: fieldId ?? GONE, op, ...kept({ value }) }));
/**
 * A trigger's check as it is restored: never its command, which no manager of this workspace set (`checkPassesBy`); a
 * check that was only a command is none.
 */
export function checkOf(check: SetupRecord<"triggers">["doneWhen"]): DoneWhen | null {
  const left = check && kept({ wroteIn: check.wroteIn && (check.wroteIn.tableId ?? GONE), rowMeets: conditionsOf(check.rowMeets) });
  return left && Object.keys(left).length > 0 ? (left as DoneWhen) : null;
}
/** The check of a Job, which names its table without an object around it. */
const jobCheckOf = (check: HistoryRecord<"jobs">["doneWhen"]): DoneWhen | null => {
  // Never its command, as for a trigger (`checkOf`): a Job still going would run it. What was checked stays, in its proof.
  const left = check && kept({ wroteIn: check.wroteInId, rowMeets: conditionsOf(check.rowMeets) });
  return left && Object.keys(left).length > 0 ? (left as DoneWhen) : null;
};

export function configOf(config: SetupRecord<"triggers">["config"]): TriggerConfig {
  if (config.kind === "job") return { kind: "primitive", tableId: JOB, operations: config.operations };
  if (config.kind === "primitive") {
    const { kind, tableId, operations, fieldIds, conditions } = config;
    // One whose fields are all gone watches none; without the list, it would watch any.
    const fields = fieldIds && (fieldIds.length > 0 ? fieldIds : [GONE]);
    const take = takeOf(config.take);
    return { ...{ kind, tableId: tableId ?? GONE, operations }, ...kept({ fields, conditions: conditionsOf(conditions), take }) } as TriggerConfig;
  }
  if (config.kind === "poll") {
    const { toolId, arguments: args, continuation, ...rest } = config;
    return { ...rest, toolId: toolId ?? GONE, arguments: JSON.parse(args) as never, ...kept({ continuation }) };
  }
  return config;
}

/** A definition as its editor saves it: "" for what isn't picked yet, or is gone. */
export function definitionOf({ trigger, steps, edges }: NonNullable<HistoryRecord<"jobs">["def"]>): WorkflowDef {
  // A field that is gone has a name of its own, so that two of them aren't one set twice.
  const named = <T extends { fieldId: string | null }>(list: T[]) => list.map((item, i) => ({ ...item, fieldId: item.fieldId ?? `${GONE}_${i}` }));
  return {
    trigger: trigger.field.type === "chat" ? { ...trigger, field: { ...trigger.field, agentId: trigger.field.agentId ?? "" } } : trigger,
    steps: steps.map((step) => {
      if (step.type === "agent") return { ...step, agentId: step.agentId ?? "" };
      if (step.type === "tool") return { ...step, toolId: step.toolId ?? "" };
      if (step.type === "wait") return step.waitFor === "time" ? step : { ...step, tableId: step.tableId ?? "", filters: named(step.filters) };
      if (step.type !== "data") return step;
      const tableId = step.tableId ?? "";
      return step.action === "find-rows" ? { ...step, tableId, filters: named(step.filters) } : { ...step, tableId, inputs: named(step.inputs) };
    }),
    edges,
  } as WorkflowDef;
}

type Rule = { harnessIds: (string | null)[] } | null;
export function ruleOf<R extends Rule>(rule: R) {
  if (!rule) return null;
  const { harnessIds, ...rest } = rule;
  return { ...rest, harness: harnessIds.map((id) => id ?? GONE) };
}

export const valuesOf = (values: { name: string; value: unknown }[]) => Object.fromEntries(values.map(({ name, value }) => [name, value as string]));
/** A long text is in its record once more: each was put back in its place (`write.ts`). */
const words = (value: unknown) => value as string;
export const jsonOf = (value: unknown): unknown => (value === null || value === undefined ? null : JSON.parse(words(value)));

export const filesOf = (files: HistoryRecord<"messages">["files"]): MessageFile[] | null =>
  files.length === 0 ? null : files.map(({ fileId, name, image }) => ({ id: fileId, name, ...flag("image", image) }));

const harnessOf = (h: NonNullable<HistoryRecord<"steps">["harness"]>) => ({
  ...((CLOUD_KINDS as readonly string[]).includes(h.kind)
    ? { id: h.harnessId, type: "cloud" as const, kind: h.kind }
    : { id: h.harnessId, runnerId: h.runnerId, kind: h.kind, permissionMode: h.permissionMode }),
  ...kept({ model: h.model, effort: h.effort }),
});
const resumeOf = (resume: { cliSession: string | null; sessionId: string | null } | null) => resume && (resume.cliSession ?? resume.sessionId);

export function startOf(s: HistoryRecord<"sessions">["start"]): StartParams {
  const resume = resumeOf(s.resume);
  return {
    ...{ sessionId: s.sessionId, runKey: s.runKey, systemPrompt: words(s.systemPrompt), prompt: words(s.prompt), interactive: s.interactive },
    expectedOutputs: s.expectedOutputs.map(({ name, description }) => ({ name, ...kept({ description }) })),
    ...kept({ initialContext: s.initialContext as string | null, resumeCliSessionId: resume }),
    ...{ ...flag("restricted", s.restricted), ...flag("steered", s.steered), ...flag("recap", s.recap), ...flag("escalate", s.escalate) },
    ...{ ...flag("preferAgents", s.preferAgents), ...flag("asksNobody", s.asksNobody) },
    ...(s.askTargets.length > 0 && {
      askTargets: s.askTargets.map((t) => ({ kind: t.kind, id: t.kind === "agent" ? t.agentId : t.personId, name: t.name, description: t.description })),
    }),
    ...(s.files.length > 0 && { files: s.files.map(({ fileId, path }) => ({ attachmentId: fileId, path })) }),
  } as StartParams;
}

export const holderOf = (h: { scope: string; agentId: string | null; triggerId: string | null; period: string }): ItemHolder =>
  ({ scope: h.scope, period: h.period, ...kept({ id: h.agentId ?? h.triggerId }) }) as ItemHolder;

/** The columns of a step's that are JSON, and those a record says otherwise. */
export function stepValues(s: HistoryRecord<"steps">) {
  const { pendingAction: p } = s;
  return {
    chatSelection: s.chatSelection && {
      ...{ harnessId: s.chatSelection.harnessId, model: s.chatSelection.model, effort: s.chatSelection.effort },
      ...flag("pending", s.chatSelection.pending),
    },
    harness: s.harness && harnessOf(s.harness),
    runnerId: s.runsOn,
    start: s.start && startOf(s.start),
    cliSessionId: resumeOf(s.resume),
    resumeAfterSession: s.resumeAfter,
    outputs: s.outputs && valuesOf(s.outputs),
    pendingAction: p && {
      ...{ kind: p.kind, ...kept({ paused: p.paused, need: p.need, call: p.call }) },
      ...(p.by && { by: { ...holderOf(p.by), ...kept({ name: p.by.name }), ...flag("never", p.by.never) } }),
      ...(p.plan && { plan: { harness: p.plan.harness, window: p.plan.window, until: p.plan.until, ...kept({ runnerId: p.plan.runnerId }) } }),
    },
    placement:
      s.placement &&
      (s.placement.kind === "workspace" ? s.placement : { kind: s.placement.kind, enrollmentId: s.placement.enrollmentId, actorId: s.placement.personId }),
    narrowed: s.narrowed?.map(({ server, unasked, denied }) => ({ name: server, unasked, ...kept({ denied }) })) ?? null,
    ...{ inputTokens: s.tokens.input, outputTokens: s.tokens.output, cacheReadTokens: s.tokens.cacheRead, cacheWriteTokens: s.tokens.cacheWrite },
  };
}

/** The agent as it was. `revision`: that of the agent as it is loaded, for one made from it. */
export const snapshotOf = (a: NonNullable<HistoryRecord<"jobs">["agent"]>, revision: number): db.AgentSnapshot => ({
  ...{ id: a.agentId, name: a.name, harnessId: a.harnessId, systemPrompt: a.systemPrompt, revision: a.current ? revision : revision - 1 },
  ...kept({ model: a.model, effort: a.effort, modelRule: ruleOf(a.modelRule), catalog: a.catalog, bundles: a.bundles, tables: a.dataTables }),
  ...kept({ selfLearning: a.selfLearning, only: a.only, invokedSkills: a.invokedSkillIds }),
  ...{ skills: a.skills.map((s) => ({ packageId: s.skillId, name: s.name })), tools: a.tools },
  ...kept({ consults: a.consults?.map((agentId) => ({ agentId })), escalations: a.escalations?.map((userId) => ({ userId })) }),
});

export const causeOf = (cause: HistoryRecord<"jobs">["cause"]) => cause && (kept(cause) as unknown as db.JobCause);

/** What started a Job. `source`: the mark of the call a poll's trigger makes now (`pollSource`). */
export function firingOf(
  job: Pick<HistoryRecord<"jobs">, "trigger" | "trial" | "caseId" | "byOther" | "doneWhen">,
  source: (triggerId: string) => string,
): db.RunTrigger {
  const { trigger: t } = job;
  const and = { ...flag("trial", job.trial), ...flag("byOther", job.byOther), ...kept({ case: job.caseId, doneWhen: jobCheckOf(job.doneWhen) }) };
  if (t.type === "manual") return { type: t.type, ...kept({ timezone: t.timezone }), ...flag("own", t.own), ...and };
  if (!("outputs" in t)) return { ...t, ...and };
  const outputs = valuesOf(t.outputs);
  if (t.type !== "poll") return { ...t, outputs, ...and };
  const { current, ...poll } = t;
  // One read by another call than its trigger makes now is of none it could make.
  return { ...poll, ...(current === null ? {} : { source: current ? source(t.triggerId) : GONE }), outputs, ...and };
}

export const wouldHaveOf = (w: HistoryRecord<"jobs">["wouldHave"]): db.WouldHave | null =>
  w?.kind === "change" ? { kind: w.kind, items: w.items.map(({ tool, action, input }) => ({ tool, ...kept({ action }), input: jsonOf(input) })) } : w;
/**
 * A row's version is its workspace's own: one checked before the move names none here, but a deleted row stays so. A
 * Job whose content was removed keeps no claim, as retention would have left it.
 */
/** A check its workspace's export caught running, or that may have run on past its Job (`proofOf`). */
export const CHECK_INTERRUPTED = "The check didn't finish before its workspace was moved.";
/** The errors an imported check keeps as they were: an archive's other words are none of them. */
const KEPT_ERRORS = new Set<string>([
  ...Object.values(CHECK_REFUSALS),
  ...Object.values(GITHUB_REFUSALS),
  CHECK_NO_RUNNER,
  CHECK_NOT_IN_TRIAL,
  CHECK_INTERRUPTED,
  CHECK_NOT_PUBLISHED,
  CHECK_MOVED,
  CHECK_STACK,
]);
/**
 * An imported check's error: a check still running, lost or stopped there runs nothing here, so it ends as interrupted (and a
 * hold doesn't wait for it, `workspace/at-work.ts`); words that are none of the fixed ones are its failure to start.
 */
const importedError = (open: boolean, error: string | null) =>
  open || error === CHECK_LOST || error === CHECK_STOPPED || error === CHECK_REFUSALS.cut
    ? CHECK_INTERRUPTED
    : error === null || KEPT_ERRORS.has(error)
      ? error
      : CHECK_REFUSALS.notStarted;
export const proofOf = (p: HistoryRecord<"jobs">["proof"], contentRemoved: boolean): db.JobProof[] | null =>
  p &&
  p.flatMap((i): db.JobProof[] => {
    if (i.kind === "row") return [{ kind: i.kind, passed: i.passed, at: i.at, ...(i.gone ? { version: null } : {}) }];
    if (i.kind === "claim") return contentRemoved ? [] : [{ ...i, text: words(i.text) }];
    // What another install says was pushed and GitHub confirmed, this one never saw: kept as the file's word, unconfirmed.
    if (i.kind === "published") return contentRemoved ? [] : [{ ...i, confirmed: false, imported: true }];
    if (i.kind === "check") {
      const { exitCode, timedOut, error, output, corrected, retried, more, askingId, decided, early, expected, github, ...check } = i;
      // A new request's id: the runner's answer to the old one never comes here. One still running when it was exported
      // never ends here: it ends as interrupted, with no result.
      const open = check.at === null;
      return [
        {
          ...check,
          // A branch its agent chose (`expected`: the branch its Job publishes) went with the content there.
          ...(contentRemoved && expected ? { branch: "" } : {}),
          requestId: newId("req"),
          ...(open ? { passed: null, sha: null, at: check.startedAt } : {}),
          // Kept, so its branch, its agent's choice, goes with its content here too (`retention/runs.ts`).
          ...kept({ exitCode, expected, error: importedError(open, error) }),
          ...flag("timedOut", timedOut),
          ...(output !== null && !contentRemoved ? { output: words(output) } : {}),
          ...flag("corrected", corrected),
          ...flag("retried", retried),
          ...flag("early", early),
          imported: true as const,
          // What another install says GitHub said, which this one never read: kept, never shown as checked by GitHub.
          ...(github ? { github: { ...github, imported: true as const } } : {}),
          ...(more ? { more } : {}),
          ...(askingId !== null ? { asking: askingId } : {}),
          ...(decided ? { decided: { outcome: decided.outcome, by: decided.personId, at: decided.at } } : {}),
        },
      ];
    }
    return [i];
  });
export const caseInputOf = (i: HistoryRecord<"cases">["input"]): db.CaseInput =>
  i.kind === "poll" ? { ...i, content: words(i.content) } : { ...i, outputs: valuesOf(i.outputs) };

/** What a message shows in place of words. */
export function resultOf(shown: HistoryRecord<"messages">["shown"], jobId: string) {
  if (!shown) return null;
  switch (shown.kind) {
    case "record":
      return {
        ...{ toolCallId: shown.callId, turnId: shown.turnId, args: { id: shown.asked } },
        record: {
          ...{ kind: "record", tableId: shown.tableId, rowId: shown.rowId },
          fields: shown.fields.map((f) => ({
            ...{ id: f.fieldId, name: f.name, type: f.type },
            value: f.type === "reference" ? f.rowId : f.type === "attachment" ? f.fileIds : f.value,
          })),
        },
      };
    case "artifact":
      return {
        kind: shown.kind,
        artifactId: shown.artifactId,
        title: shown.title,
        format: shown.format,
        size: shown.size,
        ...kept({ replaces: shown.replacesId }),
      };
    case "job":
      return { kind: shown.kind, runId: shown.jobId };
    case "setup":
      return { kind: shown.kind, runId: jobId };
    case "file":
      return { kind: shown.kind, attachmentId: shown.fileId, name: shown.name, size: shown.size };
    case "switch":
      return { kind: shown.kind, from: shown.from, to: shown.to };
    case "limit":
      return { kind: shown.kind, outcome: shown.outcome, ...kept({ rule: shown.rule }) };
    default: {
      const { kind, ...of } = shown;
      return { kind: "event", event: kind, ...of };
    }
  }
}

type Payload = HistoryRecord<"questions">["payload"];
export function payloadOf(p: Payload) {
  if (p.kind === "choice")
    return {
      kind: p.kind,
      questions: p.questions.map((q) => ({ ...q, options: q.options.map(({ label, description }) => ({ label, ...kept({ description }) })) })),
    };
  if (p.kind === "permission")
    return { kind: p.kind, toolName: p.toolName, input: jsonOf(p.input), canAlwaysAllow: p.canAlwaysAllow, ...kept({ remembers: p.remembers }) };
  if (p.kind === "confirm-outputs") return { kind: p.kind, values: valuesOf(p.values) };
  if (p.kind === "consult") return p;
  if (p.notice === "exported") return { kind: p.kind, notice: p.notice, by: p.personId, at: p.at, purpose: p.purpose };
  if (p.notice === "imported") return { kind: p.kind, notice: p.notice, by: p.personId, at: p.at };
  if (p.notice === "automationsHeld") return { kind: p.kind, notice: p.notice, by: p.personId };
  if (p.notice === "accessHeld") {
    const { askId, ...rest } = p;
    return { ...rest, ask: askId };
  }
  if (p.notice === "pluginScan") return { kind: p.kind, notice: p.notice, scan: p.scan, count: p.count, ...kept({ by: p.byId }) };
  if (p.notice === "reached") {
    const { agentId, triggerId, name, agentName, reopened, ...rest } = p;
    return {
      ...{ ...rest, ...kept({ agentId, triggerId, name, agentName }) },
      ...(reopened && { reopened: { kind: reopened.kind, since: reopened.since, for: reopened.personId, ...kept({ runId: reopened.jobId }) } }),
    };
  }
  if (p.notice === "jobLimit") {
    const { source, agentName, ...rest } = p;
    const of =
      source.kind === "trigger"
        ? { kind: source.kind, triggerId: source.triggerId, ...kept({ name: source.name }) }
        : { kind: source.kind, runId: source.jobId };
    return { ...rest, source: of, ...kept({ agentName }) };
  }
  return p;
}
export function answerOf(a: HistoryRecord<"questions">["answer"]) {
  if (!a) return null;
  if (a.kind === "choice") return { kind: a.kind, answers: Object.fromEntries(a.answers.map(({ question, picked }) => [question, picked])) };
  if (a.kind === "permission") return { kind: a.kind, decision: a.decision, ...kept({ message: a.message, remember: a.remember }) };
  if (a.kind === "confirm-outputs") return { kind: a.kind, confirmed: a.confirmed, ...kept({ feedback: a.feedback }) };
  return a;
}
export function answeredByOf(by: HistoryRecord<"questions">["answeredBy"]): AnsweredBy | null {
  if (by?.type === "user") return { type: by.type, userId: by.personId, ...flag("replied", by.replied) };
  return by?.type === "agent" ? { type: by.type, agentId: by.agentId, runId: by.jobId, name: by.name } : by;
}
export const consentOf = (c: HistoryRecord<"questions">["consent"]) =>
  c && (c.state === "awaiting" ? c : { state: c.state, enrollmentId: c.enrollmentId, userId: c.personId, at: c.at });

export const notesOf = (n: HistoryRecord<"proposals">["notes"]) =>
  n && {
    ...{ readingId: n.readingId, pluginId: n.pluginId, sha: n.sha, to: n.toId },
    edits: n.edits.map(({ kind, useId, before, after, ...e }) => ({ use: { kind, id: useId }, ...e, before: words(before), after: words(after) })),
  };
export const managerOf = (m: HistoryRecord<"setupSteps">["manager"]) =>
  m && {
    items: m.items.map(({ tool, input, current, overHold }) => ({ tool, input: JSON.parse(input) as unknown, ...kept({ current, overHold }) })),
    ...{ from: m.fromId, plugin: m.plugin, ...kept({ notes: m.notes, proposalId: m.proposalId, to: m.toId }), ...flag("stopped", m.stopped) },
  };

export const factsOf = (r: HistoryRecord<"releaseNotes">) => ({
  uses: r.uses.map(({ element, kind, user, name, ownerId, via, edited }) => ({ element, use: { kind, id: user, name, ownerId }, via, edited })),
  changed: r.changed,
  ...(r.shown && { shown: Object.fromEntries(r.shown.map(({ text, digest }) => [text, digest])) }),
  ...flag("noNotes", r.noNotes),
});

export const actorOf = (a: HistoryRecord<"events">["actor"]): EventActor =>
  a.type === "user"
    ? { type: a.type, userId: a.personId }
    : a.type === "job"
      ? { type: a.type, runId: a.jobId }
      : { type: a.type, runId: a.jobId, stepId: a.stepId };

/** What an event is about, as the outbox has it. */
export function eventValues({ about }: Pick<HistoryRecord<"events">, "about">) {
  const nothing = { changedFieldIds: [], before: {} };
  if (about.kind === "job")
    return {
      ...{ tableId: JOB, rowId: about.jobId, ...nothing },
      after: { agentId: about.agentId, triggerId: about.triggerId, causeKind: about.cause, status: about.status },
    };
  if (about.kind === "question")
    return {
      ...{ tableId: INTERACTION, rowId: about.questionId, ...nothing },
      after: { kind: about.asked, runId: about.jobId, agentId: about.agentId, stepRunId: about.stepId },
    };
  const cells = (held: typeof about.before) => Object.fromEntries(held.map(({ fieldId, value }) => [fieldId, value]));
  return { tableId: about.tableId, rowId: about.rowId, changedFieldIds: about.changedFieldIds, before: cells(about.before), after: cells(about.after) };
}

export const auditActorOf = (a: HistoryRecord<"audit">["actor"]): AuditActor =>
  a.type === "agent" || a.type === "scheduler" ? a : (actorOf(a) as Exclude<EventActor, { type: "step" }>);

/** What a widget shows; null for a form's. */
export function widgetConfigOf(w: HistoryRecord<"widgets">) {
  // A field since deleted is one the product no longer has, as after a deletion there.
  if (w.type === "number" || w.type === "chart") {
    const filters = w.filters.map((f) => ({ fieldId: f.fieldId ?? GONE, op: f.op, ...kept({ value: f.value }) }));
    const measure = "fieldId" in w.measure ? { ...w.measure, fieldId: w.measure.fieldId ?? GONE } : w.measure;
    if (w.type === "number") return { filters, measure };
    const groupBy = "fieldId" in w.groupBy ? { ...w.groupBy, fieldId: w.groupBy.fieldId ?? GONE } : w.groupBy;
    return { filters, measure, groupBy, showAs: w.showAs };
  }
  if (w.type === "grid") return { fieldIds: w.fieldIds, ...kept({ coverFieldId: w.coverFieldId }) };
  return w.type === "table" ? { fieldIds: w.fieldIds, ...kept({ sort: w.sort }) } : null;
}

export const capsOf = (caps: { window: string; percent: number }[]) => Object.fromEntries(caps.map(({ window, percent }) => [window, percent]));
