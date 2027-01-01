import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isTable } from "drizzle-orm";
import ts from "@typescript/typescript6";
import { expect, test } from "vitest";
import * as schema from "../db/schema.ts";
import { match, optional, owner, parse, shape, statement, statementOf, type Step, where } from "../test-support-source.ts";

// A run's data is its workspace's, whoever started the run: a member's Job never finds a row by
// the run's person (`run.ownerId`), or it would see the person's rows of another workspace and
// miss the other members' rows of its own. Every read of a run's person, and every join that
// matches two rows by their person, is listed here and says why it stays:
// - identity: who the run acts as (its scope, its token, what an audit row names, the sender of
//   its chat messages and their held files);
// - copy: the person written on a row the run makes, never read back to find rows;
// - caller: a procedure called for the Job runs as its person (`signedIn`) until procedures take
//   the workspace instead;
// A new site fails until it is listed, so whoever adds it decides. The sources are read as code
// (`test-support-source.ts`), not lines: what the former line regexes matched is found as runs of
// tokens, whatever the formatting, and each site is its whole statement, compared by shape.

const SRC = join(import.meta.dirname, "..");
const TABLES = Object.values(schema).flatMap((t) => (isTable(t) ? [Object.keys(schema).find((k) => schema[k as keyof typeof schema] === t)!] : []));
/** A name as the former regex's word took it: `\b` lets `#run` and `$run` in, and `rerun` out. */
const word = (re: RegExp) => (token: ts.Node) => (ts.isIdentifier(token) || ts.isPrivateIdentifier(token)) && re.test(token.text);
/** `ownerId` read off a holder the regex names: `run.ownerId`, `run!.ownerId`, `run?.ownerId`, `context.job.ownerId`. */
const ownerOf = (holder: RegExp): Step[] => [word(holder), optional("!"), [".", "?."], word(/^ownerId\b/)];
// The person of a run or a Job, or of a row copied from it, read off the object that holds it.
const READ = ownerOf(/\b(?:run|job|runRow)$/);
const COPIED = ownerOf(/\b(?:step|q|chat|asking|row)$/);
// Two rows matched by their person: `eq(agents.ownerId, runs.ownerId)` (`neq(` too), with the trailing comma formatting adds.
const TABLE = (token: ts.Node) => TABLES.includes(token.getText());
const JOIN: Step[] = [word(/eq$/), "(", (t) => /^\w+$/.test(t.getText()), ".", "ownerId", ",", TABLE, ".", "ownerId", optional(","), ")"];
// Where the copied rows (steps, questions, chat steps) are run code.
const RUN_CODE = /^(?:engine|platform|cloud|jobs|memory|skills)\//;

/** The reads and joins in `source` (of `file`), as the former regexes matched them: each its first token. */
function candidates(file: string, source: ts.SourceFile): ts.Node[] {
  return [...match(source, READ), ...match(source, JOIN), ...(RUN_CODE.test(file) ? match(source, COPIED) : [])].map(([first]) => first!);
}

type Kind = "identity" | "copy" | "caller";
/** [file, the function its statement is in (`owner`'s path), the statement, how many such statements there, why it stays]. */
const ALLOWED: [string, string, string, number, Kind][] = [
  // A limit on an item since deleted leaves the run to its own person: whether the reader is that person.
  ["access/limits.ts", "limitsOpen", "return heldBy(db, run, workspaces, open, sql`(${run.ownerId} = ${person}) is not true`);", 1, "identity"],
  // A decider's Job works for the Job's person alone: whether that person is still the one its consults work for.
  [
    "engine/check-decider.ts",
    "decisionOffer",
    "if (!run?.ownerId || (await addresseeOf(db, runId, { consult: true })) !== run.ownerId) return null;",
    1,
    "identity",
  ],
  // An account whose name a Job's answer shows limits the Job if its person may use it (`accessible`): who the Job acts as.
  [
    "access/limit-writes.ts",
    "limitUsed",
    'const shown = await tx .select({ id: tools.id, name: tools.name, catalogId: tools.catalogId }) .from(tools) .where( and( eq(tools.workspaceId, job.workspaceId), restricted("account"), accessible("account", { db: tx, ownerId: job.ownerId, job: { runId: job.runId } }, "view"), sql`${tools.name} in ${strings([...answer])}`, ), );',
    1,
    "identity",
  ],
  // Who an agent's change is by: the run's person, whose answer it is.
  [
    "agents/remember.ts",
    "byItsPerson",
    'const byItsPerson = (run: typeof runs.$inferSelect) => ({ workspaceId: run.workspaceId, ownerId: run.ownerId, actor: { type: "user" as const, userId: run.ownerId! }, });',
    1,
    "identity",
  ],
  // Whether the run's person may change Stem now, before offering them Always on it.
  [
    "agents/remember.ts",
    "mayChangeFor",
    "const mayChangeFor = async (db: Db | Tx, run: { agentId: string | null; workspaceId: string; ownerId: string | null }) => !run.agentId || !run.ownerId || !(await stemChange(db, run.workspaceId, run.ownerId, run.agentId));",
    1,
    "identity",
  ],
  // Whether the run's person manages the workspace now, for a table only managers open.
  [
    "data/table-access.ts",
    "openToRun",
    'const open = await opened(db, { type: "user", userId: run.ownerId ?? "", workspaceId: run.workspaceId }, asMarked(marked));',
    1,
    "identity",
  ],
  // Which run ids a Job is given: those it may read.
  [
    "memory/tools.ts",
    "answer",
    'const readable = await readableIds({ db, job, ownerId: job.ownerId }, [entry.author.type === "agent" ? entry.author.runId : null]);',
    1,
    "caller",
  ],
  // Which agent an item a restart cut made: one its Job's person owns, never another's of the same name.
  [
    "platform/proposals.ts",
    "couldHaveMade",
    "const at = and( eq(agents.id, id), eq(agents.workspaceId, job.workspaceId), eq(agents.ownerId, job.ownerId), eq(agents.name, name), gt(agents.createdAt, proposedAt), );",
    1,
    "identity",
  ],
  // A run's own person, told apart from a manager who reads it.
  [
    "workflows/procedures.ts",
    "access",
    'return { workspaceId: place.workspaceId, managersOnly: run.managersOnly, canManage: run.ownerId === context.ownerId, canStop: await mayStopRun(context.db, { id: context.ownerId, manages: others }, run.id), canContinueWait: await mayContinueWait(context.db, { id: context.ownerId, manages: others }, run.id), takesContext: open, canAddContext: !context.job && run.ownerId === context.ownerId && open, onSubscription: open && (run.ownerId === context.ownerId || others) && (await onOwnSubscription(context.db, run)), unreadContext: run.finishedAt && run.source === "agent" && run.conversationId === null && !context.job ? await unreadContext(context.db, run.id, context.ownerId) : [], startedBy: starter?.name ?? null, acknowledged: may && failure?.at ? { at: failure.at, by: failure.by } : null, canAcknowledge: may && !!failure?.open, rerun: await rerunLinks(context, run, may), conversation: await sharingOf(context.db, run, context.ownerId), ...(consultPlan ? { consultPlan } : {}), ...(waitsForRunner === null ? {} : { waitsForRunner }), ...(narrowed ? { narrowed } : {}), };',
    1,
    "caller",
  ],
  // Which parts of an uploaded archive are of one upload: a person's, into one workspace. No run is in it.
  [
    "imports/staged.ts",
    "sweepImports",
    "const waits = db .select({ id: later.id }) .from(later) .where(and(eq(later.workspaceId, importParts.workspaceId), eq(later.ownerId, importParts.ownerId), sql`${later.createdAt} >= ${since}`));",
    1,
    "identity",
  ],
  // The run's own person continues it past their own plan limit: nobody else may.
  ["engine/budget-holds.ts", "BudgetHolds.continuePastPlanLimit", "if (!run || run.ownerId !== userId || !byHand(run)) return null;", 1, "caller"],
  // Context is added to a Job by its own person alone (`runs.addContext`).
  ["engine/engine.ts", "Engine.addContext", "if (run?.ownerId !== userId || !takesContext(run)) return null;", 1, "identity"],
  // Whether a Job runs on its person's own subscription: its steps placed on their enrollment, never a lookup of their rows.
  ["jobs/context.ts", "onOwnSubscription", "if (!run.ownerId) return false;", 1, "identity"],
  [
    "jobs/context.ts",
    "onOwnSubscription",
    "const [own] = await db .select({ id: stepRuns.id }) .from(stepRuns) .where(and(eq(stepRuns.runId, run.id), sql`${stepRuns.placement}->>'kind' = 'personal'`, sql`${stepRuns.placement}->>'actorId' = ${run.ownerId}`)) .limit(1);",
    1,
    "identity",
  ],
  // The name of the run's person, on its page.
  [
    "workflows/procedures.ts",
    "access",
    "const [starter] = run.ownerId && run.ownerId !== context.ownerId ? await context.db .select({ name: user.name }) .from(user) .where(and(eq(user.id, run.ownerId), hasRole(context.db, run.ownerId, place.workspaceId))) : [];",
    1,
    "identity",
  ],
  // Told to the person who writes there alone.
  [
    "workflows/procedures.ts",
    "moved",
    "const moved = signedInProcedure .input(runInput) .handler(({ input, context }) => inReadableRun(context, input.runId, async (run) => run.ownerId === context.ownerId && !context.job ? movedOf(context.db, run, await definitionOf(context.db, run)) : null, ), );",
    1,
    "caller",
  ],
  // What a conversation read of its person's others: told to that person alone.
  ["workflows/procedures.ts", "getRun", "const theirs = run.conversationId === run.id && run.ownerId === context.ownerId && !context.job;", 1, "caller"],
  [
    "workflows/procedures.ts",
    "agentUpdated",
    "const agentUpdated = signedInProcedure .input(runInput) .handler(({ input, context }) => inReadableRun(context, input.runId, async (run) => run.ownerId === context.ownerId && !context.job ? updatedIn(context.db, run, await definitionOf(context.db, run)) : null, ), );",
    1,
    "caller",
  ],
  // Who the agent's new table came from.
  [
    "platform/rights.ts",
    "joinCreatedTable",
    'const by = { workspaceId: job.workspaceId, ownerId: job.ownerId, actor: { type: "job" as const, runId: job.runId }, jobId: job.runId };',
    1,
    "identity",
  ],
  // Who the approved skill's audit rows name.
  [
    "skills/proposed.ts",
    "writeSkill",
    'const by = { workspaceId: job.workspaceId, ownerId: job.ownerId, actor: { type: "job" as const, runId: job.runId }, jobId: job.runId };',
    1,
    "identity",
  ],
  // A skill an agent writes after using a restricted item starts Private to the Job's person, who its Job acts as; a Job with no
  // person writes none, and an agent's skill goes Private only if the agent is that person's alone.
  [
    "skills/proposed.ts",
    "writeSkill",
    "await tx.insert(skillPackages).values({ id: packageId, ownerId: job.ownerId || approved.by, workspaceId: job.workspaceId, name: given.name, description: given.description, access, });",
    1,
    "copy",
  ],
  ["skills/proposed.ts", "createProblem", "if (!job.ownerId) return NO_PERSON;", 1, "identity"],
  [
    "skills/proposed.ts",
    "theirsAlone",
    "const [agent] = await db .select({ id: agents.id }) .from(agents) .where(and(eq(agents.id, job.agentId), ownersAloneAt(agents.access), eq(agents.ownerId, job.ownerId)));",
    1,
    "identity",
  ],
  // Which skill a Job reads or proposes to change: one its person may open, or change, a private one only in their own conversation (`accessible`).
  [
    "skills/proposed.ts",
    "ownSkill",
    'const query = db .select() .from(skillPackages) .where( and( eq(skillPackages.workspaceId, job.workspaceId), eq(skillPackages.name, name), accessible("skill", { db, ownerId: job.ownerId, job: { runId: job.runId } }, level), ), );',
    1,
    "identity",
  ],
  // A skill invoked in a conversation: one the conversation's person may open, who the run acts as.
  [
    "assistant/invoke.ts",
    "invokedAccess",
    'const [open] = await tx .select({ id: skillPackages.id }) .from(skillPackages) .where(and(eq(skillPackages.id, packageId), accessible("skill", { db: tx, ownerId: run?.ownerId ?? "", job }, "view")));',
    1,
    "identity",
  ],
  // A Private workflow's run limits itself only by the restricted skills its person may open: who the run is for.
  ["access/limit-writes.ts", "limitWorkflowRun", 'const theirs = accessible("skill", { db: tx, ownerId: run?.ownerId ?? "" }, "view");', 1, "identity"],
  // Which private triggers a Job reads: its person's, in their own conversation.
  [
    "triggers/access.ts",
    "jobReader",
    "export const jobReader = (db: Db, job: { runId: string; ownerId: string }): TriggerReader => ({ db, ownerId: job.ownerId, job });",
    1,
    "caller",
  ],
  // Whether a Job may still change its agent's tables: while it may open the agent, read under its lock.
  // Whose own agent a Private workflow's step runs: the person its run is for, as its start kept it (`limitWorkflowRun`).
  [
    "engine/session-harness.ts",
    "workflowAgent",
    'const workflowAgent = (db: Db | Tx, run: Pick<RunRow, "id" | "workflowId" | "ownerId" | "privateStart">) => run.workflowId && run.ownerId && run.privateStart ? or( everyone("agent"), and( eq(agents.ownerId, run.ownerId), exists( db .select({ id: runLimits.runId }) .from(runLimits) .where(and(eq(runLimits.runId, run.id), eq(runLimits.itemType, "agent"), eq(runLimits.itemId, agents.id))), ), exists( db .select({ id: workflows.id }) .from(workflows) .where(and(eq(workflows.id, run.workflowId), ownersAloneAt(workflows.access))), ), ), ) : everyone("agent");',
    1,
    "identity",
  ],
  ["platform/rights.ts", "joinCreatedTable", "const reader = runReader(tx, { id: opening?.conversationId ?? job.runId, ownerId: job.ownerId });", 1, "caller"],
  // Whether a Job may still open its own agent, as its conversation's person may: never whose runs.
  ["triggers/access.ts", "opensOwnAgent", "const reader = runReader(db, { id: run?.conversationId ?? job.runId, ownerId: job.ownerId });", 1, "caller"],
  // Whether a Job reads its agent's memory: while it may still open that agent (`opensOwnAgent`).
  [
    "memory/read.ts",
    "memoryForJob",
    'const where: { where: MemoryScope; label: string; table?: TableMark }[] = [ { where: { scope: "workspace" }, label: "Workspace" }, ...((await opensOwnAgent(db, { runId: run.id, ownerId: run.ownerId }, run.agentId)) ? [{ where: { scope: "agent" as const, agentId: run.agentId }, label: "This agent" }] : []), ];',
    1,
    "caller",
  ],
  // Which private agents a run's Job, or its person, may open now: never whose runs.
  [
    "triggers/access.ts",
    "runReader",
    'export const runReader = (db: Db | Tx, run: { id: string; ownerId: string | null }): TriggerReader => ({ db, ownerId: run.ownerId ?? "", job: { runId: run.id }, });',
    1,
    "caller",
  ],
  // The person a proposal goes to: what it shows is counted among what they may read.
  // A page an agent built is the person's whose Job built it: written on the page, never read back to find rows.
  [
    "pages/build.ts",
    "buildPageTool",
    "return { ok: true, output: await buildPage(tx, { workspaceId, title, code: found.code, powers, agentId, approvedBy, ownerId: job.ownerId }) };",
    1,
    "copy",
  ],
  // A Job's page change is checked as its person, with whoever approved it (`accessible`): who the Job acts as.
  ["pages/build.ts", "changePage", "const now = await holdPage(tx, workspaceId, pageId, { db: tx, ownerId: job.ownerId, job, approvedBy });", 1, "identity"],
  ["platform/tools.ts", "deletedTriggerBudget", "const person = job.ownerId;", 1, "identity"],
  ["platform/tools.ts", "deletedAgentHolds", "const person = job.ownerId;", 1, "identity"],
  // Whose a schedule is, off the schedule's own row (not a run's): named on its card, and compared with whom the proposal asks.
  [
    "platform/tools.ts",
    "runsOnShown",
    "const owner = row.ownerId && row.name && (await authorize(app.db, row.ownerId, row.organizationId, job.workspaceId)) ? row.name : null;",
    1,
    "identity",
  ],
  [
    "platform/tools.ts",
    "runsOnShown",
    "if (ownerAlone({ takeOver, workspaceKey }, owner) && row.ownerId !== (await addresseeOf(app.db, job.runId))) return `only ${owner} may take this trigger off the workspace's model key, for their own subscription, by approving it themselves. With takeOver: true it becomes the approver's instead, on their subscription.`;",
    1,
    "identity",
  ],
  // Whose subscription a limit is on: the Job's own person's, asked in their private conversation, and only their approval applies it.
  ["platform/plan-limit.ts", "shown", "const person = job.ownerId;", 1, "identity"],
  ["platform/plan-limit.ts", "applied", "const subscriber = by === job.ownerId ? by : null;", 1, "identity"],
  ["platform/token.ts", "jobOfToken", "if (!run?.agentId || !run.tokenHash || !run.ownerId) return null;", 1, "identity"],
  ["platform/cloud.ts", "jobOfSession", "return row?.agentId && row.ownerId ? { ...row, ownerId: row.ownerId, agentId: row.agentId } : null;", 1, "identity"],
  // Whom a helper's Audit row names: the run's person, as every row of its Job.
  ["engine/helpers.ts", "whose", "return { ownerId: run?.ownerId ?? null, trigger };", 1, "identity"],
  [
    "engine/tooling.ts",
    "sessionTooling",
    "return { ...tooling, jobId: run.id, jobOwnerId: run.ownerId, ...(filesOwnerId ? { filesOwnerId } : {}) };",
    1,
    "copy",
  ],
  [
    "engine/tooling.ts",
    "sessionTooling",
    'const filesOwnerId = run.ownerId ?? (await db.select({ ownerId: agents.ownerId }).from(agents).where(eq(agents.id, agentId)))[0]?.ownerId ?? (await db.select({ userId: organizationMembers.userId }).from(organizationMembers).innerJoin(workspaces, eq(workspaces.organizationId, organizationMembers.organizationId)).where(and(eq(workspaces.id, run.workspaceId), eq(organizationMembers.role, "owner"))))[0]?.userId;',
    1,
    "copy",
  ],
  [
    "engine/step-lifecycle.ts",
    "reopen",
    'if (job) await recordAudit(tx, { ownerId: run.ownerId, actor: run.ownerId ? { type: "user", userId: run.ownerId } : { type: "job", runId: run.id }, agentId: run.agentId, jobId: run.id, action: "job.reopened", resource: { type: "job", id: run.id } });',
    1,
    "identity",
  ],
  ["engine/addressee.ts", "addresseeOf", "if (run.ownerId && (await admits(run.ownerId))) return run.ownerId;", 1, "identity"],
  // Whether the person the asking Job works for may still be told what a managers' record says.
  [
    "engine/consults.ts",
    "deliveryProblem",
    'if (q.answeredBy?.type === "agent" && (await isManagersOnly(db, q.answeredBy.runId)) && !(await manages(db, run.workspaceId, run.ownerId))) return MANAGERS_ONLY;',
    1,
    "identity",
  ],
  [
    "engine/managers-mark.ts",
    "markManagersOnly",
    'await recordAudit(tx, { ownerId: run.ownerId, actor: { type: "job", runId }, agentId: run.agentId, jobId: runId, action: "job.managersOnly", resource: { type: "job", id: runId }, details: from, });',
    1,
    "identity",
  ],
  [
    "memory/tools.ts",
    "writeMemoryTool",
    'const done = typeof where === "string" ? await refuseWrite(input.scope, mode, where) : await writeMemory(app.db, { ownerId: job.ownerId, workspaceId: job.workspaceId, where, entry, author: authorOf(job, rights), mode });',
    1,
    "identity",
  ],
  [
    "memory/tools.ts",
    "removeMemoryTool",
    "if (await removeMemory(app.db, job.ownerId, job.workspaceId, where, input.path, authorOf(job, rights))) return { ok: true, output: { path: input.path, removed: true } };",
    1,
    "identity",
  ],
  // The generated plugin a draft is kept in, made for the Job's person as `recordInPlugin` makes it.
  [
    "plugins/drafts.ts",
    "draft",
    "const plugin = await generatedPlugin(tx, { ownerId: job.ownerId, workspaceId: context.access.workspaceId }, business);",
    1,
    "copy",
  ],
  [
    "platform/proposals.ts",
    "generatedPlugin",
    'await tx.insert(plugins).values({ id: newId("plugin"), ownerId: row.ownerId, workspaceId: row.workspaceId, name, description: `What approved proposals created for ${business}`, source: "generated", components: { skills: [], mcpServers: [], agents: [] } }).onConflictDoNothing();',
    1,
    "copy",
  ],
  [
    "engine/engine.ts",
    "Engine.runData",
    'const ran = await runDataStep(tx, { ownerId: run.ownerId, workspaceId: run.workspaceId, step: node, values, actor: { type: "step", runId: run.id, stepId: step.id } });',
    1,
    "copy",
  ],
  // A person downloading a Job's file: only a file of the Job's own person (a tool's raw result stays theirs).
  [
    "data/files.ts",
    "readAttachment",
    'const [row] = await db.select({ file: attachments }).from(attachments).leftJoin(runs, and(eq(runs.id, attachments.jobId), or(eq(runs.ownerId, attachments.ownerId), isNull(runs.ownerId)))).where(and(eq(attachments.id, id), role === "reader" ? ofTable : or(ofTable, and(eq(attachments.ownerId, userId), isNull(attachments.jobId)), and(isNull(attachments.tableId), readableRun({ db, ownerId: userId }), or(eq(runs.ownerId, userId), inUserMessage)))));',
    1,
    "caller",
  ],
  [
    "platform/tools.ts",
    "PLUGIN_DECIDE.run",
    "const context = { ...app, job, actorId: job.ownerId, access: { workspaceId: job.workspaceId }, headers: new Headers(), resHeaders: new Headers() };",
    1,
    "caller",
  ],
  ["rpc/context.ts", "identify", 'annotate({ "dispand.owner.id": context.job.ownerId, "dispand.job.id": context.job.runId });', 1, "caller"],
  ["rpc/context.ts", "identify", "return { ownerId: context.job.ownerId, jobPlace: placed };", 1, "caller"],
  [
    "audit/tool-call.ts",
    "recordToolCall",
    'return recordAuditAfter(db, { workspaceId: tool.workspaceId, ownerId: job.ownerId, actor: { type: "job", runId: job.runId }, ...(job.agentId !== undefined ? { agentId: job.agentId } : {}), jobId: job.runId, action: "tool.call", resource: { type: "tool", id: tool.id }, result, details: { toolId: tool.id, toolName: tool.name, action, ...(reason ? { reason } : {}), ...(called ? { personAsked: called.asked ? ("yes" as const) : ("no" as const) } : {}), ...(called?.confirmation ? { confirmation: called.confirmation } : {}), ...(called?.ok && called.result.retargeted ? { outcome: "retargeted" } : {}), ...(called?.limited ? { limit: "allowed" as const } : {}), ...(outcome !== "not-approved" && "refusedBy" in outcome ? { limit: "refused" as const, rule: outcome.refusedBy } : {}) } });',
    1,
    "identity",
  ],
  // A settled call's Audit row is filed under the run's person, or a private account's own, as `recordUncertain`'s is.
  [
    "tools/effect-settling.ts",
    "recordSettled",
    'await recordAudit(tx, { workspaceId: row.workspaceId, ownerId: own?.id ?? run?.ownerId ?? null, actor: by.kind === "user" && by.id ? { type: "user", userId: by.id } : { type: "job", runId: row.runId }, agentId: run?.agentId ?? null, jobId: row.runId, action: "tool.settled", resource: { type: "tool", id: row.toolId }, details: { toolId: row.toolId, ...(tool ? { toolName: tool.name } : {}), action: row.action,  outcome: state === "notHappened" ? "not_happened" : state, answeredBy: by.kind, ...(row.ownUserId ? { scope: "person" } : {}), }, });',
    1,
    "identity",
  ],
  // A question about a call whose answer was lost is written to its first hop, or else to the run's person: never read back to find rows.
  [
    "tools/effect-settling.ts",
    "askAboutEffect",
    'const [q] = await tx .insert(questions) .values({ id: newId("q"), ownerId: hop.addresseeId ?? run?.ownerId ?? null, addresseeId: hop.addresseeId, runId: row.runId, placement: "notifications", kind: "question", ...(row.stepRunId ? { stepRunId: row.stepRunId } : { apart: true }), route: hop.route, answerBy: hop.route ? answerBy(hop.route.hop) : null, payload: { kind: "choice", questions: [{ question, header: "Outcome unknown", options, multiSelect: false }] }, about: { tool: name, toolId: row.toolId, action: row.action, description: "" }, status: "pending", }) .returning();',
    1,
    "copy",
  ],
  // The Audit row of a run whose content retention removed is filed under the run's person, as its own rows are.
  [
    "retention/runs.ts",
    "removeRunContent",
    'await recordAudit(tx, { workspaceId: run.workspaceId, jobId: runId, ownerId: run.ownerId, actor: { type: "scheduler" }, agentId: null, action: "workspace.contentRemoved", resource: { type: "job", id: runId } });',
    1,
    "identity",
  ],
  // The Audit row of a push a Job staged names the Job's person, as the Job's own rows do.
  [
    "git/push.ts",
    "stage",
    'await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: { type: "job", runId: job.runId }, agentId: run.agentId, jobId: job.runId, action: "tool.pushStaged", resource: { type: "tool", id: grant.toolId }, details: { stagedPushId: id, ...(had ? { replacedPushId: had.id } : {}), commits: staged.summary.commitCount, files: staged.summary.fileCount, ...(staged.summary.replaces ? { replacesCommits: staged.summary.replaces.commits } : {}), ...(command.ref === tips.head ? { defaultBranch: true } : {}), }, });',
    1,
    "identity",
  ],
  // The Audit row of a poll item a failed Job hands back names the Job's person, as the Job's own rows do.
  [
    "engine/poll-retry.ts",
    "retryPollItem",
    'await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: { type: "job", runId: run.id }, jobId: run.id, action: "poll.itemRetried", resource: { type: "trigger", id: triggerId }, details: { triggerId, ...recordedPrivate(trigger), jobs: jobs!.n } });',
    1,
    "identity",
  ],
  [
    "engine/consulting.ts",
    "consultEnded",
    'await recordAudit(tx, { ownerId: q.ownerId, actor: { type: "job", runId: by?.type === "agent" ? by.runId : q.runId }, jobId: q.runId, action: "consult.ended", resource: { type: "consult", id: q.id }, result: outcome === "answered" ? "ok" : outcome === "refused" ? "refused" : "failed", details: { ...(await consultedAgent(tx, q)), ...(q.consultRunId ? { consultedJobId: q.consultRunId } : {}), outcome } });',
    1,
    "identity",
  ],
  // A personal step's move to its subscriber's new enrollment: its Audit row.
  [
    "engine/re-enroll.ts",
    "moveStep",
    'if (run) await recordAudit(tx, { workspaceId: step.workspaceId, ownerId: run.ownerId, actor: "runnerId" in which ? { type: "job", runId: step.runId } : { type: "user", userId: which.userId }, agentId: run.agentId, jobId: step.runId, action: "job.subscriptionMoved", resource: { type: "job", id: step.runId }, details: { enrollmentId: to.id, runnerId: step.runnerId }, });',
    1,
    "identity",
  ],
  [
    "engine/consulting.ts",
    "Consulting.recordAsk",
    'await recordAudit(tx, { ownerId: q.ownerId, actor: { type: "job", runId: q.runId }, jobId: q.runId, action: "question.refused", resource: { type: "question", id: q.id }, result: "refused", details: { reason: "escalation_disabled" } });',
    1,
    "identity",
  ],
  [
    "engine/consulting.ts",
    "Consulting.openConsult",
    'runId = await this.host.createJob(tx, { ownerId: q.ownerId, agentId: consultedId, cause: { kind: "consult", questionId: q.id, jobId: q.runId, depth: (asker!.cause?.depth ?? 0) + 1 }, firing: { type: "consult", questionId: q.id, outputs: consultOutputs({ question: q.payload.question, askingAgent }), ...(q.decides ? { decides: true as const } : {}) }, rootId: asker!.rootId!, startedBy: q.runId });',
    1,
    "identity",
  ],
  // The run's person, read when a message (decision: assistant and tool messages keep it), a root or an audit row needs it; steps keep no copy.
  ["engine/step-rows.ts", "personOf", "return run?.ownerId ?? null;", 1, "identity"],
  // A run that failed by itself, or whose setup has a step done, wakes its own person's streams (`jobs/failures.ts`), never looks up their rows.
  ["engine/engine.ts", "Engine.tellPerson", "if (row?.ownerId) this.attentionChanged(row.workspaceId, row.ownerId);", 1, "identity"],
  // So does a change of their conversation's setup (`platform/setup-inbox.ts`).
  ["platform/call.ts", "showSetup", "app.engine.attentionChanged(job.workspaceId, job.ownerId);", 1, "identity"],
  ["platform/setup-steps.ts", "askSteps", "app.engine.attentionChanged(job.workspaceId, job.ownerId);", 2, "identity"],
  // A manager's step of a conversation (`platform/manager-steps.ts`): its Job's identity, whose person sends it and is woken once it is made.
  [
    "platform/manager-steps.ts",
    "jobOf",
    "return run?.ownerId && run.agentId ? { runId, ownerId: run.ownerId, workspaceId: run.workspaceId, agentId: run.agentId } : null;",
    1,
    "identity",
  ],
  ["platform/manager-steps.ts", "sendManagerStep", 'if (!job || job.ownerId !== by) return say("tools.managerStep.notFound");', 1, "identity"],
  ["platform/manager-steps.ts", "sendManagerStep", "app.engine.attentionChanged(job.workspaceId, job.ownerId);", 1, "identity"],
  [
    "platform/manager-steps.ts",
    "applyManagerStep",
    'if (done) await recordAudit(tx, { workspaceId: job.workspaceId, ownerId: job.ownerId, actor: { type: "job", runId: job.runId }, jobId: job.runId, action: "conversation.stepTicked", resource: { type: "job", id: job.runId }, details: { setupStepId: found.stepId, elementKind: "manager" }, });',
    1,
    "identity",
  ],
  ["platform/manager-steps.ts", "applyManagerStep", "app.engine.attentionChanged(job.workspaceId, job.ownerId);", 1, "identity"],
  [
    "platform/manager-steps.ts",
    "applyManagerStep",
    'await app.engine .wakeChat(job.runId, { kind: "event", event: "steps-changed" }, job.ownerId) .catch((error: unknown) => logError("setup wake failed", error, { ref: job.runId }));',
    1,
    "identity",
  ],
  [
    "platform/setup-steps.ts",
    "askSteps",
    "const refused = await sendManagerStep(app, { runId: job.runId, stepId: send.stepId, to: to[0]!.userId, by: job.ownerId });",
    1,
    "identity",
  ],
  ["engine/step-lifecycle.ts", "reopen", 'const failedFor = run.status === "failed" ? run.ownerId : null;', 1, "identity"],
  // Whether the caller is the run's person, who may acknowledge its failure, and the Audit row that names it.
  [
    "jobs/failures.ts",
    "mayAcknowledge",
    'export const mayAcknowledge = async (db: Db | Tx, workspaceId: string, run: { ownerId: string | null; source: string }, userId: string, role: Access["role"]) => run.ownerId === userId || (run.source !== "workflow" && (await can(db, workspaceId, userId, "budgets", role)));',
    1,
    "identity",
  ],
  [
    "jobs/failures.ts",
    "acknowledgeFailure",
    'for (const { id, agentId } of seen) await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: { type: "user", userId: reader.ownerId }, agentId, jobId: id, action: "job.failureAcknowledged", resource: { type: "job", id } });',
    1,
    "identity",
  ],
  // An agent's own check (`check_now`), audited as it is recorded: the row names the Job's person, as its other rows do.
  [
    "engine/runner-check.ts",
    "RunnerChecks.checkNow",
    'await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: { type: "job", runId }, agentId: run.agentId, jobId: runId, action: "job.checkNow", resource: { type: "job", id: runId }, details: { runnerId: step.runnerId }, });',
    1,
    "identity",
  ],
  // A check's end of tries decided (accepted without proof, more tries, run again): the Audit row names the Job's person.
  [
    "engine/check-tries.ts",
    "settleTries",
    'if (action[picked]) await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: { type: "user", userId: by.userId }, agentId: run.agentId, jobId: q.runId, action: action[picked], resource: { type: "job", id: q.runId }, details: { questionId: q.id }, });',
    1,
    "identity",
  ],
  // A check sent back by its decider (`sendBack`): the Audit row names the Job's person, as a person's more tries do.
  [
    "engine/check-tries.ts",
    "sendBack",
    'await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: { type: "job", runId: by.runId }, jobId: q.runId, action: "job.checkSentBack", resource: { type: "job", id: q.runId }, details: { questionId: q.id }, });',
    1,
    "identity",
  ],
  // A failed Job run again is its person's, and seeing to its failure tells their streams: the new Job copies its person.
  ["jobs/rerun.ts", "rerunJob", "const ownerId = run.ownerId;", 1, "copy"],
  ["jobs/procedures.ts", "rerun", "if (started?.acknowledged && run.ownerId) context.engine.attentionChanged(run.workspaceId, run.ownerId);", 1, "identity"],
  // An Inbox item is one person's failures from one source, in the run's own workspace: whose item it is, as Needs you is each person's.
  [
    "jobs/failures.ts",
    "acknowledgeFailure",
    "const which = (run: NonNullable<Awaited<ReturnType<typeof read>>>) => and( eq(runs.workspaceId, run.workspaceId), readableRun(reader), unacknowledgedFailure(), earlier ? and( eq(failureSource, run.from), run.ownerId ? eq(runs.ownerId, run.ownerId) : isNull(runs.ownerId), run.finishedAt ? or(lt(runs.finishedAt, run.finishedAt), and(eq(runs.finishedAt, run.finishedAt), lte(runs.id, runId))) : eq(runs.id, runId), ) : eq(runs.id, runId), );",
    1,
    "identity",
  ],
  // A failed Job e-mailed to its person: whether another failure of the same source was mailed to them, never their rows (`notifications/email.ts`).
  [
    "notifications/email.ts",
    "failedUnmailed",
    "const failedUnmailed = not( exists( new QueryBuilder() .select({ one: sql`1` }) .from(emailFailureDeliveries) .innerJoin(mailedRun, eq(mailedRun.id, emailFailureDeliveries.runId)) .where( and( eq(emailFailureDeliveries.userId, notificationSettings.userId), or( and(eq(mailedRun.id, runs.id), gte(emailFailureDeliveries.sentAt, runs.finishedAt)), and( ne(mailedRun.id, runs.id), eq(mailedRun.ownerId, runs.ownerId), eq(mailedRun.workspaceId, runs.workspaceId), unacknowledgedFailure(mailedRun), eq(sourceOf(mailedRun), sourceOf()), ), ), ), ), ), );",
    1,
    "identity",
  ],
  // A failed Job pushed to its person: their devices are found by the run's person, who is told of it, never their rows (`push/sender.ts`).
  [
    "push/sender.ts",
    "failing",
    'const failing = and( notHeld(runs.workspaceId), unacknowledgedFailure(), gt(runs.finishedAt, pushSubscriptions.createdAt), pushes(pushSubscriptions.ownerId, "jobFailed"), not( exists( new QueryBuilder() .select({ one: sql`1` }) .from(pushFailureDeliveries) .innerJoin(pushedRun, eq(pushedRun.id, pushFailureDeliveries.runId)) .where( and( eq(pushFailureDeliveries.subscriptionId, pushSubscriptions.id), or( and(eq(pushedRun.id, runs.id), gte(pushFailureDeliveries.sentAt, runs.finishedAt)), and( ne(pushedRun.id, runs.id), eq(pushedRun.ownerId, runs.ownerId), eq(pushedRun.workspaceId, runs.workspaceId), unacknowledgedFailure(pushedRun), eq(sourceOf(pushedRun), sourceOf()), ), ), ), ), ), ), );',
    1,
    "identity",
  ],
  [
    "push/sender.ts",
    "pushTargets",
    'const failedFor = await db .selectDistinct({ organizationId: workspaces.organizationId, workspaceId: workspaces.id, userId: pushSubscriptions.ownerId }) .from(runs) .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId)) .innerJoin(pushSubscriptions, eq(pushSubscriptions.ownerId, runs.ownerId)) .leftJoin( pushFailureDeliveries, and( eq(pushFailureDeliveries.runId, runs.id), eq(pushFailureDeliveries.subscriptionId, pushSubscriptions.id), gte(pushFailureDeliveries.sentAt, runs.finishedAt), ), ) .where( and( notHeld(runs.workspaceId), eq(runs.status, "failed"), isNull(runs.failureAcknowledgedAt), gt(runs.finishedAt, pushSubscriptions.createdAt), isNull(pushFailureDeliveries.runId), pushes(pushSubscriptions.ownerId, "jobFailed"), ), );',
    1,
    "identity",
  ],
  [
    "push/sender.ts",
    "failedItems",
    "return db .select({ organizationId: workspaces.organizationId, workspaceId: workspaces.id, itemId: runs.id, agentName: jobAgentNameFor({ db, ownerId: pushSubscriptions.ownerId }), workflowName: workflowNameFor({ db, ownerId: pushSubscriptions.ownerId }), subscriptionId: pushSubscriptions.id, ownerId: pushSubscriptions.ownerId, endpoint: pushSubscriptions.endpoint, keys: pushSubscriptions.keys, language: pushSubscriptions.language, chosen: user.language, }) .from(runs) .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId)) .innerJoin(pushSubscriptions, eq(pushSubscriptions.ownerId, runs.ownerId)) .innerJoin(user, eq(user.id, pushSubscriptions.ownerId)) .leftJoin(agents, eq(agents.id, runs.agentId)) .leftJoin(workflows, eq(workflows.id, runs.workflowId)) .where(failing) .orderBy(desc(runs.finishedAt), desc(runs.id));",
    1,
    "identity",
  ],
  // A Job file handed to a plugin tool: its Audit row names the Job's person, as a `files_read` row does.
  [
    "platform/job-file-give.ts",
    "giveEntry",
    'return { ownerId: job.ownerId, actor: { type: "job", runId: job.runId }, agentId: job.agentId, jobId: job.runId, action: "platform.call", resource: file.tableId ? { type: "table", id: file.tableId } : { type: "job", id: job.runId }, result: "ok", details: { tool: "files_read", ...readFileDetails(undefined, { attachmentId: file.id, tableId: file.tableId, size: file.size }) }, };',
    1,
    "identity",
  ],
  // `files_save`: the person written on the message that hands its file over.
  [
    "platform/files-save.ts",
    "saveFile",
    'const [row] = await tx.insert(messages).values({ id: newId("msg"), ownerId: job.ownerId, runId: job.runId, stepRunId: step?.id ?? null, role: "tool", text: "files_save", files: [{ id: file.id, name: file.name, ...(file.image ? { image: true } : {}) }], result: ref, }).returning();',
    1,
    "copy",
  ],
  [
    "artifacts/show.ts",
    "showArtifact",
    'const [message] = await tx.insert(messages).values({ id: newId("msg"), ownerId: job.ownerId, runId: job.runId, stepRunId: step?.id ?? null, role: "tool", text: "artifact_show", result }).returning();',
    1,
    "copy",
  ],
  // `jobs_wait`: the Jobs it may wait for are those `jobs_show` may show, read again with its Job's rights when its wait is over.
  [
    "engine/conditions.ts",
    "readerOf",
    "return run?.ownerId && run.agentId ? { runId, ownerId: run.ownerId, workspaceId: run.workspaceId, agentId: run.agentId } : null;",
    1,
    "identity",
  ],
  // An event or a row wait: its source read with its Job's rights at each check, a trigger as open to that Job.
  [
    "engine/source-waits.ts",
    "readerOf",
    "return run?.ownerId && run.agentId ? { runId, ownerId: run.ownerId, workspaceId: run.workspaceId, agentId: run.agentId } : null;",
    1,
    "identity",
  ],
  // A workflow's wait step: its table read as its data steps read theirs, as the run's person (`openToRun`).
  [
    "engine/source-waits.ts",
    "opensSource",
    "return !!table && (await openToRun(db, { id: runId, ownerId: run.ownerId, workspaceId: run.workspaceId }, [tableId])).length > 0;",
    1,
    "identity",
  ],
  [
    "engine/source-waits.ts",
    "sourceTrigger",
    "const [trigger] = await db.select({ id: triggers.id, enabled: triggers.enabled, config: triggers.config }).from(triggers).where( and( eq(triggers.id, triggerId), eq(triggers.agentId, job.agentId), inArray(triggers.kind, [...ITEM_SOURCES]), openTrigger(runReader(db, { id: runId, ownerId: job.ownerId })), ), );",
    1,
    "identity",
  ],
  [
    "platform/jobs-wait.ts",
    "waitTool",
    'const seen = await app.db.select({ id: runs.id }).from(runs).where(and(inArray(runs.id, ids), eq(runs.source, "agent"), readableRun({ db: app.db, ownerId: job.ownerId, job })));',
    1,
    "identity",
  ],
  // `jobs_show`: what its Job may read is its person's Jobs (`readableRun`, the Job's own reader), and the person written on its message.
  [
    "jobs/show.ts",
    "showJob",
    'const [shown] = await tx.select({ id: runs.id }).from(runs).where(and(eq(runs.id, input.id), eq(runs.source, "agent"), readableRun({ db: tx, ownerId: job.ownerId, job })));',
    1,
    "identity",
  ],
  [
    "jobs/show.ts",
    "showJob",
    'const [message] = await tx.insert(messages).values({ id: newId("msg"), ownerId: job.ownerId, runId: job.runId, stepRunId: step?.id ?? null, role: "tool", text: "jobs_show", result }).returning();',
    1,
    "copy",
  ],
  // The setup card: the person written on its message.
  [
    "platform/readiness.ts",
    "addSetupCard",
    'const [message] = await tx.insert(messages).values({ id: newId("msg"), ownerId: job.ownerId, runId: job.runId, stepRunId: step?.id ?? null, role: "tool", text: "setup", result }).returning();',
    1,
    "copy",
  ],
  // The run's owner chooses its chat settings, checked again under the run lock.
  [
    "engine/chats.ts",
    "Chats.setChatSelection",
    'if (!run || run.ownerId !== actorId || run.contentRemovedAt) throw new EngineError("NOT_FOUND", message("workflows.runNotFound"));',
    1,
    "identity",
  ],
  // A model switch's line in the chat: the run's person owns its rows, as every message of the run.
  [
    "engine/chats.ts",
    "Chats.switchLine",
    'const [line] = await tx .insert(messages) .values({ id: newId("msg"), ownerId: run.ownerId, runId: run.id, stepRunId: step.id, role: "tool", text: "switch", result }) .returning();',
    1,
    "copy",
  ],
  [
    "engine/chats.ts",
    "Chats.chatInput",
    'await tx.update(runs).set({ rootId: await newRoot(tx, run!.ownerId, run!.workspaceId, "chat", runId) }).where(eq(runs.id, runId));',
    1,
    "copy",
  ],
  // A setup's wake: its Audit row names the run's person as the row's owner, as every Job row does.
  [
    "engine/chats.ts",
    "recordWake",
    'await recordAudit(tx, { workspaceId: run!.workspaceId, ownerId: run!.ownerId, actor: { type: "user", userId: wake.actorId }, agentId: run!.agentId, jobId: runId, action: "job.woken", resource: { type: "job", id: runId }, details: { ...ids, operation: event }, });',
    1,
    "identity",
  ],
  // A turn owed for a setup step: the run's person did it, so is the wake's actor.
  [
    "engine/chats.ts",
    "Chats.wakeOwed",
    'if (run?.ownerId) await this.wakeChat(runId, { kind: "event", event: "steps-changed" }, run.ownerId).catch((err: unknown) => logError("setup wake failed", err, { ref: runId }), );',
    1,
    "identity",
  ],
  // The conversations a runner's connection wakes: those of the person who saved a CLI on it, who is the wake's actor.
  [
    "platform/readiness.ts",
    "wakeSetupsOnRunner",
    'const candidates = await app.db .selectDistinct({ runId: runs.id, workspaceId: runs.workspaceId, ownerId: runs.ownerId, harnessId: harnesses.id, createdAt: harnesses.createdAt }) .from(harnesses) .innerJoin(runs, and(eq(runs.workspaceId, harnesses.workspaceId), eq(runs.ownerId, harnesses.ownerId), eq(runs.status, "running"))) .innerJoin(messages, and(eq(messages.runId, runs.id), eq(messages.role, "tool"), sql`${messages.result}->>\'kind\' = \'setup\'`)) .where(and(eq(harnesses.runnerId, runnerId), eq(harnesses.type, "cli"))) .orderBy(desc(harnesses.createdAt), asc(harnesses.id));',
    1,
    "identity",
  ],
  [
    "engine/chats.ts",
    "Chats.takeChatSlot",
    'if (job) await recordAudit(tx, { workspaceId: job.workspaceId, ownerId: job.ownerId, actor: { type: "job", runId: current.runId }, agentId: job.agentId, jobId: current.runId, resource: { type: "job", id: current.runId }, action: "job.queued", details: { harnessId: current.harnessId, harnessName: job.harnessName } });',
    1,
    "identity",
  ],
  [
    "engine/chats.ts",
    "Chats.interruptChat",
    'if (run.source === "agent") await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: run.ownerId ? { type: "user", userId: run.ownerId } : { type: "job", runId }, agentId: run.agentId, jobId: runId, action: "job.turnInterrupt", resource: { type: "job", id: runId }, details: { status: outcome } });',
    1,
    "identity",
  ],
  [
    "engine/question-flow.ts",
    "QuestionFlow.recordAnswer",
    'const actor: Exclude<EventActor, { type: "step" }> = by?.type === "agent" ? { type: "job", runId: by.runId } : by?.type === "user" ? { type: "user", userId: by.userId } : q.ownerId ? { type: "user", userId: q.ownerId } : { type: "job", runId: q.runId };',
    1,
    "identity",
  ],
  [
    "engine/session-resumes.ts",
    "SessionResumes.auditResume",
    'await recordAuditAfter(this.db, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: { type: "job", runId: step.runId }, agentId: run.agentId, jobId: step.runId, action: "job.started", resource: { type: "job", id: step.runId }, details: { status: "resumed", ...(harnessId ? { harnessId } : {}), ...(h ? { harnessName: h.name } : {}), ...(runnerId ? { runnerId } : {}), ...(runner ? { runnerName: runner.name } : {}) } });',
    1,
    "identity",
  ],
  // A Job held at a budget: its `job.paused` names the Job's person, as a personal pause's does.
  [
    "spending/audit.ts",
    "recordStepPaused",
    'await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: { type: "job", runId: run.id }, agentId: run.agentId, jobId: run.id, action: "job.paused", resource: { type: "job", id: run.id }, details });',
    1,
    "identity",
  ],
  // A budget's item opened again for a person's own chat or button Job: whose work it was, kept once per person and period, never shown or used to find anything.
  ["spending/items.ts", "reopenFor", "const person = run?.ownerId;", 1, "identity"],
  // A Job at its limit per Job: its `budget.jobLimitReached` names the Job's person, as its `job.paused` does.
  [
    "spending/audit.ts",
    "recordJobLimitReached",
    'await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: { type: "job", runId: run.id }, agentId: run.agentId, jobId: run.id, action: "budget.jobLimitReached", resource: { type: "budget" }, details: { scope: "job", limit: toCents(job.limitMicros), spent: toCents(job.spentMicros), reserve: toCents(needMicros) } });',
    1,
    "identity",
  ],
  [
    "engine/engine.ts",
    "Engine.turn",
    'if (run?.source === "agent") await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: { type: "job", runId: step.runId }, agentId: run.agentId, jobId: step.runId, action: "job.turn", resource: { type: "job", id: step.runId }, details: { status } });',
    1,
    "identity",
  ],
  [
    "engine/engine.ts",
    "Engine.syncWaiting",
    'if (!wait) await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: { type: "job", runId }, agentId: run.agentId, jobId: runId, action: "job.waiting", resource: { type: "job", id: runId }, details: asked ? { questionId: asked.id } : {}, });',
    1,
    "identity",
  ],
  [
    "engine/waits.ts",
    "recordWait",
    'await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor, agentId: run.agentId, jobId: wait.runId, action, resource: { type: "job", id: wait.runId }, details: { waitId: wait.id, waitKind: wait.kind, ...(replaces ? { replaces } : {}), ...(wait.filters?.length ? { waitFilters: wait.filters.map(({ op }) => op) } : {}), }, });',
    1,
    "identity",
  ],
  // Whose own money a run may spend (`ownSpendOf`: a personal action's actor, a Private model key's owner), and its Audit rows.
  ["runners/grants.ts", "ownSpendOf", "const person = run?.ownerId;", 1, "identity"],
  // A run a Job started follows that Job only when it is the same person's.
  ["runners/grants.ts", "ownSpendOf", "return job?.ownerId === person && (await ownSpendOf(db, job, depth + 1)) === person ? person : null;", 1, "identity"],
  // Whether a consult's asking Jobs are all the person's, and whose private account a tool's call may use.
  // A trigger's Jobs follow its owner's subscription only while the Job is still its owner's.
  ["runners/grants.ts", "onSubscription", "return !!s && !s.workspaceKey && s.ownerId === run.ownerId;", 1, "identity"],
  ["runners/grants.ts", "firstOf", "if (asker?.ownerId !== run.ownerId) return null;", 1, "identity"],
  // The run's own person, whose private account it is.
  [
    "runners/grants.ts",
    "ownWork",
    "return { person: found.run.ownerId, shared: false, ...(by ? { openedFor: by.openedFor, trigger: by.access } : {}), ...fired };",
    1,
    "identity",
  ],
  ["runners/serves.ts", "servedFor", 'if (typeof run !== "object" || !run.triggerId || !run.ownerId) return null;', 1, "identity"],
  [
    "runners/serves.ts",
    "servedFor",
    "return t && ownersAlone(t) && t.ownerId === run.ownerId && !(await ofStem(db, t.agentId)) && (await works(db, run.ownerId, run.workspaceId)) ? run.ownerId : null;",
    1,
    "identity",
  ],
  // Whether the reader is the run's person, who alone is told what they were asked about their own account.
  ["workflows/procedures.ts", "snapshot", "const theirs = ownerId === run.ownerId && !reader.job;", 1, "identity"],
  ["jobs/procedures.ts", "get", "const theirs = context.ownerId === run.ownerId && !context.job;", 1, "identity"],
  [
    "engine/personal-grants.ts",
    "PersonalGrants.auditPersonal",
    'await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: by ?? { type: "job", runId: run.id }, agentId: run.agentId, jobId: run.id, action, resource: questionId ? { type: "question", id: questionId } : { type: "job", id: run.id }, details });',
    1,
    "identity",
  ],
  [
    "engine/consulting.ts",
    "consultAsked",
    'await recordAudit(tx, { ownerId: row.ownerId, actor: { type: "job", runId: row.runId }, jobId: row.runId, action: "consult.asked", resource: { type: "consult", id: row.id }, details: await consultedAgent(tx, row) });',
    1,
    "identity",
  ],
  [
    "engine/engine.ts",
    "Engine.finishRun",
    'await inJobTrace(row, () => recordAudit(tx, { workspaceId: row.workspaceId, ownerId: row.ownerId, actor: { type: "job", runId: row.id }, agentId: row.agentId, jobId: row.id, action: status === "succeeded" ? "job.finished" : "job.failed", resource: { type: "job", id: row.id }, result: status === "succeeded" ? "ok" : "failed", ...((status === "failed" || check || github) && { details: { ...(status === "failed" ? { reason: stop ?? (stoppedByHand({ error }) ? "stopped" : "failed") } : {}), ...(check ? { check: checkOutcome(check), ...(check.runnerId ? { runnerId: check.runnerId } : {}) } : {}), ...(github ? { githubCheck: checkOutcome(github) } : {}), }, }), }), );',
    1,
    "identity",
  ],
  [
    "engine/session-starts.ts",
    "SessionStarts.openSession",
    'const life = { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: { type: "job", runId: run.id }, agentId: run.agentId, jobId: run.id, resource: { type: "job", id: run.id } } as const;',
    1,
    "identity",
  ],
  [
    "engine/session-starts.ts",
    "SessionStarts.wait",
    'await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: run.ownerId, actor: { type: "job", runId: run.id }, agentId: run.agentId, jobId: run.id, resource: { type: "job", id: run.id }, action: "job.queued", details: { harnessId: first.harnessId, harnessName: h?.name ?? "" }, });',
    1,
    "identity",
  ],
  [
    "platform/call.ts",
    "auditEntry",
    'return { ownerId: job.ownerId, actor: { type: "job", runId: job.runId }, agentId: job.agentId, jobId: job.runId, action: "platform.call", resource: tool ? auditResource(tool, input, ok ? seen.output : undefined) : { type: "workspace", id: null }, result: ok ? "ok" : seen.failed ? "failed" : "refused", details: { ...(tool ? { tool: tool.name } : {}), ...(seen.tableId ? { tableId: seen.tableId } : {}), ...(seen.taken ? { proposalId: seen.taken.proposalId, item: seen.taken.index } : {}), ...(seen.asked ? { proposalId: seen.asked } : {}), ...(seen.reason ? { reason: seen.reason } : {}), ...(ok ? seen.details : {}) } };',
    1,
    "identity",
  ],
  [
    "platform/token.ts",
    "jobOfToken",
    "const scope = { userId: run.ownerId, organizationId: run.organizationId, workspaceId: run.workspaceId };",
    1,
    "identity",
  ],
  [
    "platform/token.ts",
    "jobOfToken",
    "return { runId: run.id, ownerId: run.ownerId, workspaceId: run.workspaceId, agentId: run.agentId, shareVersion: live.shareVersion ?? undefined, runners: live.runners, scope, traceId: run.traceId, spanId: run.spanId, };",
    1,
    "identity",
  ],
  // A check's token acts as its Job: its scope, and the identity the gateway serves it as.
  ["git/check-token.ts", "jobOfCheckToken", "if (!run?.agentId || !run.ownerId) return null;", 1, "identity"],
  [
    "git/check-token.ts",
    "jobOfCheckToken",
    "const scope = { userId: run.ownerId, organizationId: run.organizationId, workspaceId: run.workspaceId };",
    1,
    "identity",
  ],
  [
    "git/check-token.ts",
    "jobOfCheckToken",
    "const job = { runId, ownerId: run.ownerId, workspaceId: run.workspaceId, agentId: run.agentId, scope, traceId: run.traceId, spanId: run.spanId, runners: [runner.id], };",
    1,
    "identity",
  ],
  [
    "workflows/procedures.ts",
    "snapshot",
    'const [steps, transcript, asked, queued] = await Promise.all([db.select().from(stepRuns).where(eq(stepRuns.runId, runId)), db.select(messageRow).from(messages).where(eq(messages.runId, runId)).orderBy(asc(messages.position)), db.select().from(questions).where(eq(questions.runId, runId)).orderBy(asc(questions.createdAt)), ownerId !== run.ownerId ? [] : db.select().from(chatQueue).where(and(eq(chatQueue.runId, runId), inArray(chatQueue.state, ["pending", "failed"]))).orderBy(asc(chatQueue.position))]);',
    1,
    "identity",
  ],
  [
    "data/files.ts",
    "storeJobFiles",
    "return storeAttachments(tx, store, files.map((f) => ({ ownerId: job.ownerId, workspaceId, jobId: job.runId, name: f.name, bytes: f.bytes })));",
    1,
    "copy",
  ],
  [
    "engine/interactions.ts",
    "recordInteraction",
    'await tx.insert(events).values({ id: newId("evt"), ownerId: q.ownerId, workspaceId: asking!.workspaceId, tableId: INTERACTION, rowId: q.id, operation, changedFieldIds: [], before: {}, after: { kind: q.kind, runId: q.runId, agentId: asking?.agentId ?? null, stepRunId: q.stepRunId ?? null }, actor: by, rootId: asking?.rootId ?? null });',
    1,
    "copy",
  ],
  [
    "engine/interactions.ts",
    "recordInteraction",
    'await recordAudit(tx, { ownerId: q.ownerId, actor: by, jobId: q.runId, action: AUDITED[operation], resource: { type: "question", id: q.id }, details: { questionKind: q.kind, ...(operation === "answered" && q.answer ? { decision: decisionOf(q.answer), answeredBy: by.type === "user" ? "person" : "agent" } : {}), ...(operation === "answered" && q.proposalId ? { proposalId: q.proposalId } : {}), ...(batch ? { batch } : {}), ...(operation === "created" && q.route && q.addresseeId ? { to: q.addresseeId, hop: q.route.hop, reason: q.route.reason.toLowerCase() } : {}) } });',
    1,
    "copy",
  ],
  [
    "engine/jobs-events.ts",
    "recordJobEvent",
    'await tx.insert(events).values({ id: newId("evt"), ownerId: run.ownerId, workspaceId: run.workspaceId, tableId: JOB, rowId: run.id, operation, changedFieldIds: [], before: {}, after: { agentId: run.agentId, triggerId: run.triggerId, causeKind: run.cause?.kind ?? null, status: run.status }, actor: { type: "job", runId: run.id }, rootId: run.rootId });',
    1,
    "copy",
  ],
  [
    "engine/step-lifecycle.ts",
    "reopen",
    'const [reopened] = await tx.update(runs).set({ status: "running", error: null, finishedAt: null, failureAcknowledgedAt: null, failureAcknowledgedBy: null, ...(job ? { rootId: await newRoot(tx, run.ownerId, run.workspaceId, "chat", run.id) } : {}), ...(token ? { tokenHash: token.hash, tokenSealed: token.sealed } : {}) }).where(and(eq(runs.id, run.id), eq(runs.status, run.status))).returning();',
    1,
    "copy",
  ],
  [
    "platform/proposals.ts",
    "createProposal",
    "if (id) await tx.insert(proposals).values({ id, ownerId: job.ownerId, runId: job.runId, agentId: job.agentId, items, plugin: parsed.data.plugin ?? null, outcome: outcome ?? null, difference: difference ?? null, groups: groups ?? null, setupNotes: notes.length ? notes : null, });",
    1,
    "copy",
  ],
];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? files(join(dir, e.name))
      : e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && !e.name.startsWith("test-support")
        ? [join(dir, e.name)]
        : [],
  );
}

test("the reads and joins are found as the former line regexes matched them, whatever the layout", () => {
  const found = (code: string, file = "engine/x.ts") => candidates(file, parse(file, code)).map((t) => t.getText());
  const cases: [string, string[]][] = [
    ["f(run.ownerId, run!.ownerId, run?.ownerId, run!?.ownerId)", ["run", "run", "run", "run"]],
    ["f(context.job.ownerId, this.#run.ownerId, $run.ownerId, runRow\n  // why\n  .ownerId)", ["job", "#run", "$run", "runRow"]],
    ["eq(\n  agents.ownerId,\n  runs.ownerId,\n)", ["eq"]],
    ["neq(this.ownerId, runs.ownerId)", ["neq"]],
    // A copied row's person counts in run code only.
    ["f(step.ownerId, q!.ownerId)", ["step", "q"]],
    // Another name, another field, a join with a table it doesn't know, text in a string or a comment: none.
    ["f(rerun.ownerId, run_.ownerId, run.ownerIds, run.owner, eq(agents.ownerId, job.id), eq(a.ownerId, other.ownerId))", []],
    ["f('run.ownerId', `job.ownerId`) // run.ownerId", []],
  ];
  expect(cases.map(([code]) => [code, found(code)])).toEqual(cases);
  expect(found("f(step.ownerId, q.ownerId)", "rpc/x.ts")).toEqual([]);
});

test("no code finds a run's rows by the run's person, but the listed sites", () => {
  expect(TABLES).toContain("runs");
  const listed = ALLOWED.map((entry) => ({ entry, shape: shape(statement(entry[2])) }));
  const unplaced: string[] = [];
  const unlisted: string[] = [];
  const seen = new Map<(typeof ALLOWED)[number], number>();
  for (const path of files(SRC)) {
    const text = readFileSync(path, "utf8");
    // The former regexes matched `ownerId` in a file's text: a file without it holds no site.
    if (!text.includes("ownerId")) continue;
    const file = relative(SRC, path).split(sep).join("/");
    const source = parse(file, text);
    // Each statement once per function it reads in, however many reads it holds.
    const sites = new Map<string, { token: ts.Node; site: ts.Node; fn: string | undefined }>();
    for (const token of candidates(file, source)) {
      const site = statementOf(token);
      const fn = owner(token)?.path;
      sites.set(`${site.pos} ${fn}`, { token, site, fn });
    }
    for (const { token, site, fn } of sites.values()) {
      if (!fn) {
        unplaced.push(where(token));
        continue;
      }
      const found = listed.find(({ entry: [f, path], shape: code }) => f === file && path === fn && code === shape(site));
      if (found) seen.set(found.entry, (seen.get(found.entry) ?? 0) + 1);
      else unlisted.push(`${file}#${fn} (${where(token)}): ${site.getText().replace(/\s+/g, " ")}`);
    }
  }
  // A read outside any declaration has no function to list it under.
  expect(unplaced).toEqual([]);
  expect(unlisted).toEqual([]);
  // A listed site that moved or went away is listed no more: the list stays what the code holds.
  expect(ALLOWED.filter((entry) => seen.get(entry) !== entry[3]).map(([f, fn, code]) => `${f}#${fn}: ${code}`)).toEqual([]);
});
