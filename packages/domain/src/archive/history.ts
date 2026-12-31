import { ownersAlone } from "../access/kinds.ts";
import {
  Answer,
  ClaudePermissionMode,
  ID as MAX_NAME,
  MAX_CLI_RULE_LENGTH,
  MAX_RESULT_FILES,
  MAX_TOOL_ARG,
  MAX_TOOL_ARGS,
  McpAction,
  OutputField,
  QuestionPayload,
  SHORT,
  TEXT,
} from "@dispand/runner-protocol";
import { z } from "zod";
import { CheckBranch, CheckRepository, ID, MAX_HELPER_MODELS, MAX_HELPER_MS, MAX_USAGE_CALLS, ModelUsage } from "@dispand/runner-protocol";
import { LimitRule } from "../agents/limits.ts";
import { AgentFields } from "../agents/procedures.ts";
import { ShowInput } from "../artifacts/show.ts";
import { AUDIT_ACTIONS, AUDIT_RESOURCES, AUDIT_RESULTS, AuditDetails } from "../audit/model.ts";
import { CELL_LIMITS, FIELD_TYPES, MAX_FIELDS, MAX_FILE_NAME } from "../data/fields.ts";
import { Filter, RowQuery, Sort } from "../data/query.ts";
import { PendingAction } from "../db/jsonb.ts";
import {
  artifacts,
  BUDGET_PERIODS,
  BUDGET_SCOPES,
  CHAT_QUEUE_STATES,
  CLOUD_SESSION_STATUSES,
  EVENT_FIRE_STATUSES,
  EVENT_OPERATIONS,
  harnesses,
  messages,
  PAGE_ACCESS,
  pluginConflicts,
  pluginReadings,
  POLL_STATUSES,
  proposals,
  QUESTION_KINDS,
  QUESTION_OUTCOMES,
  QUESTION_STATUSES,
  questions,
  QUEUE_CLASSES,
  ROOT_KINDS,
  ROOT_STATES,
  RUN_SOURCES,
  RUN_STATUSES,
  SCHEDULE_FIRE_STATUSES,
  SETUP_STEP_STATES,
  spending,
  STEP_STATUSES,
  TURN_STATUSES,
  WAIT_KINDS,
  WORKFLOW_ACCESS,
} from "../db/schema.ts";
import { MAX_HELPER_DESCRIPTION, MAX_HELPER_PROMPT, MAX_HELPER_TEXT } from "../engine/helpers.ts";
import { ChatSelection, EFFORTS } from "../harnesses/model.ts";
import { MEMORY_TARGETS, MemoryEntryInput } from "../memory/model.ts";
import { ModelRule } from "../models/match.ts";
import { MAX_NOTE } from "../notes/notes.ts";
import { ChartConfig, MAX_WIDGET_FIELDS } from "../pages/config.ts";
import { type Breakpoint, GridPos } from "../pages/layout.ts";
import { MAX_NOTE as MAX_CASE_NOTE, MAX_TITLE as MAX_CASE_TITLE } from "../jobs/cases.ts";
import { PageTitle } from "../pages/procedures.ts";
import { BUNDLES } from "../platform/bundles.ts";
import { MAX_BYTES as MAX_PROPOSAL, MAX_DIFFERENCE, MAX_GROUP_NAME, MAX_ITEMS, MAX_OUTCOME, MAX_PLUGIN } from "../platform/proposals.ts";
import { AskStepsInput } from "../platform/setup-steps.ts";
import { allStorable } from "../plugins/marketplace.ts";
import { MAX_NOTE as MAX_SETUP_NOTE, MAX_NOTES as MAX_SETUP_NOTES } from "../plugins/setup-draft.ts";
import { Cents, TimeZoneInput } from "../spending/procedures.ts";
import { StorableText } from "../text.ts";
import { INTERACTION, JOB, MAX_CONDITIONS, PassesCheck } from "../triggers/model.ts";
import { AgentStep } from "../workflows/model.ts";
import { SaveInput } from "../workflows/procedures.ts";
import {
  AccessItem,
  type ArchiveField,
  type ArchiveFile,
  type ArchiveRow,
  type ArchiveTable,
  Gone,
  type HistoryKind,
  Id,
  type InstallKind,
  type Kind,
  type LaterKind,
  MAX_INLINE,
  Named,
  oneOf,
  only,
  Person,
  PURPOSES,
  type SetupKind,
  Time,
  topKeys,
} from "./format.ts";
import { INSTALL, type InstallModel, type InstallRecord } from "./install.ts";
import { maxOf } from "./max.ts";
import { Apart, DATA, Def, JobDef, JsonText, MAX_LISTED, SETUP, type SetupRecord } from "./setup.ts";

// The records of what happened in a workspace, and of each person's own things. What the product still names once it is
// gone has an id of its own (`Named`); a key is null when the thing has none. A text, and JSON an agent, a tool or a model
// made, may name a thing by `inCode` (`ids.ts`): the reader checks it is there. Who may read a record is never said by a
// word of the archive's own: it carries what the product reads to decide (`docs/architecture/workspace-archive.md`).

/** A text no limit of the product's holds: past `MAX_INLINE` it is an entry of its own (`LONG`). */
const Long = Apart(StorableText(MAX_INLINE));
/** JSON a model, a tool or a plugin made, alike. */
const Json = Apart(JsonText(MAX_INLINE, false));
const Name = StorableText(MAX_NAME);
const Short = StorableText(SHORT);
/** Words of a prompt's length. */
const Words = StorableText(TEXT);
/** A reason the product stored, as a sentence's key and values, or as words. */
const Reason = Words.nullable();
const Count = z.int().min(0);
const Count32 = z.int32().min(0);
const Effort = z.enum(EFFORTS).nullable();
const Job = Named("jobs");
const Agent = Named("agents").nullable();
const Trigger = Named("triggers").nullable();
const Workflow = z.union([Id("workflows"), Id("deletedWorkflows")]);
/** Named by value, as `outputs` are: a list, so that no name is taken for a key of the format's. */
const Values = z.array(only({ name: Short, value: Long })).max(MAX_LISTED);
const Files = z.array(only({ fileId: Named("files"), name: StorableText(MAX_FILE_NAME), image: z.boolean() })).max(MAX_RESULT_FILES);
/** Who made a write: a person, a Job, or a step of a workflow's run. */
const Actor = oneOf("type", [
  z.strictObject({ type: z.literal("user"), personId: Named("people") }),
  z.strictObject({ type: z.literal("job"), jobId: Job }),
  z.strictObject({ type: z.literal("step"), jobId: Job, stepId: Named("steps") }),
]);

/** A deleted workflow, kept for its runs: it no longer lists, opens or runs. */
const DeletedWorkflowRecord = only({
  id: Id("deletedWorkflows"),
  ownerId: Person,
  /** `private`: its owner's alone, as it was. */
  access: z.enum(WORKFLOW_ACCESS),
  name: SaveInput.shape.name,
  version: z.int32().min(1),
  createdAt: Time,
  deletedAt: Time,
});
/** A version of a workflow its runs started on: each before the current one, and every one of a deleted workflow. */
const VersionRecord = only({ id: Id("versions"), workflowId: Workflow, version: z.int32().min(1), savedById: Person, def: Def, createdAt: Time });

/** What started a chain of Jobs, with the Jobs counted so far: its next checkpoint comes where it would have. */
const RootRecord = only({
  id: Id("roots"),
  ownerId: Person,
  kind: z.enum(ROOT_KINDS),
  jobId: Job.nullable(),
  jobs: Count32,
  countedFrom: Count32,
  state: z.enum(ROOT_STATES),
  dontAsk: z.boolean(),
  /** Stopped by a declined checkpoint: the Job it was asked on; gone from the copy, a gone one, so its stop is told to nobody. */
  declinedJobId: Job.nullable().optional(),
  createdAt: Time,
});

/** What a person let an agent do, or was asked to. `current`: for the tool as it is here; `strict`: under strict permissions too. */
const Subject = oneOf("kind", [
  z.strictObject({
    kind: z.literal("tool"),
    agentId: Named("agents"),
    toolId: Named("tools"),
    action: McpAction.shape.name,
    current: z.boolean(),
    strict: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("cli"), agentId: Named("agents"), cli: z.enum(["claude-code", "codex"]), rule: StorableText(MAX_CLI_RULE_LENGTH) }),
]);
const rule = ModelRule.shape;
/** The agent as it was when its Job was made. A list is null in a Job made before the product kept it. */
const Snapshot = only({
  agentId: Named("agents"),
  name: Name,
  harnessId: Named("harnesses"),
  systemPrompt: AgentFields.shape.systemPrompt,
  model: Name.nullable(),
  effort: Effort,
  modelRule: only({
    v: rule.v,
    class: rule.class.unwrap(),
    provider: rule.provider.unwrap(),
    billing: rule.billing.unwrap(),
    harnessIds: z.array(Named("harnesses")).max(maxOf(rule.harness)),
    effort: rule.effort.unwrap(),
  }).nullable(),
  catalog: Name.nullable(),
  skills: z.array(only({ skillId: Named("skills"), name: Name })).max(MAX_LISTED),
  /** Those its person named in the conversation. */
  invokedSkillIds: z.array(Named("skills")).max(MAX_LISTED).nullable(),
  tools: z.array(only({ toolId: Named("tools"), name: Name })).max(MAX_LISTED),
  bundles: z.array(z.enum(BUNDLES)).max(BUNDLES.length).nullable(),
  dataTables: z.union([z.literal("all"), z.array(Named("tables")).max(MAX_LISTED)]).nullable(),
  selfLearning: z.array(z.enum(MEMORY_TARGETS)).max(MEMORY_TARGETS.length).nullable(),
  consults: z.array(Named("agents")).max(MAX_LISTED).nullable(),
  escalations: z.array(Named("people")).max(MAX_LISTED).nullable(),
  /** The only tools of Dispand's it may call. */
  only: z.array(Name).max(MAX_LISTED).nullable(),
  /** Made from the agent as it is here: strict permissions hold only for it. */
  current: z.boolean(),
});
const depth = Count32;
const Event = Named("events", "changes");
const item = { triggerId: Named("triggers"), itemId: Named("items") };
/** What made a Job, and how many Jobs deep its chain is. */
const Cause = oneOf("kind", [
  z.strictObject({ kind: z.literal("user"), depth }),
  z.strictObject({ kind: z.literal("schedule"), scheduledFor: Time, depth }),
  z.strictObject({ kind: z.literal("event"), eventId: Event, jobId: Job.nullable(), rootJobId: Job.nullable(), depth }),
  z.strictObject({ kind: z.literal("poll"), ...item, depth }),
  z.strictObject({ kind: z.literal("webhook"), ...item, depth }),
  z.strictObject({ kind: z.literal("consult"), questionId: Named("questions"), jobId: Job, depth }),
  z.strictObject({ kind: z.literal("stem"), pluginId: Named("plugins"), depth }),
  z.strictObject({ kind: z.literal("notes"), pluginId: Named("plugins"), depth }),
  z.strictObject({ kind: z.literal("page"), pageId: Named("pages", "ownPages"), depth }),
]);
/** What started it, with what its first node gives. */
const Firing = oneOf("type", [
  z.strictObject({ type: z.literal("manual"), timezone: StorableText(maxOf(TimeZoneInput.shape.timeZone)).nullable(), own: z.boolean() }),
  z.strictObject({ type: z.literal("schedule"), scheduledFor: Time }),
  z.strictObject({ type: z.literal("event"), eventId: Event, outputs: Values }),
  /** `current`: read by the call its trigger makes now, which running it again asks; null for a Job made before the product kept it. */
  z.strictObject({ type: z.literal("poll"), ...item, toolId: Named("tools"), action: McpAction.shape.name, current: z.boolean().nullable(), outputs: Values }),
  z.strictObject({ type: z.literal("webhook"), ...item, outputs: Values }),
  z.strictObject({ type: z.literal("consult"), questionId: Named("questions"), outputs: Values }),
  /** A plugin's newer version, for Stem to read its release notes. */
  z.strictObject({ type: z.literal("notes"), pluginId: Named("plugins"), readingId: Named("releaseNotes"), outputs: Values }),
  z.strictObject({ type: z.literal("stem"), pluginId: Named("plugins"), outputs: Values }),
  /** A person's conversation from an AI app, by its connection. */
  z.strictObject({ type: z.literal("connector"), grantId: Named("connections") }),
]);
/** What its trigger asked it to leave behind as it started: a write in a table, its row's values, or both. */
const JobCheck = only({
  wroteInId: Named("tables").nullable(),
  rowMeets: z
    .array(only({ fieldId: Id("fields").nullable(), op: Filter.shape.op, value: Filter.shape.value.unwrap().nullable() }))
    .min(1)
    .max(MAX_CONDITIONS)
    .nullable(),
  // Absent from archives written before it.
  passes: PassesCheck.nullable().default(null),
})
  .refine((d) => d.wroteInId !== null || d.rowMeets !== null || d.passes !== null, { path: ["wroteInId"] })
  .nullable();
/**
 * A Job, a workflow's run or a conversation. Who may read it is the product's rule (`readableRun`), of these keys alone:
 * everyone in the workspace while `conversationId` is null; else who the Job it names says, its own `ownerId`, and everyone
 * while its `sharedAt` is set.
 */
const JobRecord = only({
  id: Id("jobs"),
  ownerId: Person,
  source: z.enum(RUN_SOURCES),
  workflowId: Workflow.nullable(),
  version: Count32,
  agentId: Id("agents").nullable(),
  /** The agent's name, kept once it is deleted. */
  agentName: Name.nullable(),
  triggerId: Id("triggers").nullable(),
  /** The trigger it was made from, deleted or not, by its name then: its calls count toward that one's budget. */
  madeBy: only({ triggerId: Named("triggers"), name: Name.nullable(), limitCents: Cents.nullable() }).nullable(),
  /** A Job's own definition; a workflow's is its version's. */
  def: JobDef.nullable(),
  agent: Snapshot.nullable(),
  remembered: only({ allow: z.array(Subject).max(MAX_LISTED), deny: z.array(Subject).max(MAX_LISTED) }),
  cause: Cause.nullable(),
  trigger: Firing,
  /** A person tried its trigger: it runs steered, and counts for none of that one's Jobs. */
  trial: z.boolean(),
  doneWhen: JobCheck,
  /** The saved case it runs, one at a time for its agent: a trial. */
  caseId: Named("cases").nullable(),
  /** What a case's run was stopped at, which nobody is asked about: the changes, each a tool's (`action`: of an outside one), or its questions. */
  wouldHave: oneOf("kind", [
    z.strictObject({ kind: z.literal("change"), items: z.array(only({ tool: Short, action: Short.nullable(), input: Json })).max(MAX_LISTED) }),
    z.strictObject({ kind: z.literal("question"), questions: z.array(Short).max(MAX_LISTED) }),
  ]).nullable(),
  /**
   * What was checked of its result as it ended, passed or not (`wrote`: it wrote in that table; `row`: the row that
   * started it met its conditions, `gone` once it was deleted; its version is its own workspace's, so not carried), and
   * what its agent says it checked (`claim`), never counted, and the branches it published (`published`).
   */
  proof: z
    .array(
      oneOf("kind", [
        z.strictObject({ kind: z.literal("wrote"), tableId: Named("tables"), passed: z.boolean(), at: Time }),
        z.strictObject({ kind: z.literal("row"), passed: z.boolean(), gone: z.boolean(), at: Time }),
        z.strictObject({ kind: z.literal("claim"), text: Short, at: Time }),
        // A branch its publish_branch pushed: the commit, and whether the host, read back, had it.
        z.strictObject({
          ...{ kind: z.literal("published"), repository: Short, branch: CheckBranch },
          ...{ sha: z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/), confirmed: z.boolean(), at: Time },
        }),
        // A runner's check, by the runner's name then; its output is content (`LONG`).
        z.strictObject({
          // Its branch is none ("") when it was to check the branch its Job publishes, and the Job published none.
          ...{ kind: z.literal("check"), runnerId: Named("runners").nullable(), repository: CheckRepository, branch: z.union([CheckBranch, z.literal("")]) },
          ...{
            sha: z
              .string()
              .regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/)
              .nullable(),
            passed: z.boolean().nullable(),
          },
          // A check of the branch its Job publishes: the commit it had to find. Absent from archives written before it.
          expected: z
            .string()
            .regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/)
            .nullable()
            .default(null),
          ...{ exitCode: z.int().min(0).max(255).nullable(), timedOut: z.boolean(), error: Short.nullable(), output: Long.nullable() },
          ...{ startedAt: Time, at: Time.nullable() },
          // Its correction loop (`engine/check-tries.ts`): an archive written before it has none.
          ...{ corrected: z.boolean().default(false), retried: z.boolean().default(false), more: z.int().min(0).max(1000).default(0) },
          ...{ askingId: Named("questions").nullable().default(null) },
          // Its agent's own check while it worked (`check_now`): an archive written before them has none.
          early: z.boolean().default(false),
          // GitHub's checks on its commit, waited for until `until` (`github-checks.ts`): an archive written before them has none.
          github: z.strictObject({ until: Time }).nullable().default(null),
          decided: z
            .strictObject({ outcome: z.enum(["accepted", "failed"]), personId: Named("people"), at: Time })
            .nullable()
            .default(null),
        }),
      ]),
    )
    .max(MAX_LISTED)
    // An archive written before a Job had its proof has none.
    .nullable()
    .default(null),
  /** The failed Job it runs again, while that is there; `byOther`: started by someone other than its person, on the workspace's credential. */
  rerunOfId: Id("jobs").nullable(),
  byOther: z.boolean(),
  rootId: Id("roots").nullable(),
  status: z.enum(RUN_STATUSES),
  error: Reason,
  createdAt: Time,
  finishedAt: Time.nullable(),
  failureSeenAt: Time.nullable(),
  failureSeenById: Person,
  contentRemovedAt: Time.nullable(),
  steeredAt: Time.nullable(),
  /** The conversation it is in: itself, for a chat; the one that asked, for a consulted Job. */
  conversationId: Id("jobs").nullable(),
  sharedAt: Time.nullable(),
  shareVersion: Count32,
  /** A managers' record: it used a table only managers open, and only they read it, where it goes as where it was. */
  managersOnly: z.boolean(),
  /** Started by a Private workflow: its steps may run its person's private agents. Null in an archive from before Custom workflows,
   * read from its limits as restored: then only a Private workflow kept itself as one. */
  privateStart: z.boolean().nullable(),
  /** Whether its agent was changed since its person last wrote there; null until they do. */
  agentChanged: z.boolean().nullable(),
  setupWakeAt: Time.nullable(),
  setupPostponedAt: Time.nullable(),
  /** Until when its person lets it go past the limit they set on their own subscription. */
  planOverrideUntil: Time.nullable(),
})
  .refine((j) => (j.source === "workflow") === (j.workflowId !== null), { path: ["workflowId"] })
  // The engine reads it before its version's (`defOf`), and has no other for an agent's.
  .refine((j) => (j.source === "workflow") === (j.def === null), { path: ["def"] })
  // Without it, a private conversation would be read as the workspace's.
  .refine((j) => j.source !== "agent" || j.def?.trigger.field.type !== "chat" || j.conversationId !== null, { path: ["conversationId"] });

/** A Job's input a person kept, to check a change of its agent against: a copy, for as long as that Job's content. */
const CaseRecord = only({
  id: Id("cases"),
  agentId: Id("agents"),
  input: oneOf("kind", [
    z.strictObject({ kind: z.literal("poll"), itemId: Named("items"), content: Long }),
    z.strictObject({ kind: z.literal("webhook"), itemId: Named("items"), outputs: Values }),
    z.strictObject({ kind: z.literal("event"), eventId: Event, outputs: Values }),
  ]),
  title: StorableText(MAX_CASE_TITLE),
  note: StorableText(MAX_CASE_NOTE).nullable(),
  /** The Job it was kept from. */
  jobId: Id("jobs").nullable(),
  keptById: Person,
  createdAt: Time,
  contentUntil: Time,
});

/** What a session was started with. */
const Start = only({
  sessionId: Named("sessions"),
  /** Its folder on its runner, as it is named there. */
  runKey: Name,
  systemPrompt: Long,
  prompt: Long,
  initialContext: Long.nullable(),
  expectedOutputs: z.array(only({ name: OutputField.shape.name, description: Short.nullable() })).max(MAX_LISTED),
  interactive: z.boolean(),
  restricted: z.boolean(),
  steered: z.boolean(),
  recap: z.boolean(),
  askTargets: z
    .array(
      oneOf("kind", [
        z.strictObject({ kind: z.literal("agent"), agentId: Named("agents"), name: Short, description: Words }),
        z.strictObject({ kind: z.literal("person"), personId: Named("people"), name: Short, description: Words }),
      ]),
    )
    .max(MAX_LISTED),
  escalate: z.boolean(),
  preferAgents: z.boolean(),
  /** It reads a stranger's text: its session may ask nobody anything. */
  asksNobody: z.boolean(),
  /** What it goes on with: a CLI's session by the CLI's name for it, or a cloud session. */
  resume: only({ cliSession: Name.nullable(), sessionId: Named("sessions").nullable() }).nullable(),
  files: z.array(only({ fileId: Named("files"), path: Name })).max(MAX_RESULT_FILES),
});
/** What a person picks for a chat; what a rule chooses is a harness's model, whose name may be longer. */
const Selection = { harnessId: Named("harnesses"), model: ChatSelection.shape.model, effort: Effort };
const Matched = { ...Selection, model: Name.nullable(), billing: rule.billing.unwrap().element };
const held = PendingAction.shape;
const heldCall = held.call.unwrap().shape;
const heldPlan = held.plan.unwrap().shape;
/** The budget that holds what waits. */
const Holder = { scope: z.enum(BUDGET_SCOPES), agentId: Agent, triggerId: Trigger, period: z.enum(BUDGET_PERIODS) };
/** One node of a Job or a run, with its session: enough for a cloud session to carry on, and for a CLI's to be resumed on its runner. */
const StepRecord = only({
  id: Id("steps"),
  jobId: Id("jobs"),
  nodeId: Name,
  iteration: Count32,
  status: z.enum(STEP_STATUSES),
  /** A cloud session of the archive's, or a runner's, which has no record: its questions name it alike. */
  sessionId: Named("sessions").nullable(),
  chatSelection: only({ ...Selection, pending: z.boolean() }).nullable(),
  /** The harness as it was when the session started: `runnerId` and `permissionMode` of a CLI alone. */
  harness: only({
    harnessId: Named("harnesses"),
    kind: z.enum(harnesses.kind.enumValues),
    runnerId: Named("runners").nullable(),
    permissionMode: ClaudePermissionMode.nullable(),
    model: Name.nullable(),
    effort: Effort,
  }).nullable(),
  /** Where its session runs: in Dispand (`cloud`), or on a runner. */
  runsOn: z.union([z.literal("cloud"), Named("runners")]).nullable(),
  start: Start.nullable(),
  startDeliveredAt: Time.nullable(),
  lastActivityAt: Time.nullable(),
  idleSince: Time.nullable(),
  /** The session to go on with: a CLI's own name for it, or the cloud session whose transcript it is. */
  resume: only({ cliSession: Name.nullable(), sessionId: Named("sessions").nullable() }).nullable(),
  shareVersion: Count32,
  /** A reopened chat waits for its former session to end. */
  resumeAfter: only({ sessionId: Named("sessions"), ended: z.boolean() }).nullable(),
  eventSeq: Count,
  inputsNumbered: Count32,
  inputsReceived: Count32,
  startInput: Count32.nullable(),
  carryFrom: Count32.nullable(),
  outputs: Values.nullable(),
  error: Reason,
  startedAt: Time.nullable(),
  finishedAt: Time.nullable(),
  harnessId: Id("harnesses").nullable(),
  /** What its agent's model rule chose. */
  matched: only(Matched).nullable(),
  /** The connections its rule waits on, each with its harness's runner and mode as it matched, in the rule's order. */
  candidates: z
    .array(only({ ...Matched, runnerId: Named("runners").nullable(), bypass: z.boolean() }))
    .max(MAX_LISTED)
    .nullable(),
  working: z.boolean(),
  turnStatus: z.enum(TURN_STATUSES),
  turnId: Name.nullable(),
  interruptible: z.boolean(),
  /** An interrupted turn, by the person's last message before it; null in it when there was none. */
  interruptedAfter: only({ messageId: Id("messages").nullable() }).nullable(),
  /** The input a Codex turn took, and the oldest one owed as a personal chat's worker started. */
  codexInputId: Named("messages", "questions").nullable(),
  workerStartedForId: Named("messages", "questions").nullable(),
  queuedAt: Time.nullable(),
  queueClass: z.enum(QUEUE_CLASSES).nullable(),
  pendingAction: only({
    kind: held.kind,
    paused: held.paused.unwrap().nullable(),
    need: held.need.unwrap().nullable(),
    call: only({ tokens: heldCall.tokens, cap: heldCall.cap, model: StorableText(maxOf(heldCall.model)) }).nullable(),
    by: only({ ...Holder, name: Name.nullable(), never: z.boolean() }).nullable(),
    /** The window of a plan's limit that holds it, and when that one ends: its person's own, or `runnerId`'s login's. */
    plan: only({ harness: heldPlan.harness, window: heldPlan.window, until: Time, runnerId: Named("runners").nullable() }).nullable(),
  }).nullable(),
  /** The wait it waited on as the workspace was exported, which doesn't travel: it ends where it lands, its agent told so (`Writer`). */
  wait: only({ kind: z.enum(WAIT_KINDS), until: Time }).nullable(),
  /** On whose credential: the workspace's, or its person's own subscription. */
  placement: oneOf("kind", [
    z.strictObject({ kind: z.literal("workspace") }),
    z.strictObject({ kind: z.literal("personal"), enrollmentId: Named("enrollments"), personId: Named("people") }),
  ]).nullable(),
  nativePlugins: z
    .array(only({ pluginId: Named("plugins"), name: Name }))
    .max(MAX_LISTED)
    .nullable(),
  /** What its runner's session may do unasked, by its servers' names there. */
  narrowed: z
    .array(only({ server: Name, unasked: z.array(Name).max(MAX_LISTED), denied: z.array(Name).max(MAX_LISTED).nullable() }))
    .max(MAX_LISTED)
    .nullable(),
  tokens: only({ input: Count.nullable(), output: Count.nullable(), cacheRead: Count.nullable(), cacheWrite: Count.nullable() }),
})
  .refine((s) => !(s.working && s.queuedAt !== null), { path: ["working"] })
  .refine((s) => (s.queuedAt === null) === (s.queueClass === null), { path: ["queueClass"] });

const shown = { fieldId: Named("fields"), name: Name };
/** A harness, and the model it calls (null: its CLI's own default), by name. */
const Side = only({ harness: Name, model: Name.nullable() });
const OTHER_TYPES = FIELD_TYPES.filter((type) => type !== "reference" && type !== "attachment");
/** What a message shows in place of words: a row as it was, or what its reader opens with their own rights. */
const Shown = oneOf("kind", [
  z.strictObject({
    kind: z.literal("record"),
    callId: Name,
    turnId: Name,
    /** The row its call named, as the model wrote it. */
    asked: Long,
    tableId: Named("tables"),
    rowId: Named("rows"),
    fields: z
      .array(
        oneOf("type", [
          z.strictObject({ ...shown, type: z.enum(OTHER_TYPES), value: z.union([Long, z.number(), z.boolean()]).nullable() }),
          z.strictObject({ ...shown, type: z.literal("reference"), rowId: Named("rows").nullable() }),
          z.strictObject({ ...shown, type: z.literal("attachment"), fileIds: z.array(Named("files")).max(CELL_LIMITS.attachments).nullable() }),
        ]),
      )
      .max(MAX_FIELDS),
  }),
  z.strictObject({
    kind: z.literal("artifact"),
    artifactId: Named("artifacts"),
    title: StorableText(maxOf(ShowInput.shape.title)),
    format: ShowInput.shape.format,
    size: Count,
    replacesId: Named("artifacts").nullable(),
  }),
  z.strictObject({ kind: z.literal("job"), jobId: Job }),
  /** A file its Job handed over, which is in the message's `files`. */
  z.strictObject({ kind: z.literal("file"), fileId: Named("files"), name: StorableText(MAX_FILE_NAME), size: Count }),
  /** Its conversation's setup. */
  z.strictObject({ kind: z.literal("setup") }),
  // A step of the setup its person did.
  ...(["signed-in", "settings-saved"] as const).map((kind) => z.strictObject({ kind: z.literal(kind), toolId: Named("tools"), name: Name })),
  ...(["model-connected", "runner-connected"] as const).map((kind) => z.strictObject({ kind: z.literal(kind), harnessId: Named("harnesses"), name: Name })),
  z.strictObject({ kind: z.literal("agent-set-up"), agentId: Named("agents"), name: Name }),
  z.strictObject({ kind: z.literal("steps-changed") }),
  /** An answer a lost session was given, which its resume carries again: what it allowed may already have been done. */
  z.strictObject({ kind: z.literal("answer-may-have-run"), questionId: Named("questions") }),
  /** Its person picked another harness or model: what it ran on and runs on next, by name. */
  z.strictObject({ kind: z.literal("switch"), from: Side, to: Side }),
  /** A call its limits let run unasked, or refused, by the rule that did. */
  z.strictObject({ kind: z.literal("limit"), outcome: z.enum(["allowed", "refused"]), rule: LimitRule.nullable() }),
  /** A chat's session was ended as its workspace got ready to be moved. */
  z.strictObject({ kind: z.literal("session-ended") }),
  /** A wait its agent made settled, or ended as its workspace moved; and its resume going on in a new session. */
  z.strictObject({ kind: z.literal("wait-over") }),
  z.strictObject({ kind: z.literal("fresh-session") }),
]);
/** One of a conversation or a step, in their order. Its text is whole, with what was still streaming into it. */
const MessageRecord = only({
  id: Id("messages"),
  jobId: Id("jobs"),
  stepId: Id("steps").nullable(),
  /** Whose it is; an agent's words are its Job's person's. */
  authorId: Person,
  role: z.enum(messages.role.enumValues),
  text: Long,
  files: Files,
  /** A call that shows its row once it is done. */
  toolCall: only({ callId: Name, turnId: Name, asked: Long }).nullable(),
  shown: Shown.nullable(),
  args: z
    .array(only({ name: Name, value: StorableText(MAX_TOOL_ARG), cut: z.boolean() }))
    .max(MAX_TOOL_ARGS)
    .nullable(),
  createdAt: Time,
  endedAt: Time.nullable(),
  /** A call's end, as its session told it. `denied`: an Approval refused it, so it never ran. */
  doneAt: Time.nullable(),
  denied: z.boolean(),
  deliveredAt: Time.nullable(),
  writtenAt: Time.nullable(),
  input: Count32.nullable(),
  carriedIn: Count32.nullable(),
});

const ArtifactRecord = only({
  id: Id("artifacts"),
  jobId: Id("jobs"),
  stepId: Id("steps").nullable(),
  messageId: Id("messages"),
  // Both empty once their content is removed.
  title: StorableText(maxOf(ShowInput.shape.title)),
  code: StorableText(maxOf(ShowInput.shape.code)),
  format: z.enum(artifacts.format.enumValues),
  replacesId: Named("artifacts").nullable(),
  createdAt: Time,
  /** The people who let it run by itself where they read it, each for themselves. */
  runsForIds: z.array(Id("people")).max(MAX_LISTED),
});

/** What a private conversation read of its person's other private things: they are told before they share it. */
const ReadRecord = only({
  id: Id("reads"),
  conversationId: Id("jobs"),
  source: oneOf("kind", [
    z.strictObject({ kind: z.literal("conversation"), jobId: Job }),
    z.strictObject({ kind: z.literal("memory") }),
    /** It began before its reads were kept. */
    z.strictObject({ kind: z.literal("before") }),
    /** A runner it left, which keeps a copy of it. */
    z.strictObject({ kind: z.literal("ranOn"), runnerId: Named("runners") }),
  ]),
});

/** An item a run first used while it was restricted: who may read the run must have access to it. One gone still restricts it. */
const LimitRecord = only({ id: Id("limits"), jobId: Id("jobs"), item: AccessItem, createdAt: Time });

/** A chat's message sent while it was busy, in the order they go. */
const QueuedRecord = only({
  id: Id("queued"),
  authorId: Person,
  jobId: Id("jobs"),
  stepId: Id("steps"),
  state: z.enum(CHAT_QUEUE_STATES),
  text: AgentStep.shape.prompt,
  skillId: Named("skills").nullable(),
  files: Files,
  error: Reason,
  steerTurn: Name.nullable(),
  /** The message it became, which has its id in the database. */
  messageId: Id("messages").nullable(),
  acknowledgedAt: Time.nullable(),
  createdAt: Time,
  updatedAt: Time,
});

const payload = {
  choice: QuestionPayload.options[0].shape.questions,
  permission: QuestionPayload.options[1].shape,
};
const asked = payload.choice.element.shape;
const option = asked.options.element.shape;
const spend = { estimatedMicros: Count, subscriptionMicros: Count };
const period = { start: Time, end: Time, timeZone: TimeZoneInput.shape.timeZone };
/** What a session asks, of a person or of another agent. */
const ASKED = [
  z.strictObject({
    kind: z.literal("choice"),
    questions: z
      .array(
        only({
          question: asked.question,
          header: asked.header,
          options: z.array(only({ label: option.label, description: option.description.unwrap().nullable() })).max(maxOf(asked.options)),
          multiSelect: z.boolean(),
        }),
      )
      .max(maxOf(payload.choice)),
  }),
  z.strictObject({
    kind: z.literal("permission"),
    toolName: payload.permission.toolName,
    input: Json,
    canAlwaysAllow: z.boolean(),
    remembers: payload.permission.remembers.unwrap().nullable(),
  }),
  z.strictObject({ kind: z.literal("confirm-outputs"), values: Values }),
  z.strictObject({ kind: z.literal("consult"), agentId: Named("agents"), question: Words }),
] as const;
const Asked = oneOf("kind", ASKED);
/** The same, or what is said of the workspace's spending or of a plugin. */
const Payload = oneOf("kind", [
  ...ASKED,
  z.discriminatedUnion("notice", [
    z.strictObject({ kind: z.literal("notice"), notice: z.literal("upgrade"), budgetCents: Cents, jobLimitCents: Cents }),
    /** An export of the workspace, told to each of its members. */
    z.strictObject({ kind: z.literal("notice"), notice: z.literal("exported"), personId: Named("people"), at: Time, purpose: z.enum(PURPOSES) }),
    /** A copy loaded into the workspace, told alike. */
    z.strictObject({ kind: z.literal("notice"), notice: z.literal("imported"), personId: Named("people"), at: Time }),
    /** A manager put the workspace's automations on hold, told to the other managers. */
    z.strictObject({ kind: z.literal("notice"), notice: z.literal("automationsHeld"), personId: Named("people") }),
    /** A trigger's or a scheduled workflow's work waiting for its person to get access back: what they may no longer open, and whom to ask. */
    z.strictObject({
      kind: z.literal("notice"),
      notice: z.literal("accessHeld"),
      source: oneOf("kind", [
        z.strictObject({ kind: z.literal("trigger"), triggerId: Named("triggers") }),
        z.strictObject({ kind: z.literal("workflow"), workflowId: Named("workflows", "deletedWorkflows") }),
      ]),
      closed: z.strictObject({
        kind: z.enum(["trigger", "agent", "workflow", "account"]),
        id: Named("triggers", "agents", "workflows", "deletedWorkflows", "tools"),
      }),
      askId: Named("people").nullable(),
      openedAt: Time,
    }),
    z.strictObject({ kind: z.literal("notice"), notice: z.literal("warned"), ...period, limitCents: Count, ...spend }),
    z.strictObject({
      kind: z.literal("notice"),
      notice: z.literal("reached"),
      ...Holder,
      name: Name.nullable(),
      agentName: Name.nullable(),
      ...period,
      reachedAt: Time,
      budgetCents: Cents,
      amounts: only({ limitCents: Count, ...spend, reserveMicros: Count.nullable() }),
      reopened: only({ kind: z.enum(["chat", "job"]), since: Time, personId: Named("people"), jobId: Job.nullable() }).nullable(),
    }),
    z.strictObject({
      kind: z.literal("notice"),
      notice: z.literal("jobLimit"),
      source: oneOf("kind", [
        z.strictObject({ kind: z.literal("trigger"), triggerId: Named("triggers"), name: Name.nullable() }),
        z.strictObject({ kind: z.enum(["workflowRun", "job"]), jobId: Job }),
      ]),
      agentName: Name.nullable(),
      openedAt: Time,
    }),
    /** About its question's plugin. `byId`: who installed or updated it before its scan was over. */
    z.strictObject({
      kind: z.literal("notice"),
      notice: z.literal("pluginScan"),
      scan: z.enum(["lateWarnings", "malware", "autoOff", "notesOff"]),
      count: Count,
      byId: Named("people").nullable(),
    }),
  ]),
]);
const answer = { permission: Answer.options[1].shape, consult: Answer.options[3].shape };
const notice = <A extends string>(action: A) => ({ kind: z.literal("notice"), action: z.literal(action) });
const Given = oneOf("kind", [
  /** By the question's own text. `picked`: a list where several could be. */
  z.strictObject({
    kind: z.literal("choice"),
    answers: z.array(only({ question: Short, picked: z.union([Short, z.array(Short).max(maxOf(asked.options))]) })).max(maxOf(payload.choice)),
  }),
  z.strictObject({
    kind: z.literal("permission"),
    decision: answer.permission.decision,
    message: Short.nullable(),
    remember: answer.permission.remember.unwrap().nullable(),
  }),
  z.strictObject({ kind: z.literal("confirm-outputs"), confirmed: z.boolean(), feedback: Words.nullable() }),
  z.strictObject({ kind: z.literal("consult"), outcome: answer.consult.outcome, text: Words }),
  z.discriminatedUnion("action", [
    z.strictObject({ kind: z.literal("notice"), action: z.enum(["acknowledged", "waited", "reset", "stopped", "released"]) }),
    z.strictObject({ ...notice("muted"), until: Time }),
    z.strictObject({ ...notice("topped-up"), cents: Cents }),
    z.strictObject({ ...notice("raised"), budget: only({ cents: Cents, period: z.enum(BUDGET_PERIODS) }).nullable() }),
    z.strictObject({ ...notice("let-go-on"), cents: Count }),
  ]),
]);
/** A cloud session's name for a tool: an agent's by its record, any other as Dispand calls it. `current`: the tool as it is here. */
const ToolKey = z.union([only({ toolId: Named("tools"), action: McpAction.shape.name, current: z.boolean() }), Short]);
/** The chat message, or the answer given as words, that an input of a session is: so that it is taken once. Null before the product kept it. */
const Taken = Named("messages", "questions").nullable();
/** A session Dispand runs itself, as it stands: with its transcript, all it needs to carry on. */
const SessionRecord = only({
  id: Id("sessions"),
  stepId: Id("steps"),
  harnessId: Named("harnesses"),
  model: Name.nullable(),
  effort: Effort,
  start: Start,
  status: z.enum(CLOUD_SESSION_STATUSES),
  turnId: Name.nullable(),
  /** What joins its transcript before its next model call. */
  queued: z.array(only({ text: Long, files: Files, messageId: Taken })).max(MAX_LISTED),
  /** The question it waits on, by its own name for it (`sessionQuestion` of the question's record), for one call, or none: whether a long turn goes on. */
  pending: only({ sessionQuestion: Name, callId: Long.nullable(), payload: Asked, tool: ToolKey.nullable() }).nullable(),
  approved: only({ callId: Long, tool: ToolKey.nullable() }).nullable(),
  /** The call running as the archive was written: never run again. */
  running: only({ callId: Long, tool: ToolKey }).nullable(),
  reminded: z.boolean(),
  seq: Count,
  /** Its last event, handed to the engine again when it starts. */
  lastEvent: Json.nullable(),
  createdAt: Time,
});
/** One item of a cloud session as its model sees it, in their order. A call's id is its provider's, and its name the model's: both are kept however long. */
const TranscriptRecord = oneOf("role", [
  z.strictObject({ id: Id("transcript"), sessionId: Id("sessions"), role: z.literal("user"), text: Long, files: Files, messageId: Taken }),
  z.strictObject({
    id: Id("transcript"),
    sessionId: Id("sessions"),
    role: z.literal("assistant"),
    text: Long,
    toolCalls: z.array(only({ callId: Long, name: Long, args: Json })).max(MAX_LISTED),
    /** What the provider sent, given back to it as it is: null for a turn cut short. */
    raw: Json.nullable(),
  }),
  z.strictObject({
    id: Id("transcript"),
    sessionId: Id("sessions"),
    role: z.literal("tool"),
    callId: Long,
    name: Long,
    result: Long,
    isError: z.boolean(),
  }),
]);

/** What a budget spent in a period, or a source's Jobs held at their limit each. */
const SpendingRecord = only({
  id: Id("spending"),
  scope: z.enum(spending.scope.enumValues),
  agentId: Agent,
  triggerId: Trigger,
  jobId: Job.nullable(),
  period: z.enum(BUDGET_PERIODS).nullable(),
  periodStart: Time.nullable(),
  periodEnd: Time.nullable(),
  settledMicros: Count,
  reachedAt: Time.nullable(),
  topUpCents: Count,
  toppedUpById: Person,
  muted: z.boolean(),
});
/** One model call, or what a CLI's report summed, at the price it had. */
const CallRecord = only({
  id: Id("calls"),
  at: Time,
  jobId: Job,
  stepId: Named("steps"),
  harnessId: Named("harnesses").nullable(),
  model: Name,
  agentId: Agent,
  agentName: Name.nullable(),
  triggerId: Trigger,
  triggerName: Name.nullable(),
  inputTokens: Count,
  cacheReadTokens: Count,
  cacheWriteTokens: Count,
  cacheWrite1hTokens: Count,
  outputTokens: Count,
  costMicros: Count,
  valueMicros: Count.nullable(),
  priceNotSet: z.boolean(),
  estimated: z.boolean(),
  planLogin: z.boolean(),
  /** On a person's own subscription: whose, while they are there. */
  personal: z.boolean(),
  personId: Person,
  enrollmentId: Named("enrollments").nullable(),
  provider: Name.nullable(),
}).refine((c) => c.enrollmentId === null || c.personal, { path: ["enrollmentId"] });
/**
 * A Job's call that may change something, as `tool_effects` records it: the tool, the action and how it ended, never its
 * input. One still under way is said `uncertain`: its answer can't come here.
 */
const ToolEffectRecord = only({
  id: Id("toolEffects"),
  jobId: Job,
  toolId: Named("tools"),
  action: Name,
  state: z.enum(["done", "failed", "uncertain", "happened", "notHappened", "declined"]),
  /** Made with a person's private account: told only to them (`personId`, while they are there), and to nobody once they aren't. */
  personal: z.boolean(),
  personId: Person,
  /** The Tool step that made it, and the Question a person was asked about it. */
  stepId: Named("steps").nullable(),
  questionId: Named("questions").nullable(),
  /** Who settled one whose answer was lost: its agent, nobody (a person chose for no one), or a person (`settledById`, while they are there). */
  settledBy: z.enum(["agent", "nobody", "person"]).nullable(),
  settledById: Person,
  startedAt: Time,
  settledAt: Time.nullable(),
}).refine((e) => e.personId === null || e.personal, { path: ["personId"] });
/**
 * A Job's helper, as `job_helpers` keeps it: what its CLI started inside a step's session, what it was asked, the end of what it
 * wrote, its counts and its own tokens (its Job's spending already counts them). One still running is said stopped: nothing runs
 * while a workspace moves, and its end can't come there.
 */
const HelperRecord = only({
  id: Id("helpers"),
  jobId: Id("jobs"),
  stepId: Id("steps"),
  /** The CLI's own ids, for it and for the helper that started it in the same session: no archive's. */
  key: StorableText(ID),
  parentKey: StorableText(ID).nullable(),
  status: z.enum(["completed", "failed", "stopped"]),
  description: StorableText(MAX_HELPER_DESCRIPTION),
  prompt: StorableText(MAX_HELPER_PROMPT),
  /** Its end, `MAX_HELPER_TEXT` characters as the database counts them: two UTF-16 units each at most. */
  text: StorableText(MAX_HELPER_TEXT * 2),
  toolCalls: Count.max(MAX_USAGE_CALLS),
  durationMs: Count.max(MAX_HELPER_MS),
  usage: z.array(ModelUsage).max(MAX_HELPER_MODELS),
  startedAt: Time,
  endedAt: Time.nullable(),
});
/** A deleted trigger's budget or limit per Job: it holds the Jobs that one started until its period ends. */
const EndedBudgetRecord = only({
  id: Id("endedBudgets"),
  kind: z.enum(["budget", "jobLimit"]),
  triggerId: Gone,
  name: Name.nullable(),
  period: z.enum(BUDGET_PERIODS).nullable(),
  cents: Cents.nullable(),
  setById: Person,
  endsAt: Time,
}).refine((b) => (b.kind === "budget") === (b.period !== null), { path: ["period"] });

/** What waits on a person or an agent, or did. */
const QuestionRecord = only({
  id: Id("questions"),
  ownerId: Person,
  jobId: Id("jobs").nullable(),
  /** The spending a notice is about. */
  spendingId: Id("spending").nullable(),
  /** The plugin a notice is about. */
  pluginId: Id("plugins").nullable(),
  stepId: Id("steps").nullable(),
  sessionId: Named("sessions").nullable(),
  /** Its session's name for it. */
  sessionQuestion: Name.nullable(),
  placement: z.enum(questions.placement.enumValues),
  kind: z.enum(QUESTION_KINDS),
  payload: Payload,
  /** What its person may have remembered. `marked`: asked of the tool with the address and account it has here. */
  remember: only({
    scopes: z.array(z.enum(["run", "always"])).max(2),
    subject: Subject,
    decisions: z
      .array(z.enum(["allow", "deny"]))
      .max(2)
      .nullable(),
    marked: z.boolean(),
  }).nullable(),
  status: z.enum(QUESTION_STATUSES),
  answer: Given.nullable(),
  /** What came of an allowed call that Dispand makes itself. */
  outcome: z.enum(QUESTION_OUTCOMES).nullable(),
  createdAt: Time,
  answeredAt: Time.nullable(),
  answeredBy: oneOf("type", [
    z.strictObject({ type: z.literal("user"), personId: Named("people"), replied: z.boolean() }),
    z.strictObject({ type: z.literal("agent"), agentId: Named("agents"), jobId: Job, name: Name }),
    z.strictObject({ type: z.literal("nobody") }),
  ]).nullable(),
  about: only({
    tool: Short,
    action: McpAction.shape.name,
    description: McpAction.shape.description,
    toolId: Named("tools").nullable(),
    /** Why a call with limits asked: they had ended, or the call or a rule of them. */
    limit: z
      .union([
        only({ why: z.enum(["ended", "extra"]) }),
        only({ kind: z.enum(["run-when", "never-when"]), index: Count32, why: z.enum(["fails", "missing", "type", "address"]), rule: LimitRule }),
      ])
      .nullable(),
  }).nullable(),
  proposalId: Named("proposals").nullable(),
  consumedAt: Time.nullable(),
  deliveredAt: Time.nullable(),
  input: Count32.nullable(),
  carriedIn: Count32.nullable(),
  orphaned: z.boolean(),
  /** Asked beside its Job, of its person alone, about their own account (`tools/ask-later.ts`): nobody takes it over. */
  apart: z.boolean(),
  rootId: Id("roots").nullable(),
  consultJobId: Id("jobs").nullable(),
  addresseeAgentId: Id("agents").nullable(),
  addresseeId: Person,
  route: only({
    hop: z.int().min(0).max(3),
    reason: z.enum(["starter", "picked", "noFit", "creator", "orgOwner", "workflow", "passed", "taken"]),
    /** Who passed it on, or took it over (`passed`, `taken`). */
    byId: Named("people").nullable(),
    triedIds: z.array(Named("people")).max(MAX_LISTED),
    left: z.enum(["notAllowed", "timeout"]).nullable(),
  }).nullable(),
  answerBy: Time.nullable(),
  /** The grant of the worker that asked. */
  grantId: Named("personalGrants").nullable(),
  consent: oneOf("state", [
    z.strictObject({ state: z.literal("awaiting"), enrollmentId: Named("enrollments") }),
    z.strictObject({ state: z.literal("given"), enrollmentId: Named("enrollments"), personId: Named("people"), at: Time }),
  ]).nullable(),
})
  .refine((q) => (q.kind === "notice" ? q.jobId === null : true) && (q.jobId !== null || q.spendingId !== null || q.pluginId !== null), { path: ["jobId"] })
  .refine((q) => (q.kind === "notice") === (q.payload.kind === "notice"), { path: ["payload"] });

const Sha = Name.min(1);
/** What a drafted setup tells whoever approves it. */
const SetupNotes = z.array(StorableText(MAX_SETUP_NOTE)).max(MAX_SETUP_NOTES).nullable();
/** A trigger's change, deletion or release: since when a person held it as it was proposed. A later hold wins over it. */
const OverHold = Time.nullable();
/** The writes of a proposal, each a tool's name and its input. */
const ProposalRecord = only({
  id: Id("proposals"),
  ownerId: Person,
  jobId: Id("jobs"),
  agentId: Named("agents"),
  items: z
    .array(
      only({
        tool: Name,
        input: Json,
        from: Short.nullable(),
        usedAt: Time.nullable(),
        pending: z.boolean(),
        failed: z.boolean(),
        /** With `failed`: a restart cut its call, which may have made it all the same. */
        interrupted: z.boolean(),
        /** Why its call was refused, as the product keeps it. */
        reason: Json.nullable(),
        overHold: OverHold,
        contentRemoved: z.boolean(),
        /** What it made, by `inCode` while that is there. */
        created: Name.nullable(),
        nameField: Name.nullable(),
        toolPermissions: z
          .array(
            only({
              /** A tool, or the one another item makes, by its place. */
              toolId: z.union([Named("tools"), only({ $item: Count32 })]),
              unasked: z.array(McpAction.shape.name).max(MAX_LISTED),
              current: z.boolean(),
              strict: z.boolean(),
            }),
          )
          .max(MAX_LISTED)
          .nullable(),
        shown: Json.nullable(),
      }),
    )
    .max(MAX_ITEMS),
  plugin: StorableText(MAX_PLUGIN).nullable(),
  outcome: StorableText(MAX_OUTCOME).nullable(),
  difference: StorableText(MAX_DIFFERENCE).nullable(),
  groups: z
    .array(only({ name: StorableText(MAX_GROUP_NAME), items: z.array(Count32).max(MAX_ITEMS) }))
    .max(MAX_ITEMS)
    .nullable(),
  /**
   * A fix Stem drafted from a plugin's newer version: of which reading, for whom, and each edit of a use, with the text it was
   * drafted against and the changed element it answers. Asked once that version is installed.
   */
  notes: only({
    readingId: Named("releaseNotes"),
    pluginId: Named("plugins"),
    sha: Sha,
    toId: Named("people").nullable(),
    edits: z
      .array(
        only({
          kind: z.enum(["agent", "trigger", "workflow"]),
          useId: Named("agents", "triggers", "workflows", "deletedWorkflows"),
          field: Name,
          before: Long,
          after: Long,
          answers: Name,
          mark: z.enum(["files", "notes"]),
        }),
      )
      .max(MAX_LISTED),
  }).nullable(),
  setupNotes: SetupNotes,
  status: z.enum(proposals.status.enumValues),
  questionId: Named("questions").nullable(),
  createdAt: Time,
  settledAt: Time.nullable(),
});

const steps = AskStepsInput.shape.add.unwrap().element.shape;
const instructions = steps.instructions.unwrap();
/** What a conversation's agent asked its person to do themselves, in their order. */
const SetupStepRecord = only({
  id: Id("setupSteps"),
  jobId: Id("jobs"),
  // Empty once its content is removed; a manager's step has a title of its own, of 200 characters.
  title: Name,
  note: StorableText(maxOf(steps.note)).nullable(),
  instructions: z.array(StorableText(maxOf(instructions.element))).max(maxOf(instructions)),
  otherwise: StorableText(maxOf(steps.otherwise)).nullable(),
  required: z.boolean(),
  state: z.enum(SETUP_STEP_STATES),
  createdAt: Time,
  changedAt: Time.nullable(),
  /** What only a manager may approve, once left out of a member's proposal. */
  manager: only({
    items: z
      .array(
        only({
          tool: Name,
          input: JsonText(MAX_PROPOSAL, false),
          /** The workflow it was proposed to save over, which must still be so. */
          current: only({ version: z.int32().min(1), name: SaveInput.shape.name }).nullable(),
          overHold: OverHold,
        }),
      )
      .max(MAX_ITEMS),
    fromId: Named("proposals").nullable(),
    plugin: StorableText(MAX_PLUGIN).nullable(),
    notes: SetupNotes,
    proposalId: Named("proposals").nullable(),
    toId: Named("people").nullable(),
    stopped: z.boolean(),
  }).nullable(),
});

const conflict = {
  id: Id("conflicts"),
  ownerId: Person,
  pluginId: Id("plugins"),
  field: Short,
  old: Json.nullable(),
  mine: Json.nullable(),
  next: Json.nullable(),
  merged: Json.nullable(),
  status: z.enum(pluginConflicts.status.enumValues),
  jobId: Id("jobs").nullable(),
  createdAt: Time,
};
/** A field of a plugin's element that both its owner and an update changed. */
const ConflictRecord = oneOf("kind", [
  z.strictObject({ ...conflict, kind: z.literal("tool"), toolId: Named("tools") }),
  z.strictObject({ ...conflict, kind: z.literal("trigger"), triggerId: Named("triggers") }),
  z.strictObject({ ...conflict, kind: z.literal("table"), tableId: Named("tables") }),
  z.strictObject({ ...conflict, kind: z.literal("skill_file"), skillId: Named("skills") }),
]);

/**
 * What Stem found in a newer version of a plugin, once per version. An element is `<kind>:<id>`, its id by `inCode` while that is
 * there. `shown`: the digest of each text its Job read whole, which a fix must still find; null before a Job read any.
 */
const ReleaseNotesRecord = only({
  id: Id("releaseNotes"),
  pluginId: Id("plugins"),
  sha: Sha,
  version: Name.nullable(),
  jobId: Id("jobs").nullable(),
  status: z.enum(pluginReadings.status.enumValues),
  /** Why it failed, a kind. */
  reason: Name.nullable(),
  uses: z
    .array(only({ element: Name, kind: Name, user: Name, name: Short, ownerId: Named("people").nullable(), via: Name, edited: z.boolean() }))
    .max(MAX_LISTED),
  changed: z.array(Name).max(MAX_LISTED),
  shown: z
    .array(only({ text: Short, digest: Name }))
    .max(MAX_LISTED)
    .nullable(),
  noNotes: z.boolean(),
  createdAt: Time,
});

/** One due time of a schedule, a trigger's or a workflow's, once. */
const FireRecord = only({
  id: Id("fires"),
  ownerId: Person,
  triggerId: Id("triggers").nullable(),
  workflowId: Workflow.nullable(),
  scheduledFor: Time,
  status: z.enum(SCHEDULE_FIRE_STATUSES),
  jobId: Id("jobs").nullable(),
  message: Reason,
  createdAt: Time,
}).refine((f) => (f.triggerId === null) !== (f.workflowId === null), { path: ["triggerId"] });
/** A cell as it was, whatever its field is now: always whole, as a row's (`parts.ts`). What it names of the workspace is by `inCode`. */
const Was = z.union([StorableText(CELL_LIMITS["long-text"]), z.number(), z.boolean(), z.array(StorableText(MAX_NAME)).max(CELL_LIMITS.attachments)]).nullable();
const Before = z.array(only({ fieldId: Named("fields"), value: Was })).max(MAX_LISTED);
/** What triggers saw or have to see: a change of a row that waits for none (one that does is in `changes`), a question's or a Job's. */
const EventRecord = only({
  id: Id("events"),
  ownerId: Person,
  operation: z.enum(EVENT_OPERATIONS),
  about: oneOf("kind", [
    z.strictObject({
      kind: z.literal("row"),
      tableId: Named("tables"),
      rowId: Named("rows"),
      /** The row's version this change wrote, as stored. */
      rowVersion: z.int().min(1).nullable(),
      changedFieldIds: z.array(Named("fields")).max(MAX_LISTED),
      before: Before,
      after: Before,
    }),
    z.strictObject({
      kind: z.literal("question"),
      questionId: Named("questions"),
      asked: z.enum(QUESTION_KINDS),
      jobId: Job.nullable(),
      agentId: Agent,
      stepId: Named("steps").nullable(),
    }),
    z.strictObject({ kind: z.literal("job"), jobId: Job, agentId: Agent, triggerId: Trigger, cause: Name.nullable(), status: z.enum(RUN_STATUSES) }),
  ]),
  actor: Actor,
  /** The agent whose Job wrote it, kept when its Job is gone; absent in an archive older than it. */
  agentId: Agent.optional(),
  rootId: Id("roots").nullable(),
  createdAt: Time,
  processedAt: Time.nullable(),
  contentRemovedAt: Time.nullable(),
});
/** What an event did for a trigger. One that waits for its Job on a change of a row is in the change (`waitingTriggerIds`). */
const EventFireRecord = only({
  id: Id("eventFires"),
  ownerId: Person,
  triggerId: Id("triggers"),
  eventId: z.union([Id("events"), Id("changes")]),
  status: z.enum(EVENT_FIRE_STATUSES),
  jobId: Id("jobs").nullable(),
  message: Reason,
  heldBy: only(Holder).nullable(),
  createdAt: Time,
  startedAt: Time.nullable(),
}).refine((f) => f.status !== "deferred" || f.eventId.startsWith("ev"), { path: ["eventId"] });
const PollRecord = only({
  id: Id("polls"),
  ownerId: Person,
  triggerId: Id("triggers"),
  at: Time,
  status: z.enum(POLL_STATUSES),
  found: Count32,
  fresh: Count32,
  message: Reason,
});

/** What an agent told its Job's person without waiting for them. */
const NoteRecord = only({
  id: Id("notes"),
  jobId: Id("jobs"),
  addresseeId: Id("people"),
  text: StorableText(MAX_NOTE).min(1),
  createdAt: Time,
  readAt: Time.nullable(),
  /** When it went in an e-mail: never again. */
  emailedAt: Time.nullable(),
});

const KNOWN = new Set<string>(AUDIT_ACTIONS);
/** One this install doesn't record, or no longer does, stays an earlier one, by its name: no row is refused for its action. */
export const Action = z.preprocess(
  (value) => {
    const name = typeof value === "object" && value !== null && "earlier" in value ? value.earlier : value;
    return typeof name === "string" && KNOWN.has(name) ? name : typeof value === "string" ? { earlier: value } : value;
  },
  z.union([z.enum(AUDIT_ACTIONS), only({ earlier: Name.min(1) })]),
);
/** A kind of the product's own, in the place of a table. */
const BuiltIn = z.enum([JOB, INTERACTION]);
/** What an Audit row's details name, by the key it is under. */
const DETAIL_IDS = {
  userId: Named("people").optional(),
  workspaceId: Gone.optional(),
  /** A Job's waits stay in their install (`tables.ts`). */
  waitId: Gone.optional(),
  replaces: Gone.optional(),
  /** So do its staged pushes (`tables.ts`). */
  stagedPushId: Gone.optional(),
  replacedPushId: Gone.optional(),
  helperId: Named("helpers").optional(),
  agentId: Named("agents").optional(),
  harnessId: Named("harnesses").optional(),
  runnerId: Named("runners").optional(),
  triggerId: Named("triggers").optional(),
  rootId: Named("roots").optional(),
  questionId: Named("questions").optional(),
  consultedJobId: Job.optional(),
  proposalId: Named("proposals").optional(),
  toolId: Named("tools").optional(),
  tableId: z.union([Named("tables"), BuiltIn]).optional(),
  rowId: Named("rows").optional(),
  eventId: Event.optional(),
  memoryId: Named("memories", "privateMemories").optional(),
  /** An AI app's connection, or what lets a step spend a person's subscription. */
  grantId: Named("connections", "personalGrants").optional(),
  enrollmentId: Named("enrollments").optional(),
  setupStepId: Named("setupSteps").optional(),
  rerunOfJobId: Job.optional(),
  writerJobId: Job.optional(),
  noteId: Named("notes").optional(),
  messageId: Named("messages").optional(),
  attachmentId: Named("files").optional(),
  elementId: Named("agents", "tools", "triggers", "tables", "skills").optional(),
  to: Named("people").optional(),
  from: Named("people").optional(),
  // A row's details are 2,000 bytes at most (`MAX_DETAILS`): fewer ids than that.
  addedUserIds: z.array(Named("people")).max(2000).optional(),
  removedUserIds: z.array(Named("people")).max(2000).optional(),
};
const DETAILS = { ...AuditDetails.shape, ...DETAIL_IDS };
/** Details without what this version has no place for. */
export const fitDetails = (details: z.infer<typeof Details>): z.infer<typeof Details> =>
  Object.fromEntries(Object.entries(details).filter(([key, value]) => DETAILS[key as keyof typeof DETAILS]?.safeParse(value).success));
/** As they are stored: a text from before a row's were cut is longer. */
const Details = only(DETAILS).superRefine((details, ctx) => {
  if (!allStorable(details)) ctx.addIssue({ code: "custom" });
  for (const [key, value] of Object.entries(details))
    if (typeof value === "string" && value.length > TEXT)
      ctx.addIssue({ code: "too_big", origin: "string", maximum: TEXT, inclusive: true, input: value, path: [key] });
});
/** Every kind a row may be about: `workspace` is none the archive has. */
const RESOURCES = [
  ...(["jobs", "roots", "questions", "tools", "skills", "triggers", "polls", "tables", "rows", "fields", "agents", "harnesses"] as const),
  ...(["proposals", "plugins", "marketplaces", "memories", "privateMemories", "artifacts", "pages", "ownPages", "people"] as const),
  ...(["workflows", "deletedWorkflows", "connections", "teams", "cases"] as const),
];
/** A row of the Audit. Its keys that name a Job are what the product reads to tell whose conversation it is of. */
const AuditRecord = only({
  id: Id("audit"),
  ownerId: Person,
  at: Time,
  actor: oneOf("type", [
    z.strictObject({ type: z.literal("user"), personId: Named("people") }),
    z.strictObject({ type: z.literal("job"), jobId: Job }),
    z.strictObject({ type: z.literal("agent"), agentId: Named("agents") }),
    z.strictObject({ type: z.literal("scheduler") }),
  ]),
  agentId: Agent,
  jobId: Job.nullable(),
  action: Action,
  resource: z.enum(AUDIT_RESOURCES),
  resourceId: z.union([Named(...RESOURCES), BuiltIn]).nullable(),
  result: z.enum(AUDIT_RESULTS),
  details: Details,
});

const entry = {
  path: MemoryEntryInput.shape.path,
  name: MemoryEntryInput.shape.name,
  description: MemoryEntryInput.shape.description,
  type: MemoryEntryInput.shape.type,
  body: MemoryEntryInput.shape.body,
};
/** An entry of `personId`'s own memory with an agent: nobody else's to read. */
const PrivateMemoryRecord = only({
  id: Id("privateMemories"),
  personId: Id("people"),
  agentId: Id("agents"),
  ownerId: Person,
  ...entry,
  writtenBy: only({ agentId: Agent, configure: z.boolean() }).nullable(),
  acceptedAt: Time.nullable(),
  removedAt: Time.nullable(),
  updatedAt: Time,
});
/** A memory entry as each write left it, shared or private as its entry is. The latest is the entry. */
const RevisionRecord = only({
  id: Id("revisions"),
  memoryId: z.union([Id("memories"), Id("privateMemories")]),
  revision: z.int32().min(1),
  ...entry,
  removed: z.boolean(),
  author: oneOf("type", [
    z.strictObject({ type: z.literal("user") }),
    z.strictObject({ type: z.literal("agent"), agentId: Named("agents"), jobId: Job, configure: z.boolean() }),
  ]),
  createdAt: Time,
});

/** A page of a person's own, with the widgets that name it. */
const OwnPageRecord = only({ id: Id("ownPages"), ownerId: Person, access: z.enum(PAGE_ACCESS), title: PageTitle, createdAt: Time }).refine(
  // A private one goes with its person; one with no owner is the workspace's, or its list's.
  (p) => p.ownerId !== null || !ownersAlone(p),
  { path: ["ownerId"] },
);
/** As low as it is: a new one goes below every other, past what a person may drag one to. */
const Position = only({ ...GridPos.shape, y: Count });
const widget = {
  id: Id("widgets"),
  pageId: Id("ownPages"),
  title: PageTitle,
  layout: only({ lg: Position, md: Position, sm: Position } satisfies Record<Breakpoint, z.ZodType>),
  createdAt: Time,
};
/** Those of its fields still there: maybe none. */
const Shows = z.array(Id("fields")).max(MAX_WIDGET_FIELDS);
/** A Number's or a Chart's rows and figure: a field that is gone is null, which keeps no row and gives no figure. */
const figure = {
  filters: z
    .array(only({ fieldId: Id("fields").nullable(), op: Filter.shape.op, value: Filter.shape.value.unwrap().nullable() }))
    .max(maxOf(RowQuery.shape.filters)),
  measure: z.union([only({ op: z.literal("count") }), only({ op: z.enum(["sum", "average", "min", "max"]), fieldId: Id("fields").nullable() })]),
};
const Step = z.enum(["day", "week", "month"]);
const Grouped = z.union([only({ fieldId: Id("fields").nullable(), step: Step }), only({ createdAt: z.literal(true), step: Step })]);
const WidgetRecord = oneOf("type", [
  z.strictObject({ ...widget, type: z.literal("workflow-form"), workflowId: Workflow }),
  z.strictObject({ ...widget, type: z.literal("trigger-form"), triggerId: Id("triggers") }),
  z.strictObject({ ...widget, type: z.literal("grid"), tableId: Id("tables"), fieldIds: Shows, coverFieldId: Id("fields").nullable() }),
  z.strictObject({
    ...widget,
    type: z.literal("table"),
    tableId: Id("tables"),
    fieldIds: Shows,
    sort: only({ fieldId: Id("fields"), dir: Sort.shape.dir }).nullable(),
  }),
  z.strictObject({ ...widget, type: z.literal("number"), tableId: Id("tables"), ...figure }),
  z.strictObject({ ...widget, type: z.literal("chart"), tableId: Id("tables"), ...figure, groupBy: Grouped, showAs: ChartConfig.shape.showAs }),
]);
/** A page a person keeps in their sidebar, their own or the workspace's. */
const PinRecord = only({ id: Id("pins"), pageId: z.union([Id("pages"), Id("ownPages")]), personId: Id("people"), createdAt: Time });

/** The schema of each kind's records. */
export const HISTORY = {
  deletedWorkflows: DeletedWorkflowRecord,
  versions: VersionRecord,
  roots: RootRecord,
  jobs: JobRecord,
  cases: CaseRecord,
  steps: StepRecord,
  messages: MessageRecord,
  artifacts: ArtifactRecord,
  reads: ReadRecord,
  limits: LimitRecord,
  queued: QueuedRecord,
  sessions: SessionRecord,
  transcript: TranscriptRecord,
  spending: SpendingRecord,
  calls: CallRecord,
  toolEffects: ToolEffectRecord,
  helpers: HelperRecord,
  endedBudgets: EndedBudgetRecord,
  questions: QuestionRecord,
  proposals: ProposalRecord,
  setupSteps: SetupStepRecord,
  conflicts: ConflictRecord,
  releaseNotes: ReleaseNotesRecord,
  fires: FireRecord,
  events: EventRecord,
  eventFires: EventFireRecord,
  polls: PollRecord,
  notes: NoteRecord,
  audit: AuditRecord,
  privateMemories: PrivateMemoryRecord,
  revisions: RevisionRecord,
  ownPages: OwnPageRecord,
  widgets: WidgetRecord,
  pins: PinRecord,
} satisfies Record<HistoryKind, z.ZodType>;

/** Those of every kind after the setup. */
export const LATER = { ...HISTORY, ...INSTALL };

const KEYS = Object.fromEntries(
  Object.entries({ ...DATA, ...SETUP, ...LATER } satisfies Record<Kind, z.ZodType>).map(([kind, schema]) => [kind, new Set(topKeys(schema))]),
) as Record<Kind, Set<string>>;
/** The first key of a record, or of a part of one, that its kind doesn't have. */
export function unknownKey(kind: Kind, part: Record<string, unknown>): string | undefined {
  for (const key in part) if (!KEYS[kind].has(key)) return key;
  return undefined;
}

export type HistoryRecord<K extends HistoryKind> = z.infer<(typeof HISTORY)[K]>;
export type RecordOf<K extends SetupKind | LaterKind> = K extends SetupKind
  ? SetupRecord<K>
  : K extends HistoryKind
    ? HistoryRecord<K>
    : K extends InstallKind
      ? InstallRecord<K>
      : never;
/** A workspace's history, each kind in the order its things were made: messages, queued ones, transcripts and setup steps have no other. The writer reads each more than once. */
export type HistoryModel = { [K in HistoryKind]: AsyncIterable<HistoryRecord<K>> };
/**
 * A workspace as the reader gives it: each kind is a stream, read again from the archive, as any may be too large to hold. Where
 * a record names a long text (`textId`), `texts` has it, in the order the writer's records name them.
 */
export type WorkspaceModel = {
  workspace: string;
  /** The public address of the install it comes from. */
  address: string;
  /** A backup's workspace kept working where it was. */
  purpose: (typeof PURPOSES)[number];
  /** How many open page requests stayed on that install. */
  pageRequestsLeft: number;
  tables: AsyncIterable<ArchiveTable>;
  fields: AsyncIterable<ArchiveField>;
  rows: AsyncIterable<ArchiveRow>;
  files: AsyncIterable<ArchiveFile>;
  texts: AsyncIterable<{ id: string; size: number; bytes: AsyncIterable<Uint8Array> }>;
} & { [K in SetupKind]: AsyncIterable<SetupRecord<K>> } & HistoryModel &
  InstallModel;
