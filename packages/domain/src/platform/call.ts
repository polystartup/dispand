import { call, ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { limitUsed } from "../access/limit-writes.ts";
import { idsIn } from "./tool-items.ts";
import { AuditId } from "../audit/model.ts";
import { recordAudit, recordAuditAfter, type AuditEntry } from "../audit/record.ts";
import { auditResource } from "../audit/resource.ts";
import type { TableView } from "../data/tables.ts";
import type { Db, Tx } from "../db/client.ts";
import { proposals, runs, tables } from "../db/schema.ts";
import { logError } from "../log.ts";
import { say, sentence } from "../messages/index.ts";
import { inputRefusal, type InitialContext } from "../rpc/context.ts";
import { router } from "../rpc/router.ts";
import { emitLog, meter, recordError, tracer } from "../telemetry/index.ts";
import { withFieldIds } from "./field-names.ts";
import {
  approvedItems,
  approverOf,
  byFieldId,
  createProposal,
  issues,
  proposable,
  proposeCall,
  recordInPlugin,
  recordOutcome,
  checkStillMaking,
  closeJobCutItems,
  resolveRefs,
  takeItem,
  type ItemAt,
  type TakenItem,
  type ManagerStepMade,
} from "./proposals.ts";
import { inScope, reachOf, tableMark } from "../data/table-access.ts";
import type { TableScope } from "./bundles.ts";
import { addSetupCard } from "./readiness.ts";
import { setupAsksAgain } from "./setup-inbox.ts";
import { readSetup } from "./setup-steps.ts";
import { rightsOf, type JobIdentity } from "./rights.ts";
import { jobReader } from "../triggers/access.ts";
import { heldRefusal, workspaceRefusal } from "../workspace/gate.ts";
import { PLAN_LIMIT } from "./plan-limit.ts";
import { SPENDING_PROPOSALS } from "./spending-proposals.ts";
import { tellPageMade } from "../pages/build.ts";
import { caseOf } from "../engine/kept-input.ts";
import { isSteered, markSteered, onCloudHarness } from "../engine/steering.ts";
import { heldWhereItRuns, runnersOf } from "../runners/serves.ts";
import { problemsText, setupProposal } from "./setup-propose.ts";
import { CASE_STOPPED, STEERED_NEEDS_PROPOSAL, STEERED_REFUSED, STEERING_TOOL_ON_CLI, steeredAsks, steeredFree } from "./steered.ts";
import {
  allowed,
  APPLY,
  ARTIFACT_SHOW,
  FILES_READ,
  FILES_SAVE,
  SETTLE_CALL,
  FILES_SEARCH,
  INBOX_TOOLS,
  NOTES_LEAVE,
  REPORT_PROOF,
  CHECK_NOW,
  JOBS_SHOW,
  JOBS_WAIT,
  MEMORY_TOOLS,
  PAGES_BUILD,
  PAGES_READS,
  PLATFORM_TOOLS,
  procedureOf,
  PROPOSE,
  SETUP_PROPOSE,
  WHOLE_WORKSPACE,
  type PlatformTool,
  PLUGIN_DECIDE,
  NOTES_PROPOSE,
  SETUP_READINESS,
  SETUP_STEPS,
  SKILLS_SEARCH,
  SKILLS_READ,
  SKILLS_WRITE,
  DIRECTORY_OFF,
} from "./tools.ts";

// The one way a Job's session calls Dispand's own procedures, for a cloud session (in process)
// and for the Job endpoint alike: every call is authorized here, against the Job and against
// its agent as it is now.

/** What a call needs of the app: the procedures' context, without a request. */
export type PlatformApp = Omit<InitialContext, "headers" | "resHeaders" | "job">;

export type ToolResult = { ok: true; output: unknown } | { ok: false; error: string };

/** Every tool a Job may be given. */
export const ALL_TOOLS = [
  ...PLATFORM_TOOLS,
  PROPOSE,
  SETUP_PROPOSE,
  APPLY,
  ...INBOX_TOOLS,
  ...MEMORY_TOOLS,
  PLUGIN_DECIDE,
  NOTES_PROPOSE,
  ARTIFACT_SHOW,
  FILES_READ,
  FILES_SEARCH,
  FILES_SAVE,
  SETTLE_CALL,
  PAGES_BUILD,
  ...PAGES_READS,
  JOBS_SHOW,
  JOBS_WAIT,
  SETUP_READINESS,
  SETUP_STEPS,
  SKILLS_SEARCH,
  SKILLS_READ,
  SKILLS_WRITE,
  NOTES_LEAVE,
  REPORT_PROOF,
  CHECK_NOW,
  ...SPENDING_PROPOSALS,
  PLAN_LIMIT,
];
const NEEDS_PROPOSAL =
  "This change needs the owner's approval: list it in a proposal (propose), ask for it (request_approval with the proposal's id), then have proposal_apply make it, or make the call exactly as listed, once.";
const OVER = "This Job is over";
/** What a Job that can't propose is told of a call stored for its person to approve (`PlatformTool.asksItself`). */
const asksApproval = (proposalId: string) =>
  `Nothing is saved yet: this waits for its person's approval. Ask for it: call request_approval (in Claude Code it is mcp__dispand__request_approval, not a tool of the job server) with a message saying why, and proposal: "${proposalId}"; the person sees this exact call. Once approved, make this same call again, exactly as you did: it runs once.`;
const ITEM_USED = "This item was made already";
const NOT_FOUND = "Not found";
/** A call whose limits couldn't be kept (`limitUsed`): it ran, its Audit row says so, and only its answer isn't given. */
const LIMITS_NOT_KEPT = "This call ran, and anything it changed is done, but its answer couldn't be given: check what it did before trying again.";
const NOT_HELD =
  "This call ran, and anything it changed is done, but its answer can't go to the runner this Job runs on: its owner can't open what the answer holds. Run the agent on another runner or model.";
const traces = tracer("platform");
const counts = meter("platform");

export type { JobIdentity };

/** What the agent is told of a manager's step its proposal left (`createProposal`). */
const managerStepNext = (step: ManagerStepMade) =>
  [
    `Only a person who manages the workspace can approve some of it, and this person doesn't: those items are left out, on the setup card as the step "${step.title}" (id ${step.stepId}).`,
    step.drafted.length ? `Kept as drafts, since they need them: ${step.drafted.join(", ")}.` : "",
    ...step.notKept.map(({ agent, fields }) => `A draft doesn't hold ${agent}'s ${fields.join(", ")}: give them again in its agents_create.`),
    step.dropped.length
      ? `Left out as they need those: ${step.dropped.join(", ")}: propose them again once the step is done (an agent's with agents_create under its draft's name).`
      : "",
    "Tell the person: they send the step to a manager they pick, from the card, or you send it with setup_steps (send, once what it needs of this proposal is made). You are woken once the manager approved and the items are made.",
  ]
    .filter(Boolean)
    .join(" ");

/** The tools the Job may use now; none once it is over. */
export async function toolsOf(db: Db, job: JobIdentity): Promise<PlatformTool[]> {
  const rights = await rightsOf(db, job);
  if (!rights) return [];
  return ALL_TOOLS.filter((tool) => allowed(tool, rights));
}

/** What a call came to, for its Audit row: never its input or its output's content. */
type Seen = {
  reason?: string;
  failed?: true;
  tableId?: string;
  taken?: ItemAt | null;
  /** The proposal a steered Job's call was stored as, for its person to approve. */
  asked?: string;
  output?: unknown;
  details?: ReturnType<NonNullable<PlatformTool["details"]>>;
  /** Its row is written, with the change its procedure made (`auditCall`). */
  written?: true;
};

/**
 * Calls one of Dispand's tools for a Job: the tool must be declared, the Job still going, the
 * tool (its bundle, or its own rule) and every table the call touches within the Job's rights. The procedure then
 * runs in process as the Job's owner. `at`: the item of an approved proposal this call makes
 * (`proposal_apply`), and no other. A refusal or a failure comes back as words for the agent,
 * never as internals. Every call, a read or a refused one included, leaves one `platform.call`
 * Audit row. A procedure that changes a table, a field or a row writes it in the transaction that
 * makes the change (`auditCall`), so the change isn't made without it; any other call's is written
 * after it, and a failure to write that one never changes what the call returns.
 */
export async function callPlatformTool(app: PlatformApp, job: JobIdentity, name: string, input: unknown, at?: ItemAt): Promise<ToolResult> {
  const tool = ALL_TOOLS.find((t) => t.name === name);
  const seen: Seen = {};
  try {
    if (!tool) {
      seen.reason = "unknown-tool";
      return { ok: false, error: "Unknown tool" };
    }
    // The runners it may have come from, before a step starts again elsewhere while it runs.
    let before: string[];
    try {
      before = await runnersOf(app.db, job.runId);
    } catch (err) {
      seen.failed = true;
      logError("platform tool runners not read", err, { ref: `${job.runId}:${tool.name}` });
      return { ok: false, error: "The tool failed" };
    }
    const result = await attempt(app, job, tool, input, at, seen);
    if (!result.ok) return result;
    // What it used of agents and triggers, kept on its run before the agent reads the answer: whoever reads the run then
    // needs access to each. Not kept, the answer isn't given.
    try {
      await limitUsed(app.db, job, { input: idsIn(input), answer: idsIn(result.output) });
    } catch (err) {
      logError("platform tool limits not kept", err, { ref: `${job.runId}:${tool.name}` });
      return { ok: false, error: LIMITS_NOT_KEPT };
    }
    // Nor given to a runner whose registrant may not open what it holds now (`runners/serves.ts`). The call itself
    // happened: its Audit row says what it did, and only the answer is held back.
    if (!(await heldWhereItRuns(app.db, job.runId, before))) {
      counts.counter("dispand.platform.answer_withheld", { description: "Platform tool answers held back from a runner that can't hold the run" }).add(1);
      return { ok: false, error: NOT_HELD };
    }
    return result;
  } finally {
    if (!seen.written) await recordAuditAfter(app.db, auditEntry(job, tool, input, seen));
  }
}

/** The call's Audit row: what the server resolved (the tool, its table, the proposal item it made), never the agent's words. */
function auditEntry(job: JobIdentity, tool: PlatformTool | undefined, input: unknown, seen: Seen): AuditEntry {
  const ok = seen.reason === undefined && !seen.failed;
  return {
    ownerId: job.ownerId,
    actor: { type: "job", runId: job.runId },
    agentId: job.agentId,
    jobId: job.runId,
    action: "platform.call",
    resource: tool ? auditResource(tool, input, ok ? seen.output : undefined) : { type: "workspace", id: null },
    result: ok ? "ok" : seen.failed ? "failed" : "refused",
    details: {
      ...(tool ? { tool: tool.name } : {}),
      ...(seen.tableId ? { tableId: seen.tableId } : {}),
      ...(seen.taken ? { proposalId: seen.taken.proposalId, item: seen.taken.index } : {}),
      ...(seen.asked ? { proposalId: seen.asked } : {}),
      ...(seen.reason ? { reason: seen.reason } : {}),
      ...(ok ? seen.details : {}),
    },
  };
}

/**
 * The table a call's row names, resolved before the call (a table it deletes is still there):
 * the first it touches that is one of the workspace's (an input may name anything) and within the
 * Job's, so `audit_list` hides no row of the Job's own refusals and a Job can't tell a table it
 * can't reach from an id that names nothing. Never throws: a lookup that fails names none.
 */
async function resolvedTable(db: Db, workspaceId: string, touched: (string | null)[], scope: TableScope): Promise<string | undefined> {
  const candidate = touched.find((id): id is string => id !== null && id !== WHOLE_WORKSPACE && AuditId.safeParse(id).success);
  if (candidate === undefined) return undefined;
  const [found] = await db
    .select(tableMark)
    .from(tables)
    .where(and(eq(tables.id, candidate), eq(tables.workspaceId, workspaceId)))
    .catch(() => []);
  return found && inScope(scope, found) ? candidate : undefined;
}

async function attempt(app: PlatformApp, job: JobIdentity, tool: PlatformTool, input: unknown, at: ItemAt | undefined, seen: Seen): Promise<ToolResult> {
  const refuse = (reason: string, error: string): ToolResult => {
    seen.reason = reason;
    return { ok: false, error };
  };
  const done = (result: ToolResult): ToolResult => {
    if (result.ok) seen.output = result.output;
    else seen.reason ??= "refused";
    return result;
  };
  let taken: TakenItem | null = null;
  try {
    const rights = await rightsOf(app.db, job);
    if (!rights) return refuse("over", OVER);
    // Before any item is taken: a refusal that lifts must not use up an approved one.
    const refused = await workspaceRefusal(app.db, job.workspaceId, "job_call");
    if (refused) return refuse("forbidden", refused.message);
    if (!allowed(tool, rights)) return refuse("bundle", `This agent may not use ${tool.name}`);
    // What a procedure would refuse (`storableInput`), refused here: `tool.tables`, `takeItem` and a tool's `run` query with it first.
    const unfit = inputRefusal(input);
    if (unfit) return refuse("invalid", sentence(unfit));
    const parsed = tool.input.safeParse(input ?? {});
    if (!parsed.success) return refuse("invalid", issues(parsed.error));
    const scope = rights.tables;
    const touched = await tool.tables(app.db, job.workspaceId, parsed.data, jobReader(app.db, job));
    seen.tableId = await resolvedTable(app.db, job.workspaceId, touched, scope);
    // Outside the Job's tables, or naming nothing: the same answer, so a Job learns nothing about what it can't reach.
    if (!(await reachOf(app.db, { type: "job", runId: job.runId, workspaceId: job.workspaceId }, scope, touched)).within) return refuse("not-found", NOT_FOUND);
    // A field it names by name becomes its id, before anything compares, stores or runs the call. An item's are ids already.
    if (!at) {
      const byId = await withFieldIds(app.db, job.workspaceId, tool.name, parsed.data);
      if ("error" in byId) return refuse("invalid", byId.error);
      parsed.data = byId.input;
    }
    if (tool === PROPOSE || tool === SETUP_PROPOSE) {
      const setup = tool === SETUP_PROPOSE ? await setupProposal(app.db, job, parsed.data as never) : null;
      if (setup && "problems" in setup) return refuse("invalid", problemsText(setup.problems));
      const reach = { tools: ALL_TOOLS.filter((t) => allowed(t, rights)), scope };
      const made = await createProposal(app, job, reach, setup ? setup.proposal : parsed.data, setup ? { notes: setup.notes } : "agent");
      if ("error" in made) return refuse("invalid", made.error);
      if (made.proposalId && (await stopsAtChange(app, job, made.proposalId))) return refuse("case-change", CASE_STOPPED);
      const asks = made.proposalId
        ? `Now call the tool request_approval (in Claude Code it is mcp__dispand__request_approval, not a tool of the job server) with a message saying what you propose and why, and proposal: "${made.proposalId}". Once approved, call proposal_apply with proposalId "${made.proposalId}": it makes every call as listed, in order.`
        : "Nothing is left for this person to approve, so there is no proposal.";
      // A manager's step is sent from the card: shown now, as an item made would show it.
      if (made.managerStep) await showSetup(app, job);
      const next = made.managerStep ? `${asks} ${managerStepNext(made.managerStep)}` : asks;
      if (!setup) return done({ ok: true, output: { ...made, next } });
      const { drafted, pages, notes } = setup;
      const later = pages.length ? ` Once it is applied, propose each page alone: write its code with artifact_show, then one pages_build item.` : "";
      return done({ ok: true, output: { ...made, drafted, pages, ...(notes.length ? { notes } : {}), next: next + later } });
    }
    if (tool === APPLY) return done(await applyProposal(app, job, (parsed.data as { proposalId: string }).proposalId));
    // Text from outside reaches only a session that can run steered: before an item is taken or anything is fetched.
    // shortcut: a steered CLI start would get the result, but the session that called runs unsteered; until a call can end it first, cloud only.
    if (tool.steers && !(await onCloudHarness(app.db, job.runId))) return refuse("steering-on-cli", STEERING_TOOL_ON_CLI);
    // Nothing to read while the server turned the directory off: the Job isn't steered for it.
    if (tool === SKILLS_SEARCH && !app.skillsDirectory) return refuse("off", DIRECTORY_OFF);
    // What changes what agents may do: only as a person approved it for this Job, and once. Any
    // other write uses a matching item too, so what it creates is what later items name.
    if (at || tool.grant || tool.write) await closeJobCutItems(app.db, job.runId);
    const take = at || tool.grant || tool.write ? await takeItem(app.db, job, tool.name, parsed.data, at) : null;
    // An approved item this call is, which can't be made yet, or any more: never made as a call of its own instead.
    if (take && "error" in take) return refuse("item-order", take.error);
    taken = take;
    seen.taken = taken;
    if (!taken && at) return refuse("item-used", ITEM_USED);
    // A steered Job changes nothing without an approved item, whatever the tool (`platform/steered.ts`), read at each call: a
    // Job that proposes lists it; any other gets this exact call stored as one item, for its person to approve.
    // A case run tells no one: a note it would leave, free to any other Job, is the change it stops at.
    if (tool === NOTES_LEAVE && (await isCase(app.db, job.runId))) {
      await app.engine.stopCase(job.runId, { kind: "change", items: [{ tool: tool.name, input: parsed.data }] });
      return refuse("case-change", CASE_STOPPED);
    }
    if (!taken && !steeredFree(tool.name, parsed.data) && (await isSteered(app.db, job.runId))) {
      if (await isCase(app.db, job.runId)) {
        // Stored first, as any steered Job's is: a change that couldn't be proposed is told why, and the case goes on.
        const would = proposable(tool)
          ? await proposeCall(app, job, { tools: ALL_TOOLS.filter((t) => allowed(t, rights)), scope }, tool.name, parsed.data)
          : null;
        if (would && "error" in would) return refuse("invalid", would.error);
        if (would) await stopsAtChange(app, job, would.proposalId);
        else await app.engine.stopCase(job.runId, { kind: "change", items: [{ tool: tool.name, input: parsed.data }] });
        return refuse("case-change", CASE_STOPPED);
      }
      // Sent to ask first, unless no proposal can hold it: then refused (`jobs/did.ts` counts only those).
      if (allowed(PROPOSE, rights)) return refuse(proposable(tool) ? "steered-propose" : "steered", STEERED_NEEDS_PROPOSAL);
      if (!proposable(tool)) return refuse("steered", STEERED_REFUSED);
      const asked = await proposeCall(app, job, { tools: ALL_TOOLS.filter((t) => allowed(t, rights)), scope }, tool.name, parsed.data);
      if ("error" in asked) return refuse("invalid", asked.error);
      seen.asked = asked.proposalId;
      return refuse("steered-asked", steeredAsks(asked.proposalId));
    }
    // A Job that can't propose has this exact call stored as one item, for its person to approve, as a steered Job's is.
    if (!taken && tool.asksItself && !allowed(PROPOSE, rights)) {
      const asked = await proposeCall(app, job, { tools: ALL_TOOLS.filter((t) => allowed(t, rights)), scope }, tool.name, parsed.data);
      if ("error" in asked) return refuse("invalid", asked.error);
      seen.asked = asked.proposalId;
      return refuse("asked", asksApproval(asked.proposalId));
    }
    if (!taken && tool.grant && !(await tool.direct?.(app.db, job, parsed.data))) return refuse("needs-proposal", NEEDS_PROPOSAL);
    // Marked before the call runs: what it reads from outside never reaches an unmarked Job, and a failure to mark makes nothing.
    await steer(app, job, tool);
    if (tool.run) {
      const approved = taken ? { by: await approverOf(app.db, taken.proposalId), shown: taken.shown } : undefined;
      const result = await tool.run(app, job, parsed.data, rights, approved);
      seen.details = tool.details?.(parsed.data, result.ok ? result.output : undefined);
      const made = result.ok && tool.creates?.id(result.output);
      if (taken) await recordOutcome(app.db, taken, !result.ok ? { failed: true } : made ? { createdId: made } : {});
      if (taken && result.ok) await setupCard(app, job, tool);
      if (taken && made && tool === PAGES_BUILD)
        await tellPageMade(app, taken.proposalId).catch((e: unknown) => logError("page card not refreshed", e, { ref: job.runId }));
      return done(result);
    }
    let approvedInput: unknown = parsed.data;
    if (taken?.toolPermissions) approvedInput = { ...(parsed.data as object), toolPermissions: taken.toolPermissions };
    else if (taken?.named) approvedInput = await byFieldId(app.db, parsed.data as { tableId: string }, taken.named);
    // `id`: what the change made or changed, as its output would name it.
    // `counts`: how many it changed, when that isn't one (the rows a delete removed).
    const auditCall = async (tx: Tx, id?: string, counts?: { items: number }) => {
      if (taken) await checkStillMaking(tx, taken);
      const details = counts ? { ...seen.details, ...counts } : seen.details;
      await recordAudit(tx, auditEntry(job, tool, input, { ...seen, details, output: id === undefined ? undefined : { id } }));
      seen.written = true;
    };
    const output: unknown = await call(procedureOf(router, tool.path) as never, approvedInput as never, {
      context: {
        ...app,
        job,
        auditCall,
        approvedBy: taken ? await approverOf(app.db, taken.proposalId) : undefined,
        approvedOver: (taken?.shown as { current?: InitialContext["approvedOver"] } | undefined)?.current,
        approvedOverHold: taken?.overHold,
        approvedDropKinds: taken?.dropKinds,
        approvedAccounts: taken?.accounts,
        approvedToolTargets: taken?.toolPermissions?.map((p) => ({
          toolId: p.toolId,
          target: p.target,
          ...(p.strictTarget ? { strictTarget: p.strictTarget } : {}),
        })),
        headers: new Headers(),
        resHeaders: new Headers(),
      } as never,
      // The procedure's name, for its span: a call in process has none of its own.
      path: tool.path.split("."),
    });
    // The item is made: what it created, for the items that name it.
    const created = taken && tool.creates?.id(output);
    // A new table's one field, for the rows that name it.
    const nameFieldId = tool.name === "tables_create" ? (output as TableView).fields[0]!.id : undefined;
    if (taken) await recordOutcome(app.db, taken, { ...(created ? { createdId: created } : {}), ...(nameFieldId ? { nameFieldId } : {}) });
    // Made by `proposal_apply` or by a direct call alike: listed in the generated plugin the proposal names.
    // Bookkeeping only: a failure here never turns the write that was made into a refusal.
    if (taken && created)
      await recordInPlugin(app.db, job.runId, taken.proposalId).catch((e: unknown) => logError("generated plugin not recorded", e, { ref: taken!.proposalId }));
    if (taken) await setupCard(app, job, tool);
    seen.output = output;
    return { ok: true, output: tool.filter ? tool.filter(output, scope) : output };
  } catch (thrown) {
    // A held workspace's refusal, whichever write met it, in the words a person reads.
    const err = heldRefusal(thrown) ?? thrown;
    // A used item whose call failed: shown so, and the items naming it can't run.
    // One proposed before a person's hold says so on its card (`refuseDropOnPersonsHold`).
    const moved = err instanceof ORPCError && (err.data as { key?: string } | undefined)?.key === "triggers.moved";
    if (taken)
      await recordOutcome(app.db, taken, { failed: true, ...(moved ? { reason: say("triggers.moved") } : {}) }).catch((e: unknown) =>
        logError("proposal item not recorded", e, { ref: taken!.proposalId }),
      );
    // A manager's procedure, called with no item of a proposal a current manager approved.
    if (err instanceof ORPCError && (err.data as { key?: string } | undefined)?.key === "workspace.managerOnly")
      return refuse("needs-proposal", NEEDS_PROPOSAL);
    if (err instanceof ORPCError)
      return refuse(err.code === "NOT_FOUND" ? "not-found" : (err.code as string).toLowerCase(), err.code === "NOT_FOUND" ? NOT_FOUND : err.message);
    seen.failed = true;
    logError("platform tool failed", err, { ref: `${job.runId}:${tool.name}` });
    return { ok: false, error: "The tool failed" };
  }
}

/** Whether the Job runs a saved case. */
async function isCase(db: Db, runId: string): Promise<boolean> {
  const [run] = await db.select({ trigger: runs.trigger }).from(runs).where(eq(runs.id, runId));
  return !!run && caseOf(run.trigger) !== undefined;
}

/** Stops a case run at the changes it just proposed, kept as what it would have done; false for any other Job. */
async function stopsAtChange(app: PlatformApp, job: JobIdentity, proposalId: string): Promise<boolean> {
  if (!(await isCase(app.db, job.runId))) return false;
  const [proposal] = await app.db.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, proposalId));
  await app.engine.stopCase(job.runId, { kind: "change", items: proposal!.items.map(({ tool, input }) => ({ tool, input })) });
  return true;
}

/** A result read from outside steers the Job (`PlatformTool.steers`), even when the call then fails: the safe side. */
async function steer(app: PlatformApp, job: JobIdentity, tool: PlatformTool): Promise<void> {
  const kind = tool.steers;
  if (kind) await app.db.transaction((tx) => markSteered(tx, job.runId, kind));
}

/**
 * The conversation's setup card, once an item that makes or changes what runs (a table, an agent,
 * a tool, a trigger) is made: a spending or memory item, or a limit on one's own subscription, sets nothing up. What it needs of its person is new to them, so
 * the setup is in their Inbox again. Bookkeeping only, like the generated plugin: a failure never turns the write that
 * was made into a refusal.
 */
async function setupCard(app: PlatformApp, job: JobIdentity, tool: PlatformTool): Promise<void> {
  // A page works as soon as it is made; a skill sets nothing up.
  if ((!tool.creates && !tool.grant) || tool.spending || tool === PAGES_BUILD || tool === SKILLS_WRITE || tool === PLAN_LIMIT) return;
  await showSetup(app, job);
}

/** The conversation's setup card, added once, and its setup in its person's Inbox again. */
async function showSetup(app: PlatformApp, job: JobIdentity): Promise<void> {
  await addSetupCard(app, job)
    .then(() => setupAsksAgain(app.db, job.runId))
    .catch((e: unknown) => logError("setup card not added", e, { ref: job.runId }));
  app.engine.attentionChanged(job.workspaceId, job.ownerId);
}

type Outcome = {
  $item: number;
  tool: string;
  outcome: "made" | "made before" | "being made" | "refused" | "refused before" | "interrupted" | "not made";
  id?: string;
  error?: string;
};

/**
 * `proposal_apply`: the unused items of an approved proposal of the Job, in order, each through
 * `callPlatformTool` as that very item, references replaced by what their items created. Stops at
 * the first refusal; nothing is undone (some items reach the network), and a later call goes on
 * from the first item not made.
 */
export function applyProposal(app: PlatformApp, job: JobIdentity, proposalId: string): Promise<ToolResult> {
  return traces.startActiveSpan("platform.proposal_apply", { attributes: { "dispand.job.id": job.runId } }, async (span): Promise<ToolResult> => {
    let result = "refused";
    try {
      await closeJobCutItems(app.db, job.runId);
      const first = await approvedItems(app.db, job, proposalId);
      if (typeof first === "string") return { ok: false, error: first };
      // Only once it names a proposal of the Job's: never an id the agent made up.
      span.setAttribute("dispand.proposal.id", proposalId);
      const outcomes: Outcome[] = [];
      let stopped: string | null = null;
      for (let index = 0; index < first.length && stopped === null; index++) {
        // Read again for each item: an item made meanwhile, and what each made.
        const items = await approvedItems(app.db, job, proposalId);
        if (typeof items === "string") return { ok: false, error: items };
        const item = items[index]!;
        // Taken by a call still running (another apply, or a direct call): what comes after it waits for its outcome.
        if (item.pending) {
          outcomes.push({ $item: index, tool: item.tool, outcome: "being made" });
          stopped = `Item ${index + 1} (${item.tool}) is being made by another call`;
          continue;
        }
        if (item.usedAt !== undefined) {
          outcomes.push({
            $item: index,
            tool: item.tool,
            outcome: item.interrupted ? "interrupted" : item.failed ? "refused before" : "made before",
            ...(item.createdId ? { id: item.createdId } : {}),
          });
          continue;
        }
        const input = resolveRefs(items, item.input);
        const done =
          input === null
            ? { ok: false as const, error: "It names an item that created nothing, so it can't be made: propose it again with real ids" }
            : await callPlatformTool(app, job, item.tool, input, { proposalId, index });
        if (!done.ok) {
          outcomes.push({ $item: index, tool: item.tool, outcome: "refused", error: done.error });
          stopped = `Item ${index + 1} (${item.tool}) was refused: ${done.error}`;
          continue;
        }
        const id = ALL_TOOLS.find((t) => t.name === item.tool)?.creates?.id(done.output);
        outcomes.push({
          $item: index,
          tool: item.tool,
          outcome: "made",
          ...(id ? { id } : {}),
        });
      }
      for (const [index, item] of first.entries()) if (index >= outcomes.length) outcomes.push({ $item: index, tool: item.tool, outcome: "not made" });
      const made = outcomes.filter((o) => o.outcome === "made" || o.outcome === "made before").length;
      const refusedBefore = outcomes.filter((o) => o.outcome === "refused before").map((o) => o.$item + 1);
      const interrupted = outcomes.filter((o) => o.outcome === "interrupted").map((o) => o.$item + 1);
      // Said however the apply ends: only the agent can find out whether it was made.
      const check = interrupted.length
        ? ` But item${interrupted.length > 1 ? "s" : ""} ${interrupted.join(", ")} ${interrupted.length > 1 ? "were" : "was"} cut short by a restart of Dispand and may have been made: check, then say what you found of each with setup_steps (settle, its $item as item). One you settle as not made is made by the next proposal_apply.`
        : "";
      result = stopped ? "stopped" : refusedBefore.length || check ? "partial" : "done";
      span.setAttributes({ "dispand.proposal.items": first.length, "dispand.proposal.made": made });
      if (stopped) {
        recordError(span, "stopped");
        emitLog("platform", "info", "proposal apply stopped", {
          "dispand.proposal.id": proposalId,
          "dispand.proposal.items": first.length,
          "dispand.proposal.made": made,
        });
      }
      return {
        ok: true,
        output: {
          items: outcomes,
          next: `${
            stopped
              ? `${stopped}. The items after it weren't made. Tell the owner which were made and why it stopped; once the cause is fixed, call proposal_apply again to go on from the first item not made, or propose again what is left.`
              : refusedBefore.length
                ? `Every other item is made, but item${refusedBefore.length > 1 ? "s" : ""} ${refusedBefore.join(", ")} ${refusedBefore.length > 1 ? "were" : "was"} refused before and can't be made again: tell the owner, and propose again what is left.`
                : check
                  ? "Every other item is made."
                  : "Every item is made."
          }${check}`,
          // What the conversation's setup still needs, as the card in the chat shows it: the done rule reads it.
          setup: await readSetup(app, job).catch((e: unknown) => {
            logError("setup readiness not read", e, { ref: job.runId });
            return null;
          }),
        },
      };
    } finally {
      span.setAttribute("dispand.result", result);
      counts.counter("dispand.proposals.applied").add(1, { "dispand.result": result });
      span.end();
    }
  });
}
