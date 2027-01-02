import { notThereFor } from "../access/cant-open.ts";
import { accessible } from "../access/check.ts";
import { everyone, isRestricted, openToAll } from "../access/kinds.ts";
import { isProcedure, ORPCError } from "@orpc/server";
import { LEAVE_NOTE_DESCRIPTION, LeaveNoteInput, leaveNote, leaveNoteDetails } from "../notes/notes.ts";
import { settleCall } from "../tools/effect-settling.ts";
import { REPORT_PROOF_DESCRIPTION, ReportProofInput, reportProof, reportProofDetails } from "../jobs/proof.ts";
import { MAX_CHECK_RUNS, MORE_TRIES } from "../jobs/check-proof.ts";
import { type DecideCheck, DecideCheckInput, GUIDANCE_MAX, REASON_MAX } from "../engine/check-decider.ts";
import { definedConsultMode } from "../agents/consults.ts";
import { MadeAgent } from "../agents/procedures.ts";
import { definedEscalateMode } from "../agents/escalations.ts";
import { copyPrint, requiredBy } from "../agents/copy.ts";
import { toolsNow, toolTargets } from "../agents/tool-ask.ts";
import { unlinkPrint } from "../agents/template.ts";
import { templateGrants } from "../plugins/from-template.ts";
import { and, countDistinct, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import {
  agentConsults,
  agentEscalations,
  agents,
  agentSkills,
  agentTables,
  fields,
  pluginConflicts,
  plugins as pluginsTable,
  rows,
  runs,
  schedules,
  stepRuns,
  tables,
  tools as toolsTable,
  triggers,
  user,
  workflows as workflowsTable,
  workflowVersions,
  workspaces,
  type Permission,
} from "../db/schema.ts";
import { addresseeOf } from "../engine/addressee.ts";
import { authorize } from "../workspace/authorize.ts";
import type { FieldType } from "../data/fields.ts";
import { inScope, type TableMark, tableMark } from "../data/table-access.ts";
import { filesLostBy, loadTableSchemas } from "../data/tables.ts";
import { tableIdsOf } from "../workflows/data-steps.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { definitionProblem } from "../workflows/procedures.ts";
import { router } from "../rpc/router.ts";
import { ownerAlone } from "../runners/grants.ts";
import type { ReferenceLabel } from "../data/rows.ts";
import type { Bundle, TableScope } from "./bundles.ts";
import { closedTriggers, jobReader, openAgent, openTrigger, type TriggerReader } from "../triggers/access.ts";
import { JOB } from "../triggers/model.ts";
import { triggerForms } from "../triggers/procedures.ts";
import { checkpointOf } from "../engine/roots.ts";
import { ApplyInput, CREATES, MAX_BYTES as MAX_PROPOSAL_BYTES, ProposeInput, type ProposalName } from "./proposals.ts";
import { SetupProposeInput } from "./setup-propose.ts";
import { strictInput } from "./strict-input.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "./call.ts";
import { signalsWithin } from "../assistant/review.ts";
import { AnswerInput, answerQuestion, getQuestion, GetInput, listQuestions, ListInput } from "../questions/inbox.ts";
import { SHOW_DESCRIPTION, showArtifact, showDetails, ShowInput } from "../artifacts/show.ts";
import { READ_FILE_DESCRIPTION, readFileDetails, readFileTool, ReadFileInput } from "./files-read.ts";
import { SEARCH_FILES_DESCRIPTION, searchedTable, searchFilesDetails, SearchFilesInput, searchFilesTool } from "./files-search.ts";
import { SAVE_FILE_DESCRIPTION, saveFile, saveFileDetails, SaveFileInput } from "./files-save.ts";
import {
  READ_DESCRIPTION as READ_SKILL_DESCRIPTION,
  ReadInput as ReadSkillInput,
  readSkillTool,
  WRITE_DESCRIPTION,
  WriteInput as WriteSkillInput,
  writeShown,
  writeSkill,
} from "../skills/proposed.ts";
import { BUILD_DESCRIPTION, BuildInput, buildPageTool, listPagesTool, pageShown, ReadPageInput, readPageTool } from "../pages/build.ts";
import { SHOW_DESCRIPTION as SHOW_JOB_DESCRIPTION, showJob, ShowInput as ShowJobInput } from "../jobs/show.ts";
import { readMemory, ReadInput, refuseProposedWrite, RemoveInput, removeMemoryTool, tablesOf, WriteInput, writeMemoryTool } from "../memory/tools.ts";
import { rightsOf, type Rights } from "./rights.ts";
import { isMessageKey, type Message, sentence, storedSentence, type Text } from "../messages/index.ts";
import { opensWorkflow } from "../workflows/names.ts";
import { decide, type Refused } from "../plugins/resolve.ts";
import { marketplaceUrl } from "../plugins/marketplace-procedures.ts";
import { cardTooLarge, communityCard, directorySkillsAt, recordDirectorySkills } from "../plugins/community.ts";
import { readForReview } from "../plugins/procedures.ts";
import { type EntryRead, forJob, readDigest } from "../plugins/scans.ts";
import { wellKnownIndexUrl, WellKnownError } from "../plugins/well-known.ts";
import { checkGitUrl, GitError } from "../plugins/git.ts";
import { AuditListInput } from "../audit/list.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { byOf } from "../spending/audit.ts";
import { limitsOf, triggerLimitsOf } from "../spending/limits.ts";
import { budgetRow } from "../spending/rows.ts";
import { waitingCounts } from "../spending/waits.ts";
import { readableRun } from "../workspace/access.ts";
import { askSteps, askStepsDetails, AskStepsInput, readSetup, SETUP_STEPS_DESCRIPTION } from "./setup-steps.ts";
import type { SteerKind } from "../engine/steering.ts";
import { DirectoryError, MAX_QUERIES, searchDirectory, type SearchResult } from "../plugins/skills-directory.ts";
import { ID } from "@dispand/runner-protocol";
import { FIX_TOOLS, NotesProposeInput } from "../plugins/notes-input.ts";
import { NOTES_PROPOSE_NAME } from "../engine/job-def.ts";
import { WAIT_DESCRIPTION, WaitInput, waitTool } from "./jobs-wait.ts";

// Which of Dispand's procedures a Job's session gets as tools. By declaration, never by
// omission: a procedure is a tool only when it is listed here under a bundle, every other one is
// listed in NOT_TOOLS, and a test walks the router and fails on one that is in neither list. The
// Job's own tools that are no procedure (proposals, the Inbox's, memory) are declared here too.

export type PlatformTool = {
  /** The procedure's path in the router: `rows.create`. */
  path: string;
  /** The tool's name: the path with `_`. */
  name: string;
  /** The bundle that gives the tool; `null` for one that `available` gives instead. */
  bundle: Bundle | null;
  /** Whether the Job's rights give the tool, in place of its bundle (memory: the self-learning targets). */
  available?(rights: Rights): boolean;
  /** What the agent reads about the tool. */
  description: string;
  /** A tool that changes something takes it through `strictInput`: a field it doesn't have is refused. A read ignores one. */
  input: z.ZodType;
  /**
   * The tables the call reads or writes, from its input: a row or a field gives its table, a trigger `reader` may open what it watches.
   * `null` stands for an id that names nothing of the Job's workspace, so such a call is refused like
   * one outside the Job's tables.
   */
  tables(db: Db, workspaceId: string, input: unknown, reader?: TriggerReader): Promise<(string | null)[]>;
  /** Trims an output to the Job's tables. */
  filter?(output: unknown, scope: TableScope): unknown;
  /**
   * A write that changes what agents may do: it runs only on an item of a proposal a person
   * approved for that Job (`platform/proposals.ts`), checked in `callPlatformTool`.
   */
  grant?: true;
  /**
   * Only a person who holds this permission may make it: its procedure's gate (`permittedTo`), or (a spending change) what it
   * checks of its approver itself. An Approval of a proposal holding one takes only an answerer who holds every such permission
   * (`questions/answer.ts`); a test enumerates them against the procedures' middleware.
   */
  permission?: Permission;
  /** A grant call that needs no proposal all the same: checked on its parsed input, before it runs. */
  direct?(db: Db, job: JobIdentity, input: unknown): Promise<boolean>;
  /**
   * A configuration write, or a memory write within the Job's targets, that needs no proposal but
   * may be listed in one, so a whole setup is approved at once. A grant is a write too. Reads are
   * neither, and are never proposal items.
   */
  write?: true;
  /** What the call creates: its kind, and its id read from the output. An item may name it with `{ "$item": n }`. */
  creates?: { kind: ProposalName["kind"]; id(output: unknown): string | null };
  /**
   * What the owner must read of an item of this tool that its input doesn't hold, read by the
   * server when it is proposed and kept with it (`shown`); a string refuses the proposal.
   */
  shown?(app: PlatformApp, job: JobIdentity, input: unknown): Promise<unknown>;
  /**
   * A tool that works for the Job itself, not as its owner: no procedure of the router, run here
   * instead. `approved`: the proposal item it makes, if any: who approved it, and what they read of it.
   */
  run?(app: PlatformApp, job: JobIdentity, input: unknown, rights: Rights, approved?: { by: string | undefined; shown: unknown }): Promise<ToolResult>;
  /**
   * A change of what the workspace may spend (a budget, a limit per Job, a price, the time zone, the
   * checkpoint): a proposal lists these first, so none is lost among the rest, and is refused when
   * whoever its Approval would go to doesn't manage the workspace (`createProposal`).
   */
  spending?: true;
  /** What its Audit row tells of a call that went through, beyond the tool's name: kinds and counts read from the parsed input and its output. */
  details?(
    input: unknown,
    output: unknown,
  ): { format?: string; bytes?: number; queries?: number; found?: number; items?: number; attachmentId?: string; tableId?: string; noteId?: string };
  /**
   * Its result is text from outside the workspace (a directory's, a marketplace's): reading it
   * steers the Job (`engine/steering.ts`), and a Job whose session can't run steered is refused it.
   */
  steers?: SteerKind;
  /** The call's row in the conversation, from its parsed input, when the person must read more of it than the tool's name. */
  trace?(input: unknown): string;
  /**
   * A grant that a Job which can't propose still asks for: its call is stored as one item for its person to approve
   * (`proposeCall`), as a steered Job's write is, rather than refused.
   */
  asksItself?: true;
};

/** Whether the Job's rights give the tool: its bundle, or its own rule when it has one. */
export function allowed(tool: PlatformTool, rights: Rights): boolean {
  // A Job limited to some tools (a Stem Job) has those and no other, whatever its bundles.
  if (rights.only) return rights.only.includes(tool.name);
  return tool.available ? tool.available(rights) : tool.bundle !== null && rights.bundles.includes(tool.bundle);
}

type Leaf = { "~orpc": { inputSchema?: z.ZodType } };

/** Every procedure of a router, as `a.b` paths. */
export function procedurePaths(tree: object, prefix = ""): string[] {
  return Object.entries(tree).flatMap(([key, value]) =>
    isProcedure(value) ? [`${prefix}${key}`] : value && typeof value === "object" ? procedurePaths(value as object, `${prefix}${key}.`) : [],
  );
}

/** The procedure at `path`. */
export function procedureOf(tree: object, path: string): Leaf {
  const found = path.split(".").reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], tree);
  if (!isProcedure(found)) throw new Error(`no procedure at ${path}`);
  return found;
}

const str = (input: unknown, key: string): string | null => {
  const value = (input as Record<string, unknown> | null)?.[key];
  return typeof value === "string" ? value : null;
};
const none = async () => [];
/** The table a primitive trigger's config watches, if it is one. */
const watchedBy = (config: unknown): (string | null)[] => {
  const c = config as { kind?: unknown; tableId?: unknown } | undefined;
  // Jobs (the built-in `job`) are no table.
  if (c?.kind !== "primitive" || c.tableId === JOB) return [];
  return [typeof c.tableId === "string" ? c.tableId : null];
};
/** The table a trigger's check (`doneWhen`) names, if it names one. */
const checkedIn = (check: unknown): (string | null)[] => {
  const wroteIn = (check as { wroteIn?: unknown } | null | undefined)?.wroteIn;
  return wroteIn === undefined ? [] : [typeof wroteIn === "string" ? wroteIn : null];
};
/** A trigger change's tables: what its new config watches and its check names, and what the trigger had before. */
async function triggerTables(db: Db, workspaceId: string, input: unknown, reader?: TriggerReader): Promise<(string | null)[]> {
  const id = str(input, "id");
  const [current] = id
    ? await db
        .select({ config: triggers.config, doneWhen: triggers.doneWhen })
        .from(triggers)
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(and(eq(triggers.id, id), eq(agents.workspaceId, workspaceId), reader ? openTrigger(reader) : everyone("trigger")))
    : [];
  const given = input as { config?: unknown; doneWhen?: unknown } | null;
  // The check's table once deleted is no one's: it doesn't keep an agent from its own trigger.
  const was = checkedIn(current?.doneWhen);
  const ids = was.filter((t): t is string => t !== null);
  const still = new Set(ids.length ? (await db.select({ id: tables.id }).from(tables).where(inArray(tables.id, ids))).map((t) => t.id) : []);
  return [...watchedBy(given?.config), ...checkedIn(given?.doneWhen), ...watchedBy(current?.config), ...was.filter((t) => t === null || still.has(t))];
}
/**
 * Turning off a trigger of the Job's own agent, and nothing else, needs no proposal: it only
 * takes away what that agent does. Turning one on, any other field, another agent's: a grant. So is
 * turning off one a person holds, which would lose what their hold keeps (`ownHold`).
 */
async function ownTriggerOff(db: Db, job: JobIdentity, input: unknown): Promise<boolean> {
  const { enabled, ...rest } = input as { id: string; enabled?: boolean };
  if (enabled !== false || Object.entries(rest).some(([key, v]) => key !== "id" && v !== undefined)) return false;
  return ownHold(db, job, input);
}
/** A trigger of the Job's own agent: holding it needs no proposal. */
async function ownTrigger(db: Db, job: JobIdentity, input: unknown): Promise<boolean> {
  const { id } = input as { id: string };
  const [row] = await db.select({ agentId: triggers.agentId }).from(triggers).where(eq(triggers.id, id));
  return row?.agentId === job.agentId;
}
/** One it put on hold itself, or that isn't on hold: releasing it or turning it off needs no proposal. On a hold a person set or approved, either does (checked again under its lock, `refuseOnPersonsHold`). */
async function ownHold(db: Db, job: JobIdentity, input: unknown): Promise<boolean> {
  const { id } = input as { id: string };
  const [row] = await db
    .select({ agentId: triggers.agentId, heldAt: triggers.heldAt, heldByAgent: triggers.heldByAgent })
    .from(triggers)
    .where(eq(triggers.id, id));
  return row?.agentId === job.agentId && (!row.heldAt || row.heldByAgent);
}
const named = (key: string) => async (_db: Db, _workspaceId: string, input: unknown) => [str(input, key)];
/** A checkpoint change is proposed from the checkpoint as it is: the person approves the before they read. */
async function checkpointBefore(app: PlatformApp, job: JobIdentity, input: unknown): Promise<string | undefined> {
  const now = await checkpointOf(app.db, job.workspaceId);
  return (input as { before?: unknown }).before === now ? undefined : `The checkpoint is ${now} now: give before: ${now}`;
}

/**
 * What deleting a trigger leaves of its own budget, for the person reading the proposal: its Jobs
 * keep it until it would reset; once reached, they stay paused and the items waiting for it go with
 * the trigger. Counted among the runs that person may read. None without a budget of its own.
 */
async function deletedTriggerBudget(app: PlatformApp, job: JobIdentity, input: unknown): Promise<unknown> {
  const triggerId = (input as { id: string }).id;
  const now = new Date();
  // Of someone's private trigger, as of one that isn't there: nothing.
  if ((await closedTriggers(jobReader(app.db, job), job.workspaceId)).has(triggerId)) return undefined;
  // The forms on pages that go with it, everyone's, and the built pages that start it: how many, never whose.
  const { forms: count, built } = await triggerForms(app.db, job.workspaceId, triggerId, null);
  const forms = { ...(count ? { forms: count } : {}), ...(built ? { built } : {}) };
  const { budget } = await triggerLimitsOf(app.db, job.workspaceId, triggerId, now);
  if (!budget) return count || built ? forms : undefined;
  const applying = { scope: "trigger" as const, triggerId, name: null, budget };
  const row = await budgetRow(app.db, job.workspaceId, applying, (await limitsOf(app.db, job.workspaceId)).timeZone, now);
  if (!row.reached) return { ...forms, budget: { ...budget, reached: false, resetsAt: row.resetsAt } };
  // The person the proposal goes to: only what they may read is counted.
  const person = job.ownerId;
  const held = await waitingCounts(app.db, job.workspaceId, byOf(applying), {
    readable: readableRun({ db: app.db, ownerId: person }),
    open: openTrigger({ db: app.db, ownerId: person }),
  });
  return {
    ...forms,
    budget: { ...budget, reached: true, resetsAt: row.resetsAt, jobs: held.jobs + held.chats + held.consults, items: held.pollItems + held.tableChanges },
  };
}

/** How many of an agent's Jobs a budget, their limit per Job or their person's plan limit pauses now, among the runs `readable` names: deleting the agent stops them. */
async function pausedJobsOf(db: Db, workspaceId: string, agentId: string, readable: SQL | undefined): Promise<number> {
  const [row] = await db
    .select({ n: countDistinct(runs.id) })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(
      and(
        eq(runs.workspaceId, workspaceId),
        eq(runs.agentId, agentId),
        inArray(runs.status, ACTIVE_RUN),
        sql`${stepRuns.pendingAction}->>'paused' in ('budget', 'jobLimit', 'planLimit')`,
        readable,
      ),
    );
  return row?.n ?? 0;
}

/**
 * An agent's deletion: refused for the Job's own agent, whose deletion would stop the Job in the
 * middle of its call. Its paused Jobs stop with it: the person reads how many, among the runs they may read.
 */
async function deletedAgentHolds(app: PlatformApp, job: JobIdentity, input: unknown): Promise<unknown> {
  const agentId = (input as { id: string }).id;
  if (agentId === job.agentId) return "An agent can't delete itself: the owner deletes it on its page";
  // Counted only of one the Job reaches: its card, which the Job reads too, says nothing of another.
  const [reached] = await app.db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, job.workspaceId), openAgent(jobReader(app.db, job))));
  if (!reached) return undefined;
  // The person the proposal goes to.
  const person = job.ownerId;
  const paused = await pausedJobsOf(app.db, job.workspaceId, agentId, readableRun({ db: app.db, ownerId: person }));
  return paused > 0 ? { pausedJobs: paused } : undefined;
}

/** The workspace agent a copy is proposed of, as it is now: its revision and what its tools may do, which the copy compares (`approvedOver`), so a change made while the Approval waits isn't copied unseen. */
async function copiedAgentNow(app: PlatformApp, job: JobIdentity, input: unknown): Promise<unknown> {
  const { id } = input as { id: unknown };
  if (typeof id !== "string") return undefined;
  const [found] = await app.db
    .select({
      version: agents.revision,
      name: agents.name,
      bundles: agents.bundles,
      allTables: agents.allTables,
      consultMode: agents.consultMode,
      escalateMode: agents.escalateMode,
      preferAgents: agents.preferAgents,
      selfLearning: agents.selfLearning,
      systemPrompt: agents.systemPrompt,
      extraInstructions: agents.extraInstructions,
    })
    .from(agents)
    // A Job copies a workspace agent alone: a private one's name never goes in a proposal.
    .where(and(eq(agents.id, id), eq(agents.workspaceId, job.workspaceId), everyone("agent")));
  if (!found) return undefined;
  const { version, name, allTables, systemPrompt, extraInstructions, ...access } = found;
  // What the copy is told, as the original is now: its revision binds it.
  const instructions = extraInstructions ? `${systemPrompt}\n\n${extraInstructions}` : systemPrompt;
  // What else it has comes along, each by name: the tables it names, which the copy compares too, since a table joins it without a new
  // revision (one only managers open counted, never named: the approver may not open it); the agents it may consult (a private one counted,
  // its name its owner's); its skills, a community one flagged.
  const [named, consulted, skills] = await Promise.all([
    app.db
      .select({ id: agentTables.tableId, name: tables.name })
      .from(agentTables)
      .innerJoin(tables, eq(tables.id, agentTables.tableId))
      .where(eq(agentTables.agentId, id)),
    app.db
      .select({ name: agents.name, access: agents.access })
      .from(agentConsults)
      .innerJoin(agents, eq(agents.id, agentConsults.consultedId))
      .where(eq(agentConsults.agentId, id)),
    app.db.select({ id: agentSkills.packageId }).from(agentSkills).where(eq(agentSkills.agentId, id)),
  ]);
  const byName = (list: string[]) => list.sort((a, b) => a.localeCompare(b));
  // Its tools, every one, those whose every action asks included; and what runs on it unasked, always or when its arguments match: the
  // approver reads which, as the approval binds it.
  const tools = await toolsNow(app.db, id);
  // With those its skills require, which the copy gets as their packages are copied.
  const required = await requiredBy(
    app.db,
    skills.map((s) => s.id),
  );
  const ids = [...new Set([...tools.toolIds, ...required, ...tools.unasked.map((u) => u.toolId)])];
  const rows = ids.length ? await app.db.select({ id: toolsTable.id, name: toolsTable.name }).from(toolsTable).where(inArray(toolsTable.id, ids)) : [];
  const names = new Map(rows.map((t) => [t.id, t.name]));
  const actionName = (u: (typeof tools.unasked)[number]) => `${names.get(u.toolId) ?? u.toolId} › ${u.action}`;
  const unasked = tools.unasked
    .filter((u) => !u.conditional)
    .map(actionName)
    .sort((a, b) => a.localeCompare(b));
  // One that runs unasked when its arguments match, with the rules that say when: the approver reads what the copy inherits.
  const unaskedWhen = tools.unasked
    .filter((u) => u.conditional)
    .map((u) => ({ name: actionName(u), runWhen: u.runWhen, neverWhen: u.neverWhen }))
    .sort((a, b) => a.name.localeCompare(b.name));
  // Whom its Jobs may ask, which the copy inherits as they are now: by id, named for each reader of the card (`itemsView`).
  const escalations = (await app.db.select({ id: agentEscalations.userId }).from(agentEscalations).where(eq(agentEscalations.agentId, id)))
    .map((p) => p.id)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const scope = allTables
    ? { tables: "all" as const }
    : // By id: each reader of the card is told the names of those they may open, and how many others (`itemsView`).
      { tableIds: named.map((t) => t.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) };
  const consults = {
    consults: byName(consulted.filter(openToAll).map((a) => a.name)),
    privateConsults: consulted.filter(isRestricted).length,
  };
  const skillPackageIds = skills.map((s) => s.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const toolNames = byName([...new Set([...tools.toolIds, ...required])].map((toolId) => names.get(toolId) ?? toolId));
  const grants = { ...access, ...scope, ...consults, escalations, tools: toolNames, skillPackageIds, instructions, unasked, unaskedWhen };
  const digest = copyPrint(
    tools.digest,
    allTables,
    named.map((t) => t.id),
    required,
    await toolTargets(app.db, [...new Set([...tools.toolIds, ...required])]),
  );
  return { current: { version, name, digest }, grants };
}

/**
 * What unlinking an agent detaches, as it is now: its plugin's triggers the Job opens, by id, and how many decisions wait on them, which
 * go. The unlink compares them (`approvedOver`): another trigger, or another decision, is another proposal.
 */
async function unlinkedNow(app: PlatformApp, job: JobIdentity, input: unknown): Promise<unknown> {
  const { id } = input as { id: unknown };
  if (typeof id !== "string") return undefined;
  const reader = jobReader(app.db, job);
  const [found] = await app.db
    .select({ version: agents.revision, name: agents.name })
    .from(agents)
    .where(and(eq(agents.id, id), eq(agents.workspaceId, job.workspaceId), isNotNull(agents.pluginId), openAgent(reader)));
  if (!found) return undefined;
  const linked = await app.db
    .select({ id: triggers.id, name: triggers.name })
    .from(triggers)
    .where(and(eq(triggers.agentId, id), isNotNull(triggers.pluginId), openTrigger(reader)));
  const waiting = linked.length
    ? await app.db
        .select({ id: pluginConflicts.id })
        .from(pluginConflicts)
        .where(
          inArray(
            pluginConflicts.elementId,
            linked.map((t) => t.id),
          ),
        )
    : [];
  const digest = unlinkPrint(
    linked.map((t) => t.id),
    waiting.map((c) => c.id),
  );
  // By id: each reader of the card is told their names as they may read them (`itemsView`).
  const triggerIds = linked.map((t) => t.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { current: { version: found.version, name: found.name, digest }, detaches: { triggerIds, decisions: waiting.length } };
}

/** The plugin an agent is proposed from, at the commit it is now, and what the agent would be given, which the create compares (`approvedOver`): another version, or more given, is another proposal. */
async function templateNow(app: PlatformApp, job: JobIdentity, input: unknown): Promise<unknown> {
  const { pluginId } = input as { pluginId: string };
  const [plugin] = await app.db
    .select({ name: pluginsTable.sha })
    .from(pluginsTable)
    .where(and(eq(pluginsTable.id, pluginId), eq(pluginsTable.workspaceId, job.workspaceId)));
  if (!plugin) return undefined;
  const given = await templateGrants(app.db, job, input);
  return { current: { version: 0, name: plugin.name, digest: given?.digest }, ...(given ? { grants: given.grants } : {}) };
}

/** The tables of these rows; `null` for each id that isn't a row of the workspace's. */
async function tablesOfRows(db: Db, workspaceId: string, ids: string[]): Promise<(string | null)[]> {
  if (ids.length === 0) return [null];
  const found = await db
    .select({ id: rows.id, tableId: rows.tableId })
    .from(rows)
    .innerJoin(tables, eq(tables.id, rows.tableId))
    .where(and(inArray(rows.id, ids), eq(tables.workspaceId, workspaceId)));
  return ids.map((id) => found.find((r) => r.id === id)?.tableId ?? null);
}

/**
 * Deleting rows clears the reference cells that name them, in other tables: those tables are
 * written too, so each must be within the Job's tables (any table whose reference field names
 * one of these, whether or not a cell names a deleted row). Not one that only managers open: the delete itself is
 * refused when a cell of it names a deleted row (`clearReferences`).
 */
async function withReferring(db: Db, workspaceId: string, touched: Promise<(string | null)[]>): Promise<(string | null)[]> {
  const own = await touched;
  const ids = own.filter((id): id is string => id !== null);
  if (ids.length === 0) return own;
  const referring = await db
    .select(tableMark)
    .from(fields)
    .innerJoin(tables, eq(tables.id, fields.tableId))
    .where(and(inArray(fields.referencesTableId, ids), eq(tables.workspaceId, workspaceId)));
  return [...own, ...referring.filter((t) => inScope("all", t)).map((t) => t.id)];
}

/** A row's references, labels of rows of other tables: only those of tables within the Job's. */
function referencesWithin(output: unknown, scope: TableScope): unknown {
  const out = output as { references?: Record<string, ReferenceLabel> };
  if (!out.references) return output;
  const within = (r: ReferenceLabel) => !r.hidden && inScope(scope, { id: r.tableId, managersOnly: !!r.managersOnly });
  return { ...out, references: Object.fromEntries(Object.entries(out.references).filter(([, r]) => within(r))) };
}

async function tableOfField(db: Db, workspaceId: string, input: unknown): Promise<(string | null)[]> {
  const id = str(input, "id");
  const [field] = id
    ? await db
        .select({ tableId: fields.tableId })
        .from(fields)
        .innerJoin(tables, eq(tables.id, fields.tableId))
        .where(and(eq(fields.id, id), eq(tables.workspaceId, workspaceId)))
    : [];
  return [field?.tableId ?? null];
}

/**
 * What a call naming a Job touches: the whole workspace. A transcript holds whatever its Job
 * read, through any tool (rows, other transcripts, Questions it answered, a consult's answer),
 * and from tables deleted since, so only a Job on every table reads it; a list of tables never
 * includes this. `null` for an id that is no Job of the owner's.
 */
export const WHOLE_WORKSPACE = "*";
/** A call that may reach any table: only a Job on every table makes it. */
const everyTable = async () => [WHOLE_WORKSPACE];
async function wholeWorkspace(db: Db, workspaceId: string, input: unknown): Promise<(string | null)[]> {
  const id = str(input, "id") ?? str(input, "runId");
  const [job] = id
    ? await db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.id, id), eq(runs.workspaceId, workspaceId), eq(runs.source, "agent")))
    : [];
  return [job ? WHOLE_WORKSPACE : null];
}

/** A workflow's save touches the tables its data steps name, and those its current version names, of one the Job may open. */
async function workflowTables(db: Db, workspaceId: string, input: unknown, reader?: TriggerReader): Promise<(string | null)[]> {
  const { id, def } = input as { id?: string; def: WorkflowDef };
  const [current] = id
    ? await db
        .select({ def: workflowVersions.def })
        .from(workflowsTable)
        .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflowsTable.id), eq(workflowVersions.version, workflowsTable.currentVersion)))
        .where(
          and(eq(workflowsTable.id, id), eq(workflowsTable.workspaceId, workspaceId), reader ? accessible("workflow", reader, "view") : everyone("workflow")),
        )
    : [];
  return [...tableIdsOf(def), ...(current ? tableIdsOf(current.def) : [])];
}

/**
 * A definition the editor would refuse is refused as it is proposed, not once a person approved it. `current`: the workflow's
 * version and name now, which its save compares (`approvedOver`): a change made while the Approval waits is never undone.
 */
async function definitionChecked(app: PlatformApp, job: JobIdentity, input: unknown): Promise<unknown> {
  const { id, def } = input as { id?: string; def: WorkflowDef };
  const problem = definitionProblem(def, await loadTableSchemas(app.db, job.workspaceId, tableIdsOf(def)));
  if (problem) return sentence(problem);
  if (!id) return runsOnShown(app, job, input, "workflow");
  const [current] = await app.db
    .select({ version: workflowsTable.currentVersion, name: workflowsTable.name })
    .from(workflowsTable)
    .where(and(eq(workflowsTable.id, id), eq(workflowsTable.workspaceId, job.workspaceId), opensWorkflow(jobReader(app.db, job))));
  // One the Job may not open is none, its name, version and schedule told to nobody: its save would refuse it the same (`workflows.find`).
  if (!current) return notThereFor(app.db, job, sentence({ key: "workflows.notFound" }));
  const runsOn = await runsOnShown(app, job, input, "workflow");
  if (typeof runsOn === "string") return runsOn;
  return { ...(runsOn as object | undefined), current };
}

/**
 * What a proposed change of whose a trigger that starts by itself (or a workflow's schedule) is, or what it runs on, changes, read now for its card: its owner (null once they left)
 * and whether it is on the workspace's model key. Refused when only its owner may approve it: taking it off the key for their
 * subscription. Applying it checks again, with the person who approved it (`runners/grants.ts`).
 */
async function runsOnShown(app: PlatformApp, job: JobIdentity, input: unknown, of: "trigger" | "workflow"): Promise<unknown> {
  const { id, takeOver, workspaceKey, def } = input as { id?: string; takeOver?: true; workspaceKey?: boolean; def?: WorkflowDef };
  // A workflow's schedule made by this save is its approver's: said on the card, whatever the item asks.
  const scheduled = of === "workflow" && def?.trigger.type === "schedule";
  if (!id) return scheduled ? { newSchedule: true } : undefined;
  if (takeOver === undefined && workspaceKey === undefined && !scheduled) return undefined;
  const [row] =
    of === "trigger"
      ? await app.db
          .select({
            ownerId: triggers.ownerId,
            workspaceKey: triggers.workspaceKey,
            name: user.name,
            organizationId: workspaces.organizationId,
            // One that starts by itself: its Jobs may use its owner's subscription (`ownActor`).
            selfStarting: sql<boolean>`${triggers.kind} <> 'manual'`,
          })
          .from(triggers)
          .innerJoin(agents, eq(agents.id, triggers.agentId))
          .innerJoin(workspaces, eq(workspaces.id, agents.workspaceId))
          .leftJoin(user, eq(user.id, triggers.ownerId))
          .where(and(eq(triggers.id, id), eq(agents.workspaceId, job.workspaceId), openTrigger(jobReader(app.db, job))))
      : await app.db
          .select({
            ownerId: schedules.ownerId,
            workspaceKey: schedules.workspaceKey,
            name: user.name,
            organizationId: workspaces.organizationId,
            selfStarting: sql<boolean>`true`,
          })
          .from(schedules)
          .innerJoin(workflowsTable, eq(workflowsTable.id, schedules.workflowId))
          .innerJoin(workspaces, eq(workspaces.id, workflowsTable.workspaceId))
          .leftJoin(user, eq(user.id, schedules.ownerId))
          .where(and(eq(schedules.workflowId, id), eq(workflowsTable.workspaceId, job.workspaceId)));
  if (!row) return scheduled ? { newSchedule: true } : undefined;
  if (takeOver === undefined && workspaceKey === undefined) return undefined;
  const owner = row.ownerId && row.name && (await authorize(app.db, row.ownerId, row.organizationId, job.workspaceId)) ? row.name : null;
  // Only the Jobs of a trigger that starts by itself use a subscription: a chat's or a button's taken over changes whose its Jobs are, nothing else.
  if (!row.selfStarting) return { owner };
  // What a trigger taken over runs on is said, not read from the trigger when it is applied: what the card shows is what is approved.
  if (takeOver && workspaceKey === undefined)
    return "taking over a trigger that starts by itself says what it runs on then: workspaceKey: false for the approver's subscription, or true for the workspace's model key.";
  if (ownerAlone({ takeOver, workspaceKey }, owner) && row.ownerId !== (await addresseeOf(app.db, job.runId)))
    return `only ${owner} may take this trigger off the workspace's model key, for their own subscription, by approving it themselves. With takeOver: true it becomes the approver's instead, on their subscription.`;
  return { runsOn: { owner, workspaceKey: row.workspaceKey } };
}

export const NEEDS_PROPOSAL = "Needs the owner's approval first: list the call with propose, ask with request_approval, then make it exactly as listed.";
/** What a workspace team is, before what its tool does: the catalog has a `get_teams` of Microsoft's. */
const TEAMS = "Dispand workspace teams: named groups of this workspace's people, not Microsoft Teams.";
/** The value each field type takes in a row's write, as an agent must send it. */
const CELL_VALUES =
  'Each value as its field\'s type takes it: text, long-text and url a string; number a number; checkbox true or false; date "YYYY-MM-DD"; single-select the id of one of its choices (tables_get lists them), not its label; reference the id of one row of the table it refers to, as a string such as "row_01JFZ3K8Q9V5X2N7M4B6C8D0EF" (rows_list gives the ids): one row, never a list, an object or the row\'s name; attachment the whole list of attachment ids, such as ["att_01JFZ3K8Q9V5X2N7M4B6C8D0EF"]; null empties a field.';
/** What spending_month says of the figures every spending read gives: once, as each tool's text goes with every call. */
const SPENDING =
  "Amounts ending in Micros are millionths of a dollar, cents are cents. estimatedMicros is estimated from the models' prices (list prices, or a manager's; a model with no price counts at fallback rates, the dearest its provider lists, and spending_month marks it notSet); subscriptionMicros is what calls through a subscription would cost at those prices, never charged. Counts of paused Jobs cover only the Jobs you may read. Only reads: a person who manages the workspace changes these, in Spending or by approving a proposal (spending_set_budget, spending_set_job_limit, spending_set_price, spending_set_time_zone, spending_set_runner_plan_limit).";
const SPENDING_SAME = "Figures as spending_month says. Only reads.";

/** The id of what a create returned: its view's `id`. */
const idOf = (output: unknown): string | null => {
  const id = (output as { id?: unknown } | null)?.id;
  return typeof id === "string" ? id : null;
};

/** The input without the `accounts` a person's page names (`triggers/procedures.ts`): an agent names none, its item's card does. */
const withoutAccounts = (input: z.ZodType): z.ZodType => (input instanceof z.ZodObject && "accounts" in input.shape ? input.omit({ accounts: true }) : input);

function tool(
  path: string,
  bundle: Bundle,
  description: string,
  rest: Pick<PlatformTool, "tables" | "filter" | "grant" | "permission" | "direct" | "write" | "shown" | "available" | "spending" | "steers"> &
    Partial<Pick<PlatformTool, "input">>,
): PlatformTool {
  // `agents.setToolPermission` is `agents_set_tool_permission`: lower case with `_`, like every tool's name.
  const name = path.replace(".", "_").replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  const kind = CREATES[name];
  const own = withoutAccounts(procedureOf(router, path)["~orpc"].inputSchema ?? z.object({}));
  return {
    path,
    name,
    bundle,
    description,
    input: rest.grant || rest.write ? strictInput(own) : own,
    ...rest,
    ...(kind ? { creates: { kind, id: idOf } } : {}),
  };
}

/** The fields of those outputs that hold a stored failure or a returned message: nothing else (a transcript's text, a schema) is decoded. */
const FAILURE_FIELDS = new Set(["error", "actionsError", "syncError", "message", "reason"]);

/**
 * An output as an agent reads it: a failure stored as a key (a run's, a tool's, a trigger's
 * firing) and a message returned as data (a marketplace entry's unsupported reason), in the
 * fields that hold them, become their English sentence, never a key.
 */
export function englishStored(output: unknown): unknown {
  if (Array.isArray(output)) return output.map(englishStored);
  if (typeof output !== "object" || output === null || output instanceof Date) return output;
  return Object.fromEntries(
    Object.entries(output).map(([field, value]) => {
      if (!FAILURE_FIELDS.has(field)) return [field, englishStored(value)];
      if (typeof value === "string") return [field, storedSentence(value)];
      const key = (value as { key?: unknown } | null)?.key;
      return [field, typeof key === "string" && isMessageKey(key) ? sentence(value as Message) : englishStored(value)];
    }),
  );
}

/** The install's setup report for an agent: each waiting reason and refused item's error as its English sentence. */
export function englishSetup(output: unknown): unknown {
  const out = output as { setup?: { outcomes: { error?: Text }[]; waiting: { reason: Text }[] } };
  if (!out.setup) return output;
  const { outcomes, waiting } = out.setup;
  return {
    ...out,
    setup: {
      outcomes: outcomes.map((o) => (o.error ? { ...o, error: sentence(o.error) } : o)),
      waiting: waiting.map((w) => ({ ...w, reason: sentence(w.reason) })),
    },
  };
}

/** An agent's consults with why each is inactive as an English sentence, for an agent: its tool results stay English, never keys. */
export function englishConsults(output: unknown): unknown {
  const out = output as { consults: { inactive: Text | null }[] };
  return { ...out, consults: out.consults.map((c) => ({ ...c, inactive: c.inactive && sentence(c.inactive) })) };
}

/**
 * What a proposed plugin install's agents may do, and what its native revision runs (hooks,
 * servers' launches and the files they run, as `plugins.preview` shows them), read from the plugin
 * now: the owner approves these, and the install's token, which covers the native revision too
 * (checked here and again when it runs), makes them what is made.
 */
/**
 * The scan of what a proposed install would store, where the install scans plugins: its digest, which the card reads live
 * (with its quotes, for people), and the scan as it stands, without quotes (the Job reads this too). Asks for nothing: the
 * Job's own preview of the entry did.
 */
async function proposedScan(app: PlatformApp, read: EntryRead) {
  if (!app.pluginScans) return {};
  const digest = readDigest(read);
  const scan = await app.pluginScans.scanOf(digest);
  return { digest, ...(scan ? { scan: forJob(scan) } : {}) };
}

async function pluginRights(app: PlatformApp, job: JobIdentity, input: unknown): Promise<unknown> {
  const { marketplaceId, entryName, reviewed, setup, skills } = input as {
    marketplaceId: string;
    entryName: string;
    reviewed?: string;
    setup?: { agents?: { name: string }[] };
    skills?: string[];
  };
  try {
    // One read: the token checked here binds the commit and the files the card shows.
    const { market, read, preview } = await readForReview(app.db, job.workspaceId, { marketplaceId, entryName }, !!app.gitFileUrls);
    if (preview.reviewed !== reviewed) return "The plugin changed since you read it: read it again with plugins_preview and propose again";
    const picked = new Set((setup?.agents ?? []).map((a) => a.name.toLowerCase()));
    // From a repository the skill directory gave this workspace: the install makes its skills community ones (`plugins/community.ts`).
    const found = await directorySkillsAt(app.db, job.workspaceId, [market.url, read.url]);
    // Too large for a proposal: refused before any text is rendered.
    const tooLarge = found.length ? cardTooLarge(read.contents, skills ?? [], MAX_PROPOSAL_BYTES) : null;
    if (tooLarge) return tooLarge;
    return {
      agents: preview.definitions.agents
        .filter((d) => picked.has(d.name.toLowerCase()))
        .map(({ name, description, bundles, tables, tools, consults, consultMode, escalateMode, preferAgents, selfLearning }) => ({
          name,
          description,
          bundles,
          tables,
          tools,
          consultMode: definedConsultMode({ consultMode, consults }),
          consults,
          escalateMode: definedEscalateMode({ escalateMode }),
          preferAgents: preferAgents ?? false,
          selfLearning,
        })),
      runsNatively: preview.runsNatively,
      ...(found.length ? { community: communityCard(read, skills ?? [], found) } : {}),
      ...(await proposedScan(app, read)),
    };
  } catch (err) {
    if (err instanceof ORPCError) return err.message;
    throw err;
  }
}

/** The address a proposed marketplace is read from, as the add resolves it (nothing is fetched): what the owner approves. */
async function marketplaceAddress(app: PlatformApp, _job: JobIdentity, input: unknown): Promise<unknown> {
  const { url, kind } = input as { url: string; kind: "git" | "well-known" };
  try {
    if (kind === "well-known") return { url: wellKnownIndexUrl(url) };
    const git = marketplaceUrl(url);
    checkGitUrl(git, !!app.gitFileUrls);
    return { url: git };
  } catch (err) {
    if (err instanceof WellKnownError || err instanceof GitError) return err.message;
    throw err;
  }
}

export const PLATFORM_TOOLS: PlatformTool[] = [
  tool("tables.list", "data", "Lists the tables you may work on, with their ids and names.", {
    // Configuring needs table ids too: `configure` alone lists them.
    available: (rights) => rights.bundles.includes("data") || rights.bundles.includes("configure"),
    tables: none,
    filter: (output, scope) => (output as TableMark[]).filter((t) => inScope(scope, t)),
  }),
  tool(
    "tables.get",
    "data",
    "Gives one table with its fields: their names, ids, types and choices. Rows come back keyed by field id. Row values, filters, sorts, fields_reorder and a trigger's fields take a field's name; fields_update, fields_retype and fields_delete take its id, the one given here.",
    {
      tables: named("id"),
    },
  ),
  tool(
    "rows.list",
    "data",
    "Lists the rows of a table, with optional filters, a sort and paging (offset, limit). In a filter or a sort, fieldId takes the field's name.",
    {
      tables: named("tableId"),
      filter: referencesWithin,
    },
  ),
  tool(
    "rows.summary",
    "data",
    "Gives a table's total over every row its filters keep, never a page of them: a count, or the sum, average, min or max of a number field, and the same by group when asked (a single select, a checkbox, a reference, a date field or the creation time by day, week or month). Use it instead of adding up rows. fieldId takes the field's name. value is an exact decimal as text, null when there is no number; a group's key is null for empty cells, and references names the rows a reference's keys are.",
    {
      tables: named("tableId"),
      filter: referencesWithin,
    },
  ),
  tool("rows.get", "data", "Gives one row by its id.", {
    tables: (db, workspaceId, input) => tablesOfRows(db, workspaceId, [str(input, "id") ?? ""]),
    filter: referencesWithin,
  }),
  // Row writes need no proposal but may be items of one: a steered Job's must be (`platform/steered.ts`).
  tool("rows.create", "data", `Creates a row in a table. Key the values by the fields' names; fields left out stay empty. ${CELL_VALUES}`, {
    tables: named("tableId"),
    write: true,
  }),
  tool("rows.update", "data", `Changes values of a row. Key the values by the fields' names. Only the fields given change. ${CELL_VALUES}`, {
    tables: (db, workspaceId, input) => tablesOfRows(db, workspaceId, [str(input, "id") ?? ""]),
    write: true,
  }),
  tool("rows.delete", "data", "Deletes rows by their ids.", {
    write: true,
    tables: (db, workspaceId, input) => {
      const ids = (input as { ids?: unknown } | null)?.ids;
      return withReferring(db, workspaceId, tablesOfRows(db, workspaceId, Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []));
    },
  }),
  tool(
    "rows.importFile",
    "data",
    "Adds the rows of a CSV or Excel (.xlsx) file to a table, all at once: give the file's attachment id (att_…, as a Files cell or a tool's result names it). From an Excel file, sheet names the sheet to read (without it, the first that holds a value): the result's sheets lists them, and so does the refusal of a sheet that can't be imported. Its header's columns match the table's fields by name, or by map (one entry per column, in order: a fieldId, or null to leave the column out; for a date field, dates: day-first or month-first, day-first when left out; for a number field of a CSV file, numbers: dot-decimal or comma-decimal, and without it a number such as 1,200 or 1.200 isn't read). Check the file's own order of day and month, and its decimal mark, before you map them: an Excel file's date cells and numbers are read as stored (a number kept as text, such as 1.200, isn't read when it could mean either), and dates only applies to its dates written as text. Call with dryRun true first: it says how many rows it would add, which values can't be read, which formulas have no saved value (both stay empty), and which triggers would start a Job for each row (only with startJobs true). Up to 5,000 rows and 10 MiB.",
    { tables: named("tableId"), write: true },
  ),
  tool(
    "tables.create",
    "configure",
    "Creates a table: it joins the tables you may work on. It starts with one text field, Name: add the others next with fields_create.",
    {
      tables: none,
      write: true,
    },
  ),
  tool("tables.rename", "configure", "Renames a table.", { tables: named("id"), write: true }),
  tool(
    "tables.setPrimitive",
    "configure",
    "Makes a table primitive (each change of its rows is an event that can start agents' Jobs) or not, and sets its parent table: left out, the parent stays as it is; null removes it.",
    {
      tables: async (_db, _workspaceId, input) => {
        const parent = (input as { parent?: { tableId?: unknown } | null } | null)?.parent;
        return [str(input, "id"), ...(parent && typeof parent.tableId === "string" ? [parent.tableId] : [])];
      },
      write: true,
    },
  ),
  tool(
    "fields.create",
    "configure",
    "Adds a field to a table: a name, a type and, for a choice field, its choices; for a reference, the table whose rows it names.",
    {
      // A reference names a second table: it too must be within the Job's tables.
      tables: async (_db, _workspaceId, input) => [
        str(input, "tableId"),
        ...(str(input, "referencesTableId") === null ? [] : [str(input, "referencesTableId")]),
      ],
      write: true,
    },
  ),
  tool("fields.update", "configure", "Renames a field or changes its choices. Takes the field by its id (tables_get lists them), not its name.", {
    tables: tableOfField,
    write: true,
  }),
  tool("fields.reorder", "configure", "Sets the order of a table's fields: give every field, by name, in the new order.", {
    tables: named("tableId"),
    write: true,
  }),
  tool("agents.list", "configure", "Lists the agents, with their ids, harness, instructions and what their Jobs may do.", { tables: none }),
  tool("agents.get", "configure", "Gives one agent by its id, with its skills and tools.", { tables: none, filter: englishConsults }),
  tool(
    "agents.record",
    "configure",
    "Gives an agent's Jobs, or those of one of its triggers, counted week by week, newest first (weeks: 12 by default, 26 at most; each starts on Monday in timeZone, such as Europe/Paris): how many started and, of those, finished, failed and were stopped, their Approvals asked and refused, their Questions nobody answered in time, their median time and what they cost, in cents estimated from the models' prices. No conversation or consult is counted. marks say when a Job first ran on changed settings, and which: a model gives its names, null for the harness's default; other when nothing you may read says what changed. Only reads.",
    { tables: none },
  ),
  // Who may open it is its owner's to say, on its form: one an agent makes is the workspace's.
  tool("agents.create", "configure", `Creates an agent. ${NEEDS_PROPOSAL}`, { tables: none, grant: true, input: strictInput(MadeAgent) }),
  tool(
    "agents.toolAsk",
    "configure",
    "Lists the actions of each tool an agent chose, with their Run, Ask or Off permissions, the limits a person set on their arguments (you can't set them: a person does, on the agent's page) and how often each was asked about and ran in the last 30 days.",
    { tables: none },
  ),
  tool(
    "harnesses.limits",
    "configure",
    "Lists every harness: whether it is a CLI on a runner (with the runner's name and whether it is connected now) or a cloud provider, its kind and model, how many of its sessions may work at once, and how many work and wait now.",
    { tables: none },
  ),
  tool(
    "harnesses.setLimit",
    "configure",
    `Sets how many sessions of a harness may work at once: raising it lets agents spend more, lowering it holds back others' work. ${NEEDS_PROPOSAL}`,
    { tables: none, grant: true, permission: "harnesses" },
  ),
  tool(
    "workspace.checkpoint",
    "configure",
    "Gives the workspace's checkpoint: how many Jobs of one root cause go before a person is asked to let them go on.",
    { tables: none },
  ),
  tool(
    "workspace.setCheckpoint",
    "configure",
    `Sets the workspace's checkpoint: raising it lets agents spend more before a person is asked, lowering it holds back others' work. Give before, the checkpoint now (workspace_checkpoint): the change applies only while it still is. ${NEEDS_PROPOSAL}`,
    { tables: none, grant: true, permission: "budgets", spending: true, shown: checkpointBefore },
  ),
  tool("workspace.teams", "configure", `${TEAMS} Lists them, by name, each with its id, description and people (ids and names).`, { tables: none }),
  tool("workspace.createTeam", "configure", `${TEAMS} Creates one, with people by their ids; it gives them no permission. ${NEEDS_PROPOSAL}`, {
    tables: none,
    grant: true,
    permission: "teams",
  }),
  tool(
    "workspace.updateTeam",
    "configure",
    `${TEAMS} Changes one with no permissions, given by its id (workspace_teams): its name, its description (null clears it), the people to add and those to remove, by their ids. ${NEEDS_PROPOSAL}`,
    { tables: none, grant: true, permission: "teams" },
  ),
  tool(
    "workspace.deleteTeam",
    "configure",
    `${TEAMS} Deletes one with no permissions, given by its id: its people keep their access to the workspace. ${NEEDS_PROPOSAL}`,
    {
      tables: none,
      grant: true,
      permission: "teams",
    },
  ),
  tool(
    "spending.month",
    "configure",
    `Gives this month's spending on models: by agent (each with its triggers), by harness and model with tokens (unpriced models first), every budget with its limit, spend, whether it is reached and when it resets, and every limit per Job with the Jobs paused at it. ${SPENDING}`,
    { tables: none },
  ),
  tool(
    "spending.agent",
    "configure",
    `Gives one agent's limits: its budget in this period, with what it holds once reached; its limit per Job, its own or the workspace's; and the other budgets on its work. ${SPENDING_SAME}`,
    { tables: none },
  ),
  tool(
    "spending.trigger",
    "configure",
    `Gives one trigger's limits: its budget in this period, with what it holds once reached; its limit per Job, its own or what it inherits; and the other budgets on its work. ${SPENDING_SAME}`,
    { tables: none },
  ),
  tool("spending.job", "configure", `Gives what one Job spent so far, and the limit per Job it runs under (null: none). ${SPENDING_SAME}`, { tables: none }),
  tool("agents.setToolPermission", "configure", `Sets one action of an agent's tool to run without asking, ask before use, or be off. ${NEEDS_PROPOSAL}`, {
    tables: none,
    grant: true,
  }),
  tool("tables.delete", "configure", `Deletes a table with its rows and its memory: this can't be undone. ${NEEDS_PROPOSAL}`, {
    tables: named("id"),
    grant: true,
  }),
  tool(
    "fields.delete",
    "configure",
    `Deletes a field, given by its id (tables_get lists them), with its values in every row: this can't be undone. ${NEEDS_PROPOSAL}`,
    {
      tables: tableOfField,
      grant: true,
    },
  ),
  tool(
    "fields.retype",
    "configure",
    `Changes a field's type, the field given by its id (tables_get lists them), and converts its value in every row; a value the new type can't hold is cleared, a files field's files are deleted, and that can't be undone. With dryRun: true it only counts (converted, cleared, and files, those deleted), changes nothing and runs at once: call it so first, and give the counts when you ask. With dryRun: false: ${NEEDS_PROPOSAL}`,
    {
      tables: tableOfField,
      grant: true,
      // A dry run only reads.
      direct: async (_db, _job, input) => (input as { dryRun: boolean }).dryRun,
      shown: async (app, job, input) => {
        const { id, type, dryRun } = input as { id: string; type: FieldType; dryRun: boolean };
        if (dryRun) return "A dry run changes nothing and needs no approval: call fields_retype with dryRun: true directly, and propose dryRun: false";
        const files = await filesLostBy(app.db, { type: "job", runId: job.runId, workspaceId: job.workspaceId }, id, type);
        return files > 0 ? { files } : undefined;
      },
    },
  ),
  tool(
    "triggers.list",
    "configure",
    "Lists an agent's triggers: what starts its Jobs (a button, a chat, a schedule), with their instructions. With tableId instead of agentId, every agent's Table change triggers watching that table.",
    {
      // A table's triggers: only a table the Job may read, so another one's existence isn't told.
      tables: async (_db, _workspaceId, input) => {
        const tableId = (input as { tableId?: unknown } | null)?.tableId;
        return typeof tableId === "string" ? [tableId] : [];
      },
      filter: englishStored,
    },
  ),
  tool("triggers.get", "configure", "Gives one trigger by its id.", { tables: none, filter: englishStored }),
  tool(
    "triggers.create",
    "configure",
    `Creates a trigger for an agent: what starts a Job and what the agent is told then. On a table's changes, fields takes the fields' names, and conditions (up to five, all of which must hold) the filters of rows_list by field name: Status is Approved with fields [Status] starts a Job when Status becomes Approved. doneWhen says what each Job must leave behind: wroteIn, a table it adds or changes a row in, and on a table change, rowMeets, conditions on the row that started it by field name; propose one only where every run should leave a row. A trigger that starts by itself (a schedule, a table change, a poll, a webhook) is made off unless enabled is true: leave it off, so the person tries it and turns it on. ${NEEDS_PROPOSAL}`,
    {
      tables: async (_db, _workspaceId, input) => {
        const given = input as { config?: unknown; doneWhen?: unknown } | null;
        return [...watchedBy(given?.config), ...checkedIn(given?.doneWhen)];
      },
      grant: true,
    },
  ),
  tool(
    "triggers.update",
    "configure",
    `Changes a trigger: its name, instructions, schedule, or whether it is on. ${NEEDS_PROPOSAL} Except: a call with only its id and enabled: false, on a trigger of your own agent that no person put on hold, runs at once.`,
    { tables: triggerTables, grant: true, direct: ownTriggerOff, shown: (app, job, input) => runsOnShown(app, job, input, "trigger") },
  ),
  tool(
    "triggers.hold",
    "configure",
    `Puts a schedule, poll, webhook or table-change trigger on hold: it goes on listening and what arrives waits, starting no Job until it is released. ${NEEDS_PROPOSAL} Except: a trigger of your own agent is held at once.`,
    { tables: triggerTables, grant: true, direct: ownTrigger },
  ),
  tool(
    "triggers.release",
    "configure",
    `Releases a trigger on hold: what waited starts its Jobs, within the trigger's hourly cap, and a schedule runs once for the latest time it missed. ${NEEDS_PROPOSAL} Except: a trigger of your own agent that you put on hold yourself is released at once.`,
    { tables: triggerTables, grant: true, direct: ownHold },
  ),
  tool("triggers.delete", "configure", `Deletes a trigger. ${NEEDS_PROPOSAL}`, { tables: triggerTables, grant: true, shown: deletedTriggerBudget }),
  tool(
    "jobs.list",
    "configure",
    "Lists the workspace's latest Jobs, whoever started them, newest first, of one agent or trigger or with one status if given; of the conversations, only those you may read: what made each, how it went, when, and the ids of its Questions and Approvals still waiting.",
    { tables: none, filter: englishStored },
  ),
  tool(
    "jobs.get",
    "configure",
    "Gives one Job with its transcript (a page of its messages, oldest first, and how many there are) and its Questions and Approvals with their answers. Only an agent on every table reads it.",
    { tables: wholeWorkspace, filter: englishStored },
  ),
  tool(
    "jobs.did",
    "configure",
    "Says what one Job did, by its id (from jobs_list), counted from its Audit rows: rows created, changed and deleted per table (of your tables), each tool action with how often it ran and how it ended, the questions and approvals it asked and their answers, memory written, consults and refused calls, and whether it changed anything through Dispand (null when nothing shows within your tables: it may have changed another). What a tool did outside Dispand shows as a call, not its effect; ranOn cli means what the CLI did in its own shell isn't seen; kept false means its oldest rows are gone.",
    { tables: none },
  ),
  tool(
    "jobs.def",
    "configure",
    "Gives a Job's definition as it was created: its agent, its trigger and the instructions it was given. Only an agent on every table reads it.",
    { tables: wholeWorkspace },
  ),
  tool(
    "workspace.review",
    "configure",
    "Reviews the workspace for what could be better: agents with no trigger, tables no agent works on, tools waiting for their owner to sign in, Questions and Approvals open more than three days, and buttons pressed at the same hour often enough to be a schedule. Each signal has the ids it names and a key: write the key in the request_approval message of its proposal, so that once the owner declines it, it isn't raised again for 30 days.",
    {
      tables: none,
      filter: signalsWithin,
    },
  ),
  tool(
    "audit.list",
    "configure",
    "Lists the Audit, newest first, 50 rows a page (give the next field as cursor for more): what each person, Job, agent acting unattended (a trigger firing, a poll) and the scheduler did, with when, on what (a type and an id), how it ended, and ids, names, counts and kinds as details; never the values, messages or answers. Filter by actor type, agent, Job, action or its family (job, question, platform...), resource, result, or a time range. Rows about a table outside yours, and people's sign-ins, sign-outs, password changes and resets, and two-factor sign-in turned on or off, are left out.",
    {
      // The procedure's person filter is for people alone.
      input: AuditListInput,
      tables: none,
    },
  ),
  tool("workflows.list", "configure", "Lists the workflows, with their ids, names and when each was last changed.", { tables: none }),
  tool(
    "workflows.get",
    "configure",
    "Gives one workflow by its id: its name, version, whole definition (its trigger, steps and the edges between them), its schedule and latest scheduled runs.",
    { tables: none, filter: englishStored },
  ),
  tool(
    "workflows.save",
    "configure",
    `Saves a workflow: without an id a new one, with an id its next version, from the whole definition (read the current one with workflows_get). Its steps then run on every start with nobody asked: an agent step or a chat runs its agent, a Tool step calls its action with the tool's sign-in, a data step writes rows. Checked as the editor's save is: its links, a schedule that can fire, and agents, tables and tools of this workspace. ${NEEDS_PROPOSAL}`,
    { tables: workflowTables, grant: true, shown: definitionChecked },
  ),
  tool("tools.list", "configure", "Lists the tools (MCP servers) agents can be given, with their ids, addresses and actions. Header values are never shown.", {
    tables: none,
    filter: englishStored,
  }),
  tool("tools.get", "configure", "Gives one tool by its id.", { tables: none, filter: englishStored }),
  tool(
    "tools.catalog",
    "configure",
    "Lists the catalog's ready-made tools: for each, how it is reached (over HTTP, or on the owner's runner), its settings' names, and the actions it declares with whether each only reads, may be polled, and asks before use by default.",
    { tables: none },
  ),
  tool(
    "starters.get",
    "configure",
    "Lists the ready-made setups (id, title, what it does, what it needs) or, with an id, gives one whole: the questions to ask the person first, how their answers change its draft, and the draft. Ask those questions, change the draft as its fit says, then propose it with setup_propose; its triggers that start by themselves arrive off.",
    { tables: none },
  ),
  tool(
    "tools.addFromCatalog",
    "configure",
    `Adds a tool from the catalog by its id, with no credentials: the owner enters them, or signs in, on the tool's page afterwards (its signInPath). It starts with the actions its entry declares, so their flags and poll triggers can be set at once. An entry that runs on a runner can't be added this way. ${NEEDS_PROPOSAL}`,
    { tables: none, grant: true, permission: "tools", filter: englishStored },
  ),
  tool("tools.add", "configure", `Adds a tool: an MCP server reached at a URL, with no credentials (the owner enters those afterwards). ${NEEDS_PROPOSAL}`, {
    tables: none,
    grant: true,
    permission: "tools",
    filter: englishStored,
  }),
  tool("tools.delete", "configure", `Deletes a tool no agent uses, with its saved headers: this can't be undone. ${NEEDS_PROPOSAL}`, {
    tables: none,
    grant: true,
    permission: "tools",
  }),
  tool(
    "agents.delete",
    "configure",
    `Deletes an agent and its triggers (the skills and tools it uses stay); its Jobs still going stop, its past Jobs stay: this can't be undone. The built-in agent, an agent a workflow uses and your own agent can't be deleted. ${NEEDS_PROPOSAL}`,
    {
      tables: none,
      grant: true,
      shown: deletedAgentHolds,
    },
  ),
  tool(
    "agents.createFromTemplate",
    "configure",
    `Makes an agent from one of an installed plugin's agent templates (plugins_list gives each plugin's agents): its name and harness, and optionally its description, model and additional instructions, which the plugin's updates never change. It follows the template: the plugin's instructions and skill stay the plugin's. What isn't there yet (a tool, a skill, a table) is left out and listed, for a person to set up. ${NEEDS_PROPOSAL}`,
    { tables: none, grant: true, shown: templateNow },
  ),
  tool(
    "agents.duplicate",
    "configure",
    `Makes a copy of an agent, the workspace's as the original is, with its instructions, skills, tools, rights and permissions as they are; one made from a plugin's template still follows it. None of the original's memory, triggers or Jobs come with it. The built-in agent and a private agent can't be copied this way. ${NEEDS_PROPOSAL}`,
    { tables: none, grant: true, shown: copiedAgentNow },
  ),
  tool(
    "agents.unlink",
    "configure",
    `Unlinks an agent from the plugin whose template it follows: it keeps everything it has, the plugin's instructions and its additional instructions become one text it may change, and the plugin's updates no longer reach it, nor its triggers from the plugin, whose decisions waiting on the plugin go. ${NEEDS_PROPOSAL}`,
    { tables: none, grant: true, shown: unlinkedNow },
  ),
  tool(
    "agents.update",
    "configure",
    `Changes an agent: give every field this takes, as agents_get shows it, and none of the others agents_get shows. ${NEEDS_PROPOSAL}`,
    { tables: none, grant: true },
  ),
  tool(
    "agents.draft",
    "configure",
    `Keeps an agent the setup needs that can't run yet as a draft of the setup's plugin, instead of leaving it out: harness "cli" for one that must run code (check out, build, test), which works only through Claude Code or Codex on a runner, when harnesses_limits lists no CLI whose runner is connected; harness "cloud" for one waiting for a model. Write it as agents_create would, with tables by name and tools as "catalog:<id>". A draft runs nothing and starts no Job: the setup card shows what it waits for, with the action that gives it, and once that exists you propose agents_create under the same name. ${NEEDS_PROPOSAL}`,
    { tables: none, grant: true },
  ),
  tool(
    "marketplaces.add",
    "configure",
    `Adds a marketplace, where plugins_discover finds plugins: a Git repository (its URL, or GitHub's owner/repo) with a .claude-plugin/marketplace.json or a skills/ folder, or with kind "well-known" a skill site (an https address serving /.well-known/skills/index.json). Nothing is read from it before the owner approves. ${NEEDS_PROPOSAL}`,
    { tables: none, grant: true, permission: "plugins", shown: marketplaceAddress, steers: "marketplace-add" },
  ),
  tool(
    "plugins.discover",
    "configure",
    "Lists what the owner's marketplaces offer (each entry with its marketplace's id), with whether it is installed; a query narrows them by name or description.",
    { tables: none, filter: englishStored, steers: "plugins-discover" },
  ),
  tool(
    "plugins.preview",
    "configure",
    "Reads a marketplace entry as installing it would: its skills, MCP servers, agents, and definitions (tables, agents with what their Jobs may do, triggers), and the reviewed token an install must carry.",
    { tables: none, steers: "plugins-preview" },
  ),
  tool("plugins.list", "configure", "Lists the installed plugins with their definitions and which of them are set up.", { tables: none }),
  tool(
    "plugins.install",
    "configure",
    `Installs a marketplace entry: its skills, and with setup the definitions picked (tables, agents each on a harness, triggers), made as the plugin's. Give plugins_preview's reviewed token: an entry changed since is refused. Pick skills and setup only: its MCP servers, agent files and native install are the owner's to add. Every tool its agents get starts on Ask. Only an agent on every table installs. ${NEEDS_PROPOSAL}`,
    { tables: everyTable, grant: true, permission: "plugins", shown: pluginRights, filter: englishSetup },
  ),
];

/**
 * `propose`: not a procedure of the router (it works for a Job, not for an owner), so it is
 * apart from the list above and handled by `callPlatformTool` itself.
 */
export const PROPOSE: PlatformTool = {
  path: "",
  name: "propose",
  bundle: "configure",
  description:
    'Lists configuration writes for the owner to approve at once: those that need it (the tools that say so) and any other you want shown with them, each with the exact input. Where an id goes, { "$item": n } names what the earlier item n (from 0) creates, and { "$item": n, "$field": "Name" } the Name field of the table it creates. In a conversation that asks before every change, list all the changes left to make in one proposal, rows and memory included. Then ask with request_approval, giving the proposal\'s id; once approved, call proposal_apply with it.',
  input: strictInput(ProposeInput),
  tables: none,
};

/** `proposal_apply`: like `propose`, the Job's own, handled by `callPlatformTool`, which runs each item through itself. */
export const APPLY: PlatformTool = {
  path: "",
  name: "proposal_apply",
  bundle: "configure",
  description:
    "Makes the calls of an approved proposal of yours for you, in order, each exactly as listed and checked like a direct call; a reference to an earlier item becomes the id that item created. Stops at the first call refused and gives each item's outcome. Call it again to go on from the first item not made yet.",
  input: strictInput(ApplyInput),
  tables: none,
};

/**
 * `setup_propose`: `propose` for a drafted setup, whose items the server maps against the live workspace
 * (`platform/setup-propose.ts`); handled by `callPlatformTool`, as `propose` is.
 */
export const SETUP_PROPOSE: PlatformTool = {
  path: "",
  name: "setup_propose",
  bundle: "configure",
  description:
    "Proposes a whole setup drafted outside Dispand, such as one a person pasted from an AI app: Dispand checks the draft, maps it to the items you would propose for it, against this workspace, and makes the proposal. It answers the draft's problems to fix first (a name the workspace already has, a catalog tool it lacks), or the proposal's id, the agents kept as drafts because no harness fits them yet, and the pages to propose one by one once the setup is applied. Then ask with request_approval, as for propose.",
  input: strictInput(SetupProposeInput),
  tables: none,
};

/**
 * The Job's agent's own inbox: the consults addressed to it, each call within `ownInbox`
 * (`questions/inbox.ts`). Every agent's Job has them; a Stem Job, limited to its own, doesn't.
 * Not the owner's `questions.*` procedures, which list a person's inbox.
 */
const own = () => true;
export const INBOX_TOOLS: PlatformTool[] = [
  {
    path: "",
    name: "questions_list",
    bundle: null,
    available: own,
    description: "Lists the open questions other agents asked your agent, newest first: their ids, who asked and what.",
    input: ListInput,
    tables: none,
    run: (app, job) => listQuestions(app, job),
  },
  {
    path: "",
    name: "questions_get",
    bundle: null,
    available: own,
    description: "Gives one open question asked of your agent, by its id: who asked, and what.",
    input: GetInput,
    tables: none,
    run: (app, job, input) => getQuestion(app, job, input as never),
  },
  {
    path: "",
    name: "questions_answer",
    bundle: null,
    available: own,
    description:
      "Answers one open question asked of your agent, in your own words. The asking Job goes on with your answer, told your agent gave it, and the Job started to answer it stops.",
    input: strictInput(AnswerInput),
    tables: none,
    run: (app, job, input) => answerQuestion(app, job, input as never),
  },
];

const DecideInput = z.object({
  conflictId: z.string().max(64),
  decision: z.discriminatedUnion("kind", [z.object({ kind: z.literal("reset") }), z.object({ kind: z.literal("merge"), value: z.unknown() })]),
});

/**
 * A Stem Job's one tool (`plugins/resolve.ts`): its decision on one field handed to it. Only the
 * Job's own conflicts; what it may apply at once, and what waits for the owner's Approval, is
 * decided there, whatever it asks.
 */
export const PLUGIN_DECIDE: PlatformTool = {
  path: "",
  name: "plugin_decide",
  bundle: null,
  available: () => false,
  description:
    "Decides one field the owner handed you, by its conflict id: reset to take the plugin's new value, or merge with the value to keep. A value that is neither the owner's nor the plugin's, or that changes an agent's rights (its bundles, tables, tools, skills, self-learning or consults), waits for the owner's approval. For a table (field `changes`), merge with the list of change keys to apply, among those listed as applicable (reset applies them all); a change that removes values waits for the owner's approval, and the others are declined. For a skill's file (field `file:<path>`), merge with the file's whole text, or, for one given as `parts`, with {\"parts\": [...]}, each part's merged text in order; reset takes the plugin's file.",
  input: strictInput(DecideInput),
  tables: none,
  run: async (app, job, input) => {
    const { conflictId, decision } = DecideInput.parse(input);
    const context = { ...app, job, actorId: job.ownerId, access: { workspaceId: job.workspaceId }, headers: new Headers(), resHeaders: new Headers() };
    const report = { refused: [] as Refused[] };
    const outcome = await decide(context, { type: "job", runId: job.runId }, conflictId, decision, job.runId, report);
    // A skill file's decision refused says why; a table's, that its keys weren't shown.
    if (outcome === "refused")
      return {
        ok: false,
        error: report.refused.length
          ? `Nothing was applied: ${report.refused.map((r) => sentence(r.reason)).join(" ")}`
          : "Not a list of change keys shown as applicable for this table: nothing was applied",
      };
    if (outcome === "gone") return { ok: false, error: "Not a field handed to this Job" };
    // A table change its operation refused wasn't made: said by key and reason, offered again by the next update.
    return {
      ok: true,
      output: { outcome, ...(report.refused.length ? { refused: report.refused.map((r) => ({ key: r.key, reason: sentence(r.reason) })) } : {}) },
    };
  },
};

/**
 * A Job reading a plugin's release notes: its one tool (`plugins/release-notes-job.ts`). It drafts, per person, the new text
 * of fields that person owns, in a fixed shape that Dispand checks and turns into items; nothing it writes is made until
 * that person approves.
 */
export const NOTES_PROPOSE: PlatformTool = {
  path: "",
  name: NOTES_PROPOSE_NAME,
  bundle: null,
  available: () => false,
  description:
    "Drafts, for one person, the new text of fields of their uses that a plugin's newer version breaks: an agent's or a trigger's instructions (field instructions), a workflow agent step's prompt (field step:<id>). Each edit names a use and the changed element it answers, as listed. Asked of the person once the version installs.",
  input: NotesProposeInput,
  tables: none,
  // Loaded here: the reading imports the proposals, which import these tools.
  run: async (app, job, input) =>
    (await import("../plugins/release-notes-job.ts")).draftFix(
      app,
      job,
      input,
      PLATFORM_TOOLS.filter((t) => FIX_TOOLS.includes(t.name)),
    ),
};

const tableOfScope = async (_db: Db, _workspaceId: string, input: unknown) => tablesOf(input);
const learns = (rights: Rights) => rights.selfLearning.length > 0;

/**
 * Memory (`memory/tools.ts`): every Job reads; a Job whose self-learning names a target writes
 * there. A table scope's table must be within the Job's tables, like any call.
 */
export const MEMORY_TOOLS: PlatformTool[] = [
  {
    path: "",
    name: "memory_read",
    bundle: null,
    available: () => true,
    description:
      "Reads a memory: the workspace's, your agent's, a table's you work on, or in a private conversation the person's private memory with you. Without a path, its index (one line per entry, grouped by type); with a path, that entry, who wrote it and whether a person accepted it.",
    input: ReadInput,
    tables: tableOfScope,
    run: (app, job, input, rights) => readMemory(app, job, input as never, rights),
  },
  {
    path: "",
    name: "memory_add",
    bundle: null,
    available: learns,
    description:
      "Adds an entry to a memory you may write (your agent's, a table's you work on, or the workspace's, as your self-learning allows): one fact the Jobs that come next need, at a path that has no entry yet. In a private conversation, use the person scope: that person's private memory with you, which nobody else reads, and from which they can move an entry to a shared memory on the Memory page. Memory is not a log.",
    input: strictInput(WriteInput),
    tables: tableOfScope,
    // Within its targets it needs no proposal, but may be an item of one (the day-one setup's business).
    write: true,
    shown: (app, job, input) => refuseProposedWrite(app, job, input as never),
    run: (app, job, input, rights, approved) => writeMemoryTool(app, job, input as never, rights, { mode: "add", proposed: approved !== undefined }),
  },
  {
    path: "",
    name: "memory_update",
    bundle: null,
    available: learns,
    description:
      "Rewrites the entry at a path of a memory you may write (in a private conversation, the person scope): give every field, as it should read now.",
    input: strictInput(WriteInput),
    tables: tableOfScope,
    write: true,
    shown: (app, job, input) => refuseProposedWrite(app, job, input as never),
    run: (app, job, input, rights, approved) => writeMemoryTool(app, job, input as never, rights, { mode: "update", proposed: approved !== undefined }),
  },
  {
    path: "",
    name: "memory_remove",
    bundle: null,
    available: learns,
    description:
      "Removes the entry at a path of a memory you may write (in a private conversation, the person scope), once it is wrong or no longer needed. The owner can bring it back.",
    input: strictInput(RemoveInput),
    tables: tableOfScope,
    write: true,
    shown: (app, job, input) => refuseProposedWrite(app, job, input as never),
    run: (app, job, input, rights, approved) => removeMemoryTool(app, job, input as never, rights, approved !== undefined),
  },
];

/** Every Job may show artifacts in its chat (`artifacts/show.ts`). */
export const ARTIFACT_SHOW: PlatformTool = {
  path: "",
  name: "artifact_show",
  bundle: null,
  available: () => true,
  description: SHOW_DESCRIPTION,
  input: strictInput(ShowInput),
  tables: none,
  details: showDetails,
  run: (app, job, input) => showArtifact(app, job, input as never),
};

/**
 * Every Job hands over files in its chat (`platform/files-save.ts`). Not Stem's: a connected AI app holds exactly Stem's
 * tools, and has no conversation of ours to carry the file.
 */
export const FILES_SAVE: PlatformTool = {
  path: "",
  name: "files_save",
  bundle: null,
  available: (rights) => !rights.stem,
  description: SAVE_FILE_DESCRIPTION,
  input: SaveFileInput,
  // A table's file it hands over is checked by the tool itself, as `files_read` does.
  tables: none,
  details: saveFileDetails,
  run: (app, job, input) => saveFile(app, job, input as never),
};

/**
 * Every Job reads the files it may (`platform/files-read.ts`): a table's within its data, its own. Not Stem's: a
 * connected AI app holds exactly Stem's tools, with no model call of ours to carry the file.
 */
export const FILES_READ: PlatformTool = {
  path: "",
  name: "files_read",
  bundle: null,
  available: (rights) => !rights.stem,
  description: READ_FILE_DESCRIPTION,
  input: ReadFileInput,
  // Its file's table is checked by the tool itself, with the Job's files, so every file it can't read gets one answer.
  tables: none,
  details: readFileDetails,
  run: (app, job, input, rights) => readFileTool(app, job, input as never, rights),
};

/**
 * An agent writes skills (`skills/proposed.ts`), each saved only once a person approves it: every agent may, on a skill its
 * agent holds or a new one for it; one that configures the workspace, on any of the workspace's own.
 */
export const SKILLS_WRITE: PlatformTool = {
  path: "",
  name: "skills_write",
  bundle: null,
  available: own,
  description: WRITE_DESCRIPTION,
  input: strictInput(WriteSkillInput),
  tables: none,
  grant: true,
  asksItself: true,
  shown: async (app, job, input) => {
    const rights = await rightsOf(app.db, job);
    return rights ? writeShown(app, job, input, rights) : "This Job is over";
  },
  run: (app, job, input, rights, approved) => writeSkill(app, job, input, rights, approved),
};

/** What an agent reads of a skill to change it. */
export const SKILLS_READ: PlatformTool = {
  path: "",
  name: "skills_read",
  bundle: null,
  available: own,
  description: READ_SKILL_DESCRIPTION,
  input: ReadSkillInput,
  tables: none,
  run: (app, job, input, rights) => readSkillTool(app, job, input, rights),
};

/**
 * Every agent leaves its person a note without stopping (`notes/notes.ts`), outside a chat: refused in one, where it says
 * it in the chat. Stem's too: a connected AI app's calls are a conversation's, so they are refused the same way.
 */
export const NOTES_LEAVE: PlatformTool = {
  path: "",
  name: "notes_leave",
  bundle: null,
  available: () => true,
  description: LEAVE_NOTE_DESCRIPTION,
  input: strictInput(LeaveNoteInput),
  tables: none,
  details: leaveNoteDetails,
  run: (app, job, input) => leaveNote(app, job, input as never),
};

const SettleCallInput = z.object({
  id: z.string().min(1).max(64).describe("The call's id, as the notice of its lost answer gave it: eff_…"),
  outcome: z
    .enum(["happened", "didNotHappen", "cannotTell"])
    .describe("What you found in the service: it `happened`, it `didNotHappen`, or you `cannotTell` (a person is asked)."),
});

/**
 * Any agent says what came of a call of its own Job whose answer was lost, once it read the service (`tools/effect-settling.ts`):
 * the same call is refused until then. Read from the record alone, so it works whatever became of the tool since.
 */
export const SETTLE_CALL: PlatformTool = {
  path: "",
  name: "settle_call",
  bundle: null,
  available: () => true,
  description:
    "Says what came of one of your tool calls whose answer was lost (Dispand told you its id): read the service first (for mail, Sent Items or Drafts), then `happened`, `didNotHappen` (you may then make it again), or `cannotTell` (a person is asked; until they answer, that same call is refused).",
  input: strictInput(SettleCallInput),
  tables: none,
  run: async (app, job, input) => {
    const { id, outcome } = input as z.infer<typeof SettleCallInput>;
    const settled = await settleCall(app.db, job.runId, id, outcome);
    if (settled.changed) app.engine.effectsChanged(job.runId);
    if (settled.asked) app.engine.questionChanged(settled.asked);
    return settled.changed ? { ok: true, output: { next: settled.text } } : { ok: false, error: settled.text };
  },
};

/** Every agent reports what it checked of its work (`jobs/proof.ts`), shown as its own words on its Job, outside a chat. */
export const REPORT_PROOF: PlatformTool = {
  path: "",
  name: "report_proof",
  bundle: null,
  available: () => true,
  description: REPORT_PROOF_DESCRIPTION,
  input: strictInput(ReportProofInput),
  tables: none,
  details: reportProofDetails,
  run: (app, job, input) => reportProof(app, job, input as never),
};

/**
 * The Job Dispand opened for a trigger's decider decides the failed check it was asked about (`engine/check-decider.ts`): back with
 * guidance, or left to its person. Never accepted or failed: those stay a person's.
 */
export const DECIDE_CHECK: PlatformTool = {
  path: "",
  name: "decide_check",
  bundle: null,
  available: (rights) => !!rights.decides,
  description: `Decides the failed check Dispand asked you about: \`sendBack\` with guidance for the Job's agent (up to ${GUIDANCE_MAX} characters; it gets ${MORE_TRIES} more tries and its check must still pass), or \`leave\` it to the person the Job runs for, with your reason (up to ${REASON_MAX} characters), both in \`text\`. You can't accept or fail it. Once decided, end your work.`,
  input: strictInput(DecideCheckInput),
  tables: none,
  details: (input) => ({ format: (input as DecideCheck).decision }),
  run: async (app, job, input) => {
    const decided = await app.engine.decideCheck(job.runId, input as DecideCheck);
    return decided.ok ? { ok: true, output: { next: "Recorded. Your decision is made: end your work now." } } : { ok: false, error: decided.error };
  },
};

/**
 * A Job's agent runs its trigger's Done when check while it works (`RunnerChecks.checkNow`): the same command, on its runner, on
 * the branch's latest commit. Its result comes to its session as a message, never as this call's answer: a check may run longer
 * than a call may wait.
 */
export const CHECK_NOW: PlatformTool = {
  path: "",
  name: "check_now",
  bundle: null,
  available: () => true,
  description: `Runs your trigger's Done when check now, before you finish: the same command, on your runner, on the latest commit pushed to its branch, so push first. Its result comes to you as a message once it ends; go on working meanwhile. It counts for nothing: the check that decides your Job runs once you finish. One at a time, and at most ${MAX_CHECK_RUNS} checks a Job, the final ones included. Refused in a conversation and in a Job whose trigger has no such check.`,
  input: strictInput(z.object({})),
  tables: none,
  details: () => ({}),
  run: async (app, job) => {
    const started = await app.engine.checkNow(job.runId);
    if (!started.ok) return { ok: false, error: started.error };
    return { ok: true, output: { next: `The check started (at most ${started.minutes} min): its result comes to you as a message. Go on with your work.` } };
  },
};

/**
 * An agent with Work on data finds the documents of its tables by their words (`platform/files-search.ts`), to read with
 * `files_read`: not Stem, which doesn't hold that one.
 */
export const FILES_SEARCH: PlatformTool = {
  path: "",
  name: "files_search",
  bundle: null,
  available: (rights) => !rights.stem && rights.bundles.includes("data"),
  description: SEARCH_FILES_DESCRIPTION,
  input: SearchFilesInput,
  tables: searchedTable,
  trace: (input) => `files_search: ${JSON.stringify((input as z.infer<typeof SearchFilesInput>).query)}`,
  details: searchFilesDetails,
  run: (app, job, input, rights) => searchFilesTool(app, job, input as never, rights),
};

/** An agent that configures the workspace makes pages (`pages/build.ts`), each approved by a person. */
export const PAGES_BUILD: PlatformTool = {
  path: "",
  name: "pages_build",
  bundle: "configure",
  description: `${BUILD_DESCRIPTION} ${NEEDS_PROPOSAL}`,
  input: strictInput(BuildInput),
  tables: none,
  grant: true,
  creates: { kind: "page", id: idOf },
  shown: pageShown,
  run: (app, job, input, _rights, approved) => buildPageTool(app, job, input, approved?.by),
};

/** What an agent reads to change a page: the workspace's, which every member opens. */
export const PAGES_READS: PlatformTool[] = [
  {
    path: "",
    name: "pages_list",
    bundle: "configure",
    description: "Lists the pages that agents built for this workspace, with their ids and names.",
    input: z.strictObject({}),
    tables: none,
    run: (app, job) => listPagesTool(app, job),
  },
  {
    path: "",
    name: "pages_get",
    bundle: "configure",
    description:
      "Gives a page an agent built: its code and what it may do (powers). To change it, show the whole new code with artifact_show, then propose pages_build with changes: this page's id and version.",
    input: ReadPageInput,
    tables: none,
    run: (app, job, input) => readPageTool(app, job, input),
  },
];

/** A Job shows another Job in its chat (`jobs/show.ts`), with the bundle that lists and reads Jobs. */
export const JOBS_SHOW: PlatformTool = {
  path: "",
  name: "jobs_show",
  bundle: "configure",
  description: SHOW_JOB_DESCRIPTION,
  input: ShowJobInput,
  tables: none,
  run: (app, job, input) => showJob(app, job, input as never),
};

/**
 * Every Job's agent waits for a time, for Jobs it may read to end, or for an event or a row of what it may read, holding nothing
 * (`platform/jobs-wait.ts`), Stem's too.
 * Not in a connected AI app (`host`): it has no session of ours to end and resume; nor for an agent a manager turned it off for
 * (`noWait`, "Can wait before going on").
 */
export const JOBS_WAIT: PlatformTool = {
  path: "",
  name: "jobs_wait",
  bundle: null,
  available: (rights) => !rights.host && !rights.noWait,
  description: WAIT_DESCRIPTION,
  input: WaitInput,
  // A row's or an event's table, checked as any call's (`reachOf`): one it may not read is refused as one that isn't there.
  tables: async (db, workspaceId, input) => {
    const { row, event } = input as { row?: { id?: string }; event?: { table?: string } };
    if (row?.id) return tablesOfRows(db, workspaceId, [row.id]);
    return event?.table ? [event.table] : [];
  },
  run: (app, job, input) => waitTool(app, job, input as never),
};

/**
 * What the conversation's applied proposals made that can't run yet (`platform/readiness.ts`): the
 * same state its setup card shows. States only: a tool's sign-in or settings are its owner's to
 * give, on the card, never through the agent.
 */
export const SETUP_READINESS: PlatformTool = {
  path: "",
  name: "setup_readiness",
  bundle: "configure",
  description:
    "Tells whether what this conversation's applied proposals made can run: ready, or the steps left (a tool that needs its owner to sign in, a tool that needs its settings, an item of an applied proposal that was refused, to propose again, or not made yet, for proposal_apply to go on with), what you asked the person to do (asked, with setup_steps; done is their word, nothing checked it; cant is a step they can't do) and the Questions still waiting. The setup card in the chat shows the same steps, each with its action: the owner signs in or enters a key there, never in a message to you. Say a setup is done or ready only when ready is true. With made true, ready false and no step, required asked one or Question left, what is left is private to the person whose conversation this is, and their card shows it.",
  input: z.object({}),
  tables: none,
  run: async (app, job) => ({ ok: true, output: await readSetup(app, job) }),
};

/** What the agent needs its person to do themselves, outside Dispand, listed on the setup card (`platform/setup-steps.ts`). */
export const SETUP_STEPS: PlatformTool = {
  path: "",
  name: "setup_steps",
  bundle: "configure",
  description: SETUP_STEPS_DESCRIPTION,
  input: strictInput(AskStepsInput),
  tables: none,
  details: askStepsDetails,
  run: (app, job, input) => askSteps(app, job, input as never),
};

const SearchInput = z.object({
  queries: z
    // Keywords only: letters and digits of any script (with their marks), plain spaces and a few
    // ASCII signs, in one spelling (NFKC), none invisible. Lookalike letters of other scripts are
    // not told apart (docs/security/plugins.md). A `refine`, as a provider refuses a schema with this pattern.
    .array(
      z
        .string()
        .trim()
        .min(2)
        .max(100)
        .refine((q) => /^(?!.*\p{Default_Ignorable_Code_Point})[\p{L}\p{N}\p{M} .,'&+#/-]+$/u.test(q), "letters, digits, spaces and . , ' & + # / - only")
        .refine((q) => q === q.normalize("NFKC"), "in its normalized (NFKC) form"),
    )
    .min(1)
    .max(MAX_QUERIES)
    // Every word sent is in the call's row of the conversation (`trace`), which holds a tool event's name.
    .refine((queries) => searchTrace(queries).length <= ID, `at most ${ID} characters in all, as the conversation shows them: fewer or shorter searches`)
    .describe("A few keywords per kind of work, each a search of its own: code review, release notes"),
});
export const DIRECTORY_OFF = "The skill directory is turned off on this server: write the agent's instructions yourself";
/** A search's row in the conversation: every word it sends, each search quoted. */
// A query holds no `"` or `\`, so its JSON string is the query between quotes.
const searchTrace = (queries: string[]): string => `skills_search: ${queries.map((q) => JSON.stringify(q)).join(", ")}`;

/**
 * `skills_search`: searches the skill directory (skills.sh unless the server says otherwise) for
 * community skills. Its words leave the workspace without an approval, as we decided: keywords
 * only, all shown in the conversation's row of the call. What comes back steers the Job.
 */
export const SKILLS_SEARCH: PlatformTool = {
  path: "",
  name: "skills_search",
  bundle: "configure",
  description:
    "Searches the skill directory for community skills, one search per entry of queries: each result with its name, repository (GitHub's owner/repo, for marketplaces_add), the directory's page, its install count and every scanner's audit. Skills a scanner flags, with fewer than 100 installs, or whose audits can't be read are left out (counted in leftOut). The words leave the workspace for the directory, and the person sees them in the conversation: only generic words for kinds of work (code review, release notes), never a name, a client, a value or anything else from this conversation or the workspace.",
  input: SearchInput,
  tables: none,
  steers: "skill-search",
  trace: (input) => searchTrace((input as z.infer<typeof SearchInput>).queries),
  details: (input, output) => ({
    queries: (input as z.infer<typeof SearchInput>).queries.length,
    ...(output ? { found: (output as SearchResult).queries.reduce((n, q) => n + q.skills.length, 0) } : {}),
  }),
  run: async (app, job, input) => {
    try {
      // Refused before the Job is steered while the directory is off (`callPlatformTool`).
      const found = await searchDirectory(app.skillsDirectory!, (input as z.infer<typeof SearchInput>).queries);
      // What it read is what makes an install from these repositories a community skill (`plugins/community.ts`).
      await recordDirectorySkills(app.db, job.workspaceId, found);
      return { ok: true, output: found };
    } catch (e) {
      if (e instanceof DirectoryError) return { ok: false, error: "The skill directory couldn't be reached or answered unexpectedly: try again later" };
      throw e;
    }
  },
};

/** Every other procedure: not a tool. A new procedure goes here or above, or the walk test fails. */
export const NOT_TOOLS: string[] = [
  "assistantCommands",
  // Who has access to an item: a person's own act, never an agent's.
  "access.get",
  "access.directory",
  "access.preview",
  "access.set",
  // Signing in and the owner's account, and the browsers it pushes to.
  "push.subscribe",
  "push.refresh",
  "push.remove",
  "push.unsubscribe",
  "push.list",
  "auth.setup",
  "auth.resetPassword",
  "auth.status",
  "auth.me",
  // The user guide on the Help page: a person's to read; Stem reads it through its skill.
  "help.pages",
  "help.page",
  // A webhook trigger's URL: made and shown to a person only, so no agent ever holds one.
  "triggers.replaceUrl",
  // A Take next list as its trigger's Triggers tab shows it, to a person; an agent reads its rows with the table's tools.
  "triggers.workList",
  // Putting a failed row back on a list, and the count a switch to Take next would list: a person's, in the trigger sheet.
  "triggers.takeAgain",
  "triggers.listCount",
  // That other people have private triggers, agents, pages and skills: whoever oversees them is to know, never a Job.
  "triggers.closed",
  "agents.closed",
  "pages.closed",
  "skills.closed",
  // That accounts are there they can't use: who sets up tools knows it, never a Job.
  "tools.closed",
  // Whom to ask for an account an agent or a trigger can't use: shown to who manages it, on its page, never to a Job.
  "tools.askFor",
  // That Jobs still going are there that nobody may open: their overseer's to know and stop, never a Job's.
  "runs.closed",
  // That other people's Private workflows are there, whose, and stopping their runs: their overseer's, never a Job's.
  "workflows.closed",
  "workflows.stopClosed",
  // Whether an agent's Jobs may wait: a manager's switch, never an agent's (a proposal may only turn it off, as it makes one: `agents.create`).
  "agents.setCanWait",
  // Whether an agent may push to a default branch: a person's switch on its page, never an agent's nor a proposal's.
  "agents.setPushDefaultBranch",
  // Who may open an agent: its owner's own act, on its form, never an agent's.
  "agents.opening",
  // A private agent, which none makes: a person's own.
  "agents.privateCopy",
  // The New agent form's templates and what one would make: a person's form; plugins_list gives agents each plugin's templates.
  "agents.templates",
  "agents.templatePreview",
  // Its use of its owner's private account: opened by them, never by an agent.
  "triggers.allowAccount",
  // Its signature check: a person's only, so no agent turns it off.
  "triggers.setSignature",
  // A poll check: it shows what a tool read to a person, never to a Job.
  "triggers.checkPoll",
  // Trying a trigger, and the recorded changes it may be tried on, running a failed Job again: a person's acts, never an agent's.
  "jobs.try",
  "jobs.tryChanges",
  "jobs.rerun",
  // The inputs of Jobs a person keeps to check a change of an agent against: theirs to choose and see, never an agent's.
  "cases.keep",
  "cases.list",
  "cases.forJob",
  "cases.delete",
  // Running them, and what they gave: a person checks an agent's changes.
  "cases.run",
  "cases.results",
  // Dropping what waits on a trigger on hold can't be undone: a person's only.
  "triggers.dropWaiting",
  // A person's own profile: written by them, never by an agent.
  "profile.get",
  "profile.update",
  // What they hear about and how: theirs, as their profile.
  "notifications.get",
  "notifications.update",
  // The notes Jobs left a person, and marking one read: theirs, never an agent's.
  "notes.list",
  "notes.markRead",
  // Linking a sign-in to their account, with their password.
  "profile.linkProvider",
  // The AI apps a person connected, and ending one: theirs or a manager's to see and end, never an agent's.
  "connectedApps.list",
  "connectedApps.disconnect",
  // A person's access tokens: theirs or a manager's to see and end, and shown once to who makes one, never to an agent.
  "accessTokens.create",
  "accessTokens.list",
  "accessTokens.revoke",
  // The members an agent may be set to ask: the agent page's picker, never a Job's read.
  "agents.people",
  // What a model rule matches for the person editing it: their own subscriptions, the editor's preview.
  "agents.previewRule",
  // Runners and their pairing, harnesses and their keys.
  "runners.setup",
  "runners.pairing",
  "runners.approvePairing",
  "runners.refusePairing",
  "runners.list",
  "runners.update",
  "runners.refreshClis",
  "runners.revoke",
  "runners.move",
  "runners.work",
  "runners.installUpdate",
  "runners.stopWaiting",
  "runners.setPlanLimit",
  // A person's own subscription enrollment: theirs alone, never a Job's.
  "runners.startEnrollment",
  "runners.subscriptions",
  "runners.endSubscription",
  "harnesses.create",
  "harnesses.update",
  "harnesses.delete",
  "harnesses.list",
  "harnesses.get",
  "harnesses.models",
  "harnesses.detect",
  // Tools, their headers and their sign-in.
  "tools.create",
  "tools.update",
  "tools.refresh",
  "tools.authorize",
  // A person's own sign-in is theirs alone: never a Job's.
  "tools.connect",
  "tools.connectMailbox",
  "tools.disconnectMine",
  "tools.allowedAgents",
  "tools.removeAllowedAgent",
  "tools.shareMine",
  "tools.deleteMine",
  // A conversation's setup card, read by its person: a Job reads its own through `setup_readiness`.
  "tools.setupReadiness",
  // A step its agent asked of them, ticked by the conversation's person alone.
  "tools.tickSetupStep",
  "tools.sendSetupStep",
  // Their setups in their Inbox, and "Not now" on one: a person's, never a Job's.
  "tools.postponeSetup",
  "questions.setups",
  // The Inbox's Stuck group: a person's, never a Job's.
  "questions.stuck",
  // What they come back to, and their last morning summary's period: a person's own Inbox view.
  "questions.away",
  "questions.summary",
  "tools.installFromCatalog",
  "tools.fillSettings",
  // What polls may read: the owner's choice, never an agent's.
  "tools.pollable",
  "tools.setPollable",
  "tools.setActionEnabled",
  // Saved native CLI permissions belong to the owner, never to Job tools.
  "agents.cliRules",
  "agents.removeCliRule",
  // What lets a call run with nobody asked: a person sets it on the agent's page, never a Job, whoever approved it.
  "agents.setToolLimits",
  // Whether a consult's steering leaves its tools their own settings: a person sets it on the agent's page, never a Job.
  "agents.setConsultSteering",
  // Native plugins run whole in a conversation: a manager grants them, never a Job.
  "agents.setNativePlugins",
  "agents.nativePlugins",
  // A plugin's update by itself: a manager's own switch, never a Job's (`notJob`).
  "plugins.setAutoUpdate",
  // Stem reading plugins' release notes: a manager's own box, never a Job's (`notJob`); and the box as people see it.
  "plugins.setReleaseNotes",
  "plugins.releaseNotes",
  // The Assistant: made by the owner's action, never by an agent.
  "agents.assistant",
  "agents.ensureAssistant",
  // A person's direct chat with an agent: their own act, never a Job's (`notJob`).
  "agents.chat",
  "skills.create",
  "skills.update",
  "skills.delete",
  "skills.list",
  "skills.get",
  "marketplaces.list",
  "marketplaces.remove",
  "marketplaces.sync",
  "plugins.uninstallPreview",
  "plugins.uninstall",
  "plugins.update",
  "plugins.updatePreview",
  "plugins.approveNative",
  "plugins.nativePreview",
  "plugins.setupPreview",
  "plugins.setUp",
  "plugins.exportSetup",
  "plugins.resetOverride",
  "plugins.conflicts",
  "plugins.resolveConflict",
  "plugins.tableChanges",
  "plugins.applyTableChange",
  "skills.setFile",
  "skills.removeFile",
  "skills.readFile",
  "plugins.addServer",
  // What an open card reads of a scan while it runs: a person's screen; a Job reads a scan through plugins_preview.
  "plugins.scanOf",
  // Files and streams.
  "files.upload",
  "files.hold",
  // A person's CSV or Excel file: it travels with the call, which an agent can't make (`rows_import_file` is theirs).
  "rows.import",
  "rows.importNew",
  "rows.editFiles",
  // Who opens a table: a manager's own act, never a Job's.
  "tables.setManagersOnly",
  "tables.uses",
  "rows.stream",
  // The pages the person sees: their own, and the ones agents built for the workspace.
  "pages.list",
  "pages.get",
  "pages.create",
  "pages.rename",
  "pages.setPinned",
  "pages.delete",
  "pages.versions",
  "pages.restore",
  // What an approved page's code calls, as the person who has it open.
  "pages.use",
  "widgets.create",
  "widgets.update",
  "widgets.delete",
  "widgets.saveLayout",
  // A deletion's confirmation counts the forms on people's pages; an agent's proposal to delete shows them itself.
  "triggers.forms",
  "onboarding.status",
  // Workflows, runs, Jobs and their questions.
  "workflows.create",
  "workflows.update",
  "workflows.delete",
  "workflows.setScheduleEnabled",
  "runs.start",
  "runs.sendChat",
  "runs.addContext",
  "runs.setChatSelection",
  "runs.steerQueued",
  "runs.editQueued",
  "runs.removeQueued",
  "runs.interruptChat",
  "runs.stop",
  "runs.stopHelper",
  // Ending a Job's wait or moving its deadline: a person's call on that Job, never an agent's for them.
  "runs.goOn",
  "runs.changeDeadline",
  // Past the limit a person set on their own subscription: theirs to decide, never an agent's.
  "jobs.continuePastPlanLimit",
  // Continuing work on an enrollment its subscriber stopped: theirs alone.
  "jobs.continueOnSubscription",
  // Who reads a conversation: its person's own act, never an agent's.
  "runs.share",
  "runs.unshare",
  "runs.get",
  "runs.access",
  "runs.moved",
  "runs.agentUpdated",
  "runs.instructions",
  "runs.stream",
  "runs.browser",
  "search.resources",
  "runs.list",
  "runs.conversations",
  // A person's failures that need them, and seeing to one: a person's acts, never a Job's.
  "runs.failures",
  "runs.acknowledge",
  "jobs.start",
  "jobs.consults",
  "jobs.helpers",
  "jobs.helper",
  "questions.list",
  // A person's notices about the workspace's spending, and acknowledging one: a person's, never a Job's.
  "questions.notices",
  // The Approvals pages asked of a person, and the pages they take none from: theirs to read, answer and stop, never a Job's.
  "questions.pageRequests",
  "questions.stopPageRequests",
  "questions.resumePageRequests",
  "questions.acknowledge",
  "questions.mute",
  "questions.letGoOn",
  "questions.stopJobLimit",
  "questions.count",
  "questions.stream",
  "questions.answer",
  // One answer to several Approvals: a person's, never a Job's.
  "questions.answerTogether",
  // Passing an item to a colleague, whom it may go to, and a manager's taking one over: a person's acts, never an agent's.
  "questions.receivers",
  "questions.pass",
  "questions.takeOver",
  // A subscriber's own consent to continue their personal action: a person's, never a Job's.
  "questions.consent",
  // Audit: the owner's page for now (an agent's read comes with its tool); where traces are opened;
  // its counts per day, for a person's report.
  "audit.traceUrl",
  "audit.daily",
  // The rows as a file: a person's act, recorded as theirs.
  "audit.download",
  // The System page: what its managers check when something seems wrong; nothing an agent acts on.
  "system.status",
  "workspace.mine",
  // Creating a workspace is the organization owner's; renaming one, its managers'.
  "workspace.create",
  "workspace.rename",
  "workspace.managed",
  "workspace.contacts",
  "workspace.people",
  "workspace.invite",
  "workspace.invitations",
  "workspace.invitationEmail",
  "workspace.invitation",
  "workspace.acceptInvitation",
  "workspace.revokeInvitation",
  "workspace.registerInvitation",
  "workspace.registrationPreview",
  "workspace.invitationProvider",
  "workspace.invitationReturn",
  "workspace.removePerson",
  "workspace.ownedBy",
  // What each team may do and who is in Admins: an Admin's own act, never an agent's, nor a proposal's.
  "workspace.builtinTeams",
  // Whom a team may take, for the person picking: agents read people through workspace_teams.
  "workspace.teamCandidates",
  "workspace.setTeamPermission",
  "workspace.updateAdmins",
  "workspace.setRole",
  // The organization's directory and ownership: its owner's only, never a Job's.
  "organization.directory",
  "organization.rename",
  "organization.workspaceDeletion",
  "organization.deleteWorkspace",
  // Holding a workspace, getting it ready for that, and letting it go on; its members' banner asks whether it is.
  "organization.readyWorkspace",
  "organization.workLeft",
  "organization.stopAtWork",
  "organization.cancelReadying",
  "organization.markRunnerGone",
  "organization.holdWorkspace",
  "organization.releaseWorkspace",
  // Neither a copy of it, nor confirming who its owner is.
  "organization.exportPlan",
  "organization.confirmation",
  "organization.confirm",
  // Nor loading one: a person's own file, in place of a whole workspace.
  "organization.importStatus",
  "organization.importPart",
  "organization.importDiscard",
  "organization.importReview",
  "organization.importRun",
  "workspace.held",
  // Holding every automation of a workspace, and releasing them: its managers' own act.
  "workspace.holdAutomations",
  "workspace.releaseAutomations",
  "organization.assign",
  "organization.unassign",
  "organization.invite",
  "organization.removeMember",
  "organization.ownedBy",
  "organization.transferOwnership",
  "organization.archiveMember",
  "organization.disableTwoFactor",
  "organization.archived",
  "organization.restoreMember",
  "organization.retention",
  "organization.setRetention",
  // How many files the install keeps: it guards the machine's disk against agents' tool results.
  "workspace.filesLimit",
  "workspace.setFilesLimit",
  // Strict permissions: turning them off widens what agents run unasked, so it is the owner's only.
  "workspace.strictPermissions",
  "workspace.setStrictPermissions",
  // The owner's memory pages; agents have their own memory tools, gated by their targets.
  // The chat reads an artifact's code; a Job shows one with `artifact_show`.
  "artifacts.get",
  // A person's own say over what runs in their browser.
  "artifacts.consent",
  "artifacts.setConsent",
  "memories.list",
  "memories.mine",
  "memories.write",
  "memories.move",
  "memories.remove",
  "memories.accept",
  "memories.revert",
  "memories.restore",
  // Spending: only a person who manages the workspace changes what agents may spend, never a Job;
  // agents read it through the spending tools above.
  "spending.workspace",
  "spending.waits",
  "spending.stopJobs",
  "spending.dropItems",
  "spending.prices",
  "spending.pastJobLimit",
  "spending.setBudget",
  "spending.setJobLimit",
  "spending.setTimeZone",
  "spending.setPrice",
  "spending.topUp",
  // Usage pages: a person's own subscriptions and who used which plan are read by people, not agents, and a limit on
  // one's own is set by its person, or by the item of theirs they approved (`platform/plan-limit.ts`).
  "spending.mine",
  "spending.setPlanLimit",
  "spending.usage",
  "spending.shares",
  "spending.periodTotals",
];
