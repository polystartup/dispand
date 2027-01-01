import { oneLine } from "../text.ts";
import { ACCESS_ITEMS, type Kind, kindOf, refuse } from "./format.ts";
import { LONG } from "./long.ts";

/** What an item of an access list, or of a run's limits, may be. */
const ITEMS = [...new Set(Object.values(ACCESS_ITEMS).flat())];
/**
 * Every place of a record that holds an archive id, and the kind of record it names: the reader checks what records name
 * through this table, and a test walks the schemas for a place that is missing here. `[]`: each item of a list. Not here,
 * as only the archive's fields say what they hold: a row's or a change's cells (`checkCells`), and a page's code and the
 * history's texts (`idsInCode`). A place may name one of several kinds, or in the history a thing that is gone (`GONE`).
 */
const PLACES: Record<Kind, Record<string, Kind | readonly Kind[]>> = {
  tables: { ownerId: "people", parentFieldId: "fields" },
  fields: { ownerId: "people", tableId: "tables", referencesTableId: "tables" },
  rows: { ownerId: "people", tableId: "tables" },
  files: { ownerId: "people", jobId: "jobs" },
  texts: {},
  people: {},
  invitations: { inviterId: "people" },
  teams: { "memberIds[]": "people" },
  runners: { ownerId: "people" },
  harnesses: { ownerId: "people", runnerId: "runners" },
  marketplaces: { ownerId: "people" },
  plugins: {
    ownerId: "people",
    marketplaceId: "marketplaces",
    autoUpdateById: "people",
    "created.tables[].tableId": "tables",
    "created.fields[].fieldId": "fields",
    "created.agents[].agentId": "agents",
    "created.triggers[].triggerId": "triggers",
    "created.tools[].toolId": "tools",
    "files[].fileId": "files",
    "native.files[].fileId": "files",
  },
  pluginTables: { pluginId: "plugins", tableId: "tables", "fields[].fieldId": "fields" },
  tools: { ownerId: "people", runnerId: "runners", signedInById: "people", connectedById: "people", "plugin.pluginId": "plugins" },
  skills: { ownerId: "people", pluginId: "plugins", "requiredToolIds[]": "tools", "files[].fileId": "files", "upstream[].fileId": "files" },
  agents: {
    ownerId: "people",
    "dataTables[]": "tables",
    "skillPackageIds[]": "skills",
    "toolIds[]": "tools",
    "consults[]": "agents",
    harnessId: "harnesses",
    "modelRule.harnessIds[]": "harnesses",
    "escalations[]": "people",
    "nativePluginIds[]": "plugins",
    "plugin.pluginId": "plugins",
    "plugin.tables[].tableId": "tables",
  },
  triggers: {
    ownerId: "people",
    agentId: "agents",
    "config.tableId": "tables",
    "config.fieldIds[]": "fields",
    "config.conditions[].fieldId": "fields",
    "config.take.priorityFieldId": "fields",
    "config.toolId": "tools",
    "doneWhen.wroteIn.tableId": "tables",
    "doneWhen.rowMeets[].fieldId": "fields",
    changedById: "people",
    heldById: "people",
    "plugin.pluginId": "plugins",
    "plugin.upstream.config.tableId": "tables",
    "plugin.upstream.config.fieldIds[]": "fields",
    "plugin.upstream.config.conditions[].fieldId": "fields",
    "plugin.upstream.config.take.priorityFieldId": "fields",
    "plugin.upstream.config.toolId": "tools",
    "plugin.upstream.doneWhen.wroteIn.tableId": "tables",
    "plugin.upstream.doneWhen.rowMeets[].fieldId": "fields",
  },
  items: { triggerId: "triggers", jobId: "jobs" },
  takes: { triggerId: "triggers", tableId: "tables", rowId: "rows", eventId: ["events", "changes"], jobId: "jobs", declinedJobId: "jobs" },
  changes: {
    ownerId: "people",
    tableId: "tables",
    rowId: "rows",
    "changedFieldIds[]": "fields",
    personId: "people",
    agentId: "agents",
    jobId: "jobs",
    stepId: "steps",
    rootId: "roots",
    "waitingTriggerIds[]": "triggers",
  },
  workflows: {
    ownerId: "people",
    savedById: "people",
    "def.trigger.field.agentId": "agents",
    "def.steps[].agentId": "agents",
    "def.steps[].toolId": "tools",
    "def.steps[].tableId": "tables",
    "def.steps[].inputs[].fieldId": "fields",
    "def.steps[].filters[].fieldId": "fields",
    "schedule.ownerId": "people",
  },
  pages: {
    ownerId: "people",
    "approvals[].powers.deleteTables[]": "tables",
    "approvals[].powers.deleteRows[]": "tables",
    "approvals[].powers.changeTables[]": "tables",
    "approvals[].powers.addRows[]": "tables",
    "approvals[].powers.changeRows[]": "tables",
    "approvals[].powers.startAgents[]": "triggers",
    "approvals[].powers.startWorkflows[]": "workflows",
    "approvals[].powers.switchTriggers.triggers[]": "triggers",
    "approvals[].powers.switchTriggers.agents[]": "agents",
    "approvals[].powers.askApproval.to[]": "people",
    "approvals[].powers.askApproval.teams[]": "teams",
    "approvals[].powers.askApproval.changes.addRows[]": "tables",
    "approvals[].powers.askApproval.changes.changeRows[]": "tables",
    "approvals[].powers.askApproval.changes.deleteRows[]": "tables",
    "approvals[].powers.read[]": "tables",
    "approvals[].powers.seeWorkLists[]": "tables",
    "approvals[].powers.installPlugins.plugins[].marketplaceId": "marketplaces",
    "approvals[].powers.seeTimeline[]": "tables",
    "approvals[].agentId": "agents",
    "approvals[].approvedById": "people",
  },
  grants: { "item.id": ITEMS, "subject.personId": "people", "subject.teamId": "teams" },
  memories: { ownerId: "people", tableId: "tables", agentId: "agents", "writtenBy.agentId": "agents" },
  settings: { releaseNotesById: "people", automationsHeldById: "people" },
  budgets: { agentId: "agents", triggerId: "triggers", setById: "people" },
  prices: { harnessId: "harnesses", setById: "people" },
  decisions: { agentId: "agents", toolId: "tools" },
  secrets: { harnessId: "harnesses", toolId: "tools", triggerId: "triggers", runnerId: "runners" },
  deletedWorkflows: {
    ownerId: "people",
  },
  versions: {
    workflowId: ["workflows", "deletedWorkflows"],
    savedById: "people",
    "def.trigger.field.agentId": "agents",
    "def.steps[].agentId": "agents",
    "def.steps[].toolId": "tools",
    "def.steps[].tableId": "tables",
    "def.steps[].inputs[].fieldId": "fields",
    "def.steps[].filters[].fieldId": "fields",
  },
  roots: {
    ownerId: "people",
    jobId: "jobs",
    declinedJobId: "jobs",
  },
  jobs: {
    ownerId: "people",
    workflowId: ["workflows", "deletedWorkflows"],
    agentId: "agents",
    triggerId: "triggers",
    "madeBy.triggerId": "triggers",
    "def.trigger.field.agentId": "agents",
    "def.steps[].agentId": "agents",
    "def.steps[].toolId": "tools",
    "def.steps[].tableId": "tables",
    "def.steps[].inputs[].fieldId": "fields",
    "def.steps[].filters[].fieldId": "fields",
    "agent.agentId": "agents",
    "agent.harnessId": "harnesses",
    "agent.modelRule.harnessIds[]": "harnesses",
    "agent.skills[].skillId": "skills",
    "agent.invokedSkillIds[]": "skills",
    "agent.tools[].toolId": "tools",
    "agent.dataTables[]": "tables",
    "agent.consults[]": "agents",
    "agent.escalations[]": "people",
    "remembered.allow[].agentId": "agents",
    "remembered.allow[].toolId": "tools",
    "remembered.deny[].agentId": "agents",
    "remembered.deny[].toolId": "tools",
    "cause.eventId": ["events", "changes"],
    "cause.jobId": "jobs",
    "cause.rootJobId": "jobs",
    "cause.triggerId": "triggers",
    "cause.itemId": "items",
    "cause.questionId": "questions",
    "cause.pluginId": "plugins",
    "cause.pageId": ["pages", "ownPages"],
    "trigger.eventId": ["events", "changes"],
    "doneWhen.wroteInId": "tables",
    "doneWhen.rowMeets[].fieldId": "fields",
    "proof[].tableId": "tables",
    "proof[].runnerId": "runners",
    "proof[].askingId": "questions",
    "proof[].decided.personId": "people",
    rerunOfId: "jobs",
    "trigger.triggerId": "triggers",
    "trigger.itemId": "items",
    "trigger.toolId": "tools",
    "trigger.questionId": "questions",
    "trigger.pluginId": "plugins",
    "trigger.readingId": "releaseNotes",
    "trigger.grantId": "connections",
    rootId: "roots",
    failureSeenById: "people",
    conversationId: "jobs",
    caseId: "cases",
  },
  cases: { agentId: "agents", "input.itemId": "items", "input.eventId": ["events", "changes"], jobId: "jobs", keptById: "people" },
  steps: {
    jobId: "jobs",
    sessionId: "sessions",
    "chatSelection.harnessId": "harnesses",
    "harness.harnessId": "harnesses",
    "harness.runnerId": "runners",
    runsOn: "runners",
    "start.sessionId": "sessions",
    "start.askTargets[].agentId": "agents",
    "start.askTargets[].personId": "people",
    "start.resume.sessionId": "sessions",
    "start.files[].fileId": "files",
    "resume.sessionId": "sessions",
    "resumeAfter.sessionId": "sessions",
    harnessId: "harnesses",
    "matched.harnessId": "harnesses",
    "candidates[].harnessId": "harnesses",
    "candidates[].runnerId": "runners",
    "interruptedAfter.messageId": "messages",
    codexInputId: ["messages", "questions"],
    workerStartedForId: ["messages", "questions"],
    "pendingAction.by.agentId": "agents",
    "pendingAction.by.triggerId": "triggers",
    "pendingAction.plan.runnerId": "runners",
    "placement.enrollmentId": "enrollments",
    "placement.personId": "people",
    "nativePlugins[].pluginId": "plugins",
  },
  messages: {
    jobId: "jobs",
    stepId: "steps",
    authorId: "people",
    "files[].fileId": "files",
    "shown.tableId": "tables",
    "shown.rowId": "rows",
    "shown.fields[].fieldId": "fields",
    "shown.fields[].rowId": "rows",
    "shown.fields[].fileIds[]": "files",
    "shown.artifactId": "artifacts",
    "shown.replacesId": "artifacts",
    "shown.jobId": "jobs",
    "shown.fileId": "files",
    "shown.toolId": "tools",
    "shown.questionId": "questions",
    "shown.harnessId": "harnesses",
    "shown.agentId": "agents",
  },
  artifacts: {
    jobId: "jobs",
    stepId: "steps",
    messageId: "messages",
    replacesId: "artifacts",
    "runsForIds[]": "people",
  },
  limits: { jobId: "jobs", "item.id": ITEMS },
  reads: {
    conversationId: "jobs",
    "source.jobId": "jobs",
    "source.runnerId": "runners",
  },
  queued: {
    authorId: "people",
    jobId: "jobs",
    stepId: "steps",
    skillId: "skills",
    "files[].fileId": "files",
    messageId: "messages",
  },
  sessions: {
    stepId: "steps",
    harnessId: "harnesses",
    "start.sessionId": "sessions",
    "start.askTargets[].agentId": "agents",
    "start.askTargets[].personId": "people",
    "start.resume.sessionId": "sessions",
    "start.files[].fileId": "files",
    "queued[].files[].fileId": "files",
    "queued[].messageId": ["messages", "questions"],
    "pending.payload.agentId": "agents",
    "pending.tool.toolId": "tools",
    "approved.tool.toolId": "tools",
    "running.tool.toolId": "tools",
  },
  transcript: {
    sessionId: "sessions",
    "files[].fileId": "files",
    messageId: ["messages", "questions"],
  },
  spending: {
    agentId: "agents",
    triggerId: "triggers",
    jobId: "jobs",
    toppedUpById: "people",
  },
  calls: {
    jobId: "jobs",
    stepId: "steps",
    harnessId: "harnesses",
    agentId: "agents",
    triggerId: "triggers",
    personId: "people",
    enrollmentId: "enrollments",
  },
  toolEffects: {
    jobId: "jobs",
    toolId: "tools",
    personId: "people",
    stepId: "steps",
    questionId: "questions",
    settledById: "people",
  },
  helpers: {
    jobId: "jobs",
    stepId: "steps",
  },
  endedBudgets: {
    setById: "people",
  },
  questions: {
    ownerId: "people",
    jobId: "jobs",
    spendingId: "spending",
    pluginId: "plugins",
    stepId: "steps",
    sessionId: "sessions",
    "payload.agentId": "agents",
    "payload.triggerId": "triggers",
    "payload.personId": "people",
    "payload.reopened.personId": "people",
    "payload.reopened.jobId": "jobs",
    "payload.source.triggerId": "triggers",
    "payload.source.workflowId": ["workflows", "deletedWorkflows"],
    "payload.closed.id": ["triggers", "agents", "workflows", "deletedWorkflows", "tools"],
    "payload.askId": "people",
    "payload.byId": "people",
    "payload.source.jobId": "jobs",
    "remember.subject.agentId": "agents",
    "remember.subject.toolId": "tools",
    "answeredBy.personId": "people",
    "answeredBy.agentId": "agents",
    "answeredBy.jobId": "jobs",
    "about.toolId": "tools",
    proposalId: "proposals",
    rootId: "roots",
    consultJobId: "jobs",
    addresseeAgentId: "agents",
    addresseeId: "people",
    "route.triedIds[]": "people",
    "route.byId": "people",
    grantId: "personalGrants",
    "consent.enrollmentId": "enrollments",
    "consent.personId": "people",
  },
  proposals: {
    ownerId: "people",
    jobId: "jobs",
    agentId: "agents",
    "items[].toolPermissions[].toolId": "tools",
    "notes.readingId": "releaseNotes",
    "notes.pluginId": "plugins",
    "notes.toId": "people",
    "notes.edits[].useId": ["agents", "triggers", "workflows", "deletedWorkflows"],
    questionId: "questions",
  },
  setupSteps: {
    jobId: "jobs",
    "manager.fromId": "proposals",
    "manager.proposalId": "proposals",
    "manager.toId": "people",
  },
  conflicts: {
    ownerId: "people",
    pluginId: "plugins",
    jobId: "jobs",
    toolId: "tools",
    triggerId: "triggers",
    tableId: "tables",
    skillId: "skills",
  },
  releaseNotes: { pluginId: "plugins", jobId: "jobs", "uses[].ownerId": "people" },
  fires: {
    ownerId: "people",
    triggerId: "triggers",
    workflowId: ["workflows", "deletedWorkflows"],
    jobId: "jobs",
  },
  events: {
    ownerId: "people",
    agentId: "agents",
    "about.tableId": "tables",
    "about.rowId": "rows",
    "about.changedFieldIds[]": "fields",
    "about.before[].fieldId": "fields",
    "about.after[].fieldId": "fields",
    "about.questionId": "questions",
    "about.jobId": "jobs",
    "about.agentId": "agents",
    "about.stepId": "steps",
    "about.triggerId": "triggers",
    "actor.personId": "people",
    "actor.jobId": "jobs",
    "actor.stepId": "steps",
    rootId: "roots",
  },
  eventFires: {
    ownerId: "people",
    triggerId: "triggers",
    eventId: ["events", "changes"],
    jobId: "jobs",
    "heldBy.agentId": "agents",
    "heldBy.triggerId": "triggers",
  },
  polls: {
    ownerId: "people",
    triggerId: "triggers",
  },
  notes: { jobId: "jobs", addresseeId: "people" },
  audit: {
    ownerId: "people",
    "actor.personId": "people",
    "actor.jobId": "jobs",
    "actor.agentId": "agents",
    agentId: "agents",
    jobId: "jobs",
    resourceId: [
      "jobs",
      "roots",
      "questions",
      "tools",
      "skills",
      "triggers",
      "polls",
      "tables",
      "rows",
      "fields",
      "agents",
      "harnesses",
      "proposals",
      "plugins",
      "marketplaces",
      "memories",
      "privateMemories",
      "artifacts",
      "pages",
      "ownPages",
      "people",
      "workflows",
      "deletedWorkflows",
      "connections",
      "teams",
      "cases",
    ],
    "details.userId": "people",
    "details.agentId": "agents",
    "details.harnessId": "harnesses",
    "details.runnerId": "runners",
    "details.triggerId": "triggers",
    "details.rootId": "roots",
    "details.questionId": "questions",
    "details.consultedJobId": "jobs",
    "details.proposalId": "proposals",
    "details.helperId": "helpers",
    "details.toolId": "tools",
    "details.tableId": "tables",
    "details.rowId": "rows",
    "details.eventId": ["events", "changes"],
    "details.memoryId": ["memories", "privateMemories"],
    "details.grantId": ["connections", "personalGrants"],
    "details.enrollmentId": "enrollments",
    "details.setupStepId": "setupSteps",
    "details.rerunOfJobId": "jobs",
    "details.writerJobId": "jobs",
    "details.noteId": "notes",
    "details.messageId": "messages",
    "details.attachmentId": "files",
    "details.elementId": ["agents", "tools", "triggers", "tables", "skills"],
    "details.to": "people",
    "details.from": "people",
    "details.addedUserIds[]": "people",
    "details.removedUserIds[]": "people",
  },
  privateMemories: {
    personId: "people",
    agentId: "agents",
    ownerId: "people",
    "writtenBy.agentId": "agents",
  },
  revisions: {
    memoryId: ["memories", "privateMemories"],
    "author.agentId": "agents",
    "author.jobId": "jobs",
  },
  ownPages: {
    ownerId: "people",
  },
  widgets: {
    pageId: "ownPages",
    workflowId: ["workflows", "deletedWorkflows"],
    triggerId: "triggers",
    tableId: "tables",
    "fieldIds[]": "fields",
    coverFieldId: "fields",
    "sort.fieldId": "fields",
    "filters[].fieldId": "fields",
    "measure.fieldId": "fields",
    "groupBy.fieldId": "fields",
  },
  pins: {
    pageId: ["pages", "ownPages"],
    personId: "people",
  },
  accounts: { personId: "people" },
  organizations: {},
  enrollments: { runnerId: "runners", personId: "people" },
  personalGrants: { stepId: "steps", runnerId: "runners", enrollmentId: "enrollments", personId: "people" },
  planCaps: { personId: "people" },
  clients: { personId: "people" },
  resources: {},
  clientResources: { clientId: "clients", resourceId: "resources" },
  connections: { personId: "people", clientId: "clients" },
  refreshTokens: { personId: "people", clientId: "clients", connectionId: "connections" },
  accessTokens: { personId: "people", clientId: "clients", connectionId: "connections", refreshTokenId: "refreshTokens" },
  consents: { clientId: "clients", personId: "people", connectionId: "connections" },
  assertions: {},
  pushKeys: {},
  pushSubscriptions: { personId: "people" },
  pushDeliveries: { aboutId: ["questions", "jobs", "notes"], subscriptionId: "pushSubscriptions" },
  notificationSettings: { personId: "people" },
  summaries: { personId: "people" },
  emailSends: { personId: "people" },
  emailDeliveries: { aboutId: ["questions", "jobs"], personId: "people" },
};

/** Those, with each text that may be an entry of its own (`LONG`). */
export const IDS = Object.fromEntries(
  Object.entries(PLACES).map(([kind, places]) => {
    const apart = Object.entries(LONG[kind as Kind] ?? {}).filter(([, long]) => long.apart);
    return [kind, { ...places, ...Object.fromEntries(apart.map(([at]) => [`${at}.textId`, "texts"])) }];
  }),
) as typeof PLACES;

const PATHS = Object.fromEntries(
  Object.entries(IDS).map(([kind, places]) => [kind, Object.keys(places).map((at) => ({ at, steps: at.split(".") }))]),
) as Record<Kind, { at: string; steps: string[] }[]>;

/** What `value` holds at a place of the table: nothing where it is null, left out, or not a list (`"all"`). */
function valuesAt(value: unknown, [step, ...rest]: string[]): unknown[] {
  if (step === undefined) return value === null || value === undefined ? [] : [value];
  if (typeof value !== "object" || value === null) return [];
  const list = step.endsWith("[]");
  const next = (value as Record<string, unknown>)[list ? step.slice(0, -2) : step];
  if (!list) return valuesAt(next, rest);
  return Array.isArray(next) ? next.flatMap((item) => valuesAt(item, rest)) : [];
}

/** Whether the archive has a record of this kind and id. */
export type Has = (kind: Kind, id: string) => boolean;

/** The ids a parsed record holds, each with its place and the kind it is of: its schema took no other there. What is gone has none. */
export function* idsOf(kind: Kind, record: { id: string }): Generator<{ at: string; to: Kind; id: string }> {
  for (const { at, steps } of PATHS[kind])
    for (const id of valuesAt(record, steps)) {
      const to = kindOf(id);
      if (to) yield { at, to, id: id as string };
    }
}

/** Refuses the first id of a parsed record that names nothing. */
export function checkIds(kind: Kind, record: { id: string }, has: Has): void {
  for (const { at, to, id } of idsOf(kind, record)) {
    if (has(to, id)) continue;
    if (to === "tables") refuse("archive.noTable", { record: record.id, id });
    refuse("archive.noRecord", { record: record.id, at, id });
  }
}

/** Of a list of objects, the key that tells its items apart: an id, or a file's path. */
const KEYED: Partial<Record<Kind, string[]>> = {
  plugins: [
    "created.tables[].tableId",
    "created.fields[].fieldId",
    "created.agents[].agentId",
    "created.triggers[].triggerId",
    "created.tools[].toolId",
    "files[].path",
    "native.files[].path",
  ],
  agents: ["plugin.tables[].tableId"],
  pluginTables: ["fields[].fieldId"],
  skills: ["files[].path", "upstream[].path"],
};
/** Every list that holds an id, or a file's path, once: the lists of ids of `IDS`, and those of `KEYED`. Not a cell's files, which the product keeps as given. */
export const DISTINCT = Object.fromEntries(
  Object.entries(IDS).map(([kind, places]) => [kind, [...Object.keys(places).filter((at) => at.endsWith("[]")), ...(KEYED[kind as Kind] ?? [])]]),
) as Record<Kind, string[]>;

/** Each list of a record that holds an id or a path once, with its place and what tells its items apart: null for what is gone. */
function* distinctOf(kind: Kind, record: unknown): Generator<{ at: string; list: unknown[]; keyOf: (item: unknown) => string | null }> {
  for (const at of DISTINCT[kind]) {
    const end = at.lastIndexOf("[]");
    const key = at.slice(end + 3);
    const keyOf = (item: unknown) => (key === "" ? item : (item as Record<string, unknown>)[key]) as string | null;
    for (const list of valuesAt(record, at.slice(0, end).split("."))) if (Array.isArray(list)) yield { at, list, keyOf };
  }
}

/** Refuses the first id, or file's path, that a list of a parsed record holds twice. */
export function checkRepeats(kind: Kind, record: { id: string }): void {
  for (const { at, list, keyOf } of distinctOf(kind, record)) {
    const seen = new Set<string>();
    for (const item of list) {
      const id = keyOf(item);
      if (id !== null && seen.has(id)) refuse("archive.repeated", { record: record.id, at, id: oneLine(id) });
      if (id !== null) seen.add(id);
    }
  }
}

/** Drops each repeat of an id from the lists of a record, which it changes: the product's own lists may hold one twice. Two files at one path stay, to be refused. */
export function dropRepeats(kind: Kind, record: unknown): void {
  for (const { at, list, keyOf } of distinctOf(kind, record)) {
    if (at.endsWith(".path")) continue;
    const seen = new Set<string | null>();
    const kept = list.filter((item) => keyOf(item) === null || (!seen.has(keyOf(item)) && seen.add(keyOf(item))));
    for (const [i, item] of kept.entries()) list[i] = item;
    list.length = kept.length;
  }
}

/** A mark, as `inCode` writes one. */
export const IN_CODE = /\{\{dispand:([a-z]{1,2}[1-9]\d{0,11})\}\}/g;
/** How a page's code names a thing of the workspace, in place of its database id: the code calls tables and fields by their ids. */
export const inCode = (id: string) => `{{dispand:${id}}}`;
/** The kind a mark names. A long text is its record's alone: no mark names one, whatever ids an archive gives them. */
const markedKind = (id: string) => (kindOf(id) === "texts" ? undefined : kindOf(id));
/** A mark, with every brace around it. */
const BRACED = /(?<!\{)(\{{2,})dispand:([a-z]{1,2}[1-9]\d{0,11})(\}{2,})/g;
/**
 * `code`, its marks that name nothing left as text: any page may hold what looks like one. One may stand within another, which
 * would be a mark once it is gone: the braces around it go with it, and what is left is read again until nothing changes. An
 * id has twelve digits at most, so that is a few times, however many braces there are.
 */
export function withoutMarks(code: string, has: Has): string {
  const left = code.replaceAll(BRACED, (mark, open: string, id: string, close: string) => {
    const kind = markedKind(id);
    if (kind && has(kind, id)) return mark;
    const pairs = 2 * Math.min(open.length >> 1, close.length >> 1);
    return `${open.slice(pairs)}dispand:${id}${close.slice(pairs)}`;
  });
  return left === code ? code : withoutMarks(left, has);
}
/** The longest mark there is, with room to spare: what is kept of a piece of a text, so that one cut in two is seen. */
export const MAX_MARK = 32;
/** The ids a page's code names, with the kind each is of. */
export const idsInCode = (code: string) => [...code.matchAll(IN_CODE)].map(([, id]) => ({ id: id!, kind: markedKind(id!) }));

/** Where a turn is as its provider signed it, which takes no other: nothing in it is a mark. */
export const SIGNED = "raw";
/** The ids the texts of a record of the history name, as a page's code does, whatever their depth in it. */
export function idsInTexts(value: unknown): ReturnType<typeof idsInCode> {
  if (typeof value === "string") return value.includes("{{dispand:") ? idsInCode(value) : [];
  if (Array.isArray(value)) return value.flatMap(idsInTexts);
  return typeof value === "object" && value !== null ? Object.entries(value).flatMap(([key, item]) => (key === SIGNED ? [] : idsInTexts(item))) : [];
}
/** A record of the history, the marks of its texts that name nothing left as text (`withoutMarks`). */
export function unmarked<T>(value: T, has: Has): T {
  if (idsInTexts(value).every(({ id, kind }) => kind && has(kind, id))) return value;
  if (typeof value === "string") return withoutMarks(value, has) as T;
  if (Array.isArray(value)) return (value as unknown[]).map((item) => unmarked(item, has)) as T;
  return Object.fromEntries(Object.entries(value as object).map(([key, item]) => [key, key === SIGNED ? item : unmarked(item, has)])) as T;
}
