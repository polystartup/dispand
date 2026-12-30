import { call } from "@orpc/server";
import { asc, eq, inArray, or, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import {
  agentConsults,
  agents,
  agentTools,
  artifacts,
  audit,
  cases,
  memories,
  messages,
  pageVersions,
  questions,
  runs,
  spendingCalls,
  triggers,
} from "../db/schema.ts";
import { buildPage } from "../pages/build.ts";
import { ALL_TOOLS, callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { itemsView } from "../platform/proposals.ts";
import { PLATFORM_TOOLS, procedureOf, procedurePaths } from "../platform/tools.ts";
import { router } from "../rpc/router.ts";
import { type Ids, readBy, readByJob, READERS, telling, TOOL_READERS } from "../rpc/test-support.ts";
import { launchedStep } from "../runners/test-support.ts";
import { periodOf } from "../spending/periods.ts";
import { kit, privateMail } from "../triggers/test-support-private.ts";
import type { WorkflowDef } from "../workflows/model.ts";

// A private agent is its owner's alone (`openAgent`, `triggers/access.ts`). Every procedure and every tool is listed here: one that reads is
// called (`READERS`), one that could change, use or tell of an agent is called (`ACTS`), and each other says why it can't. A new one fails until it is.

const SLOW = 600_000;
const WORD = "orchid";

/** Those that can neither name an agent, its triggers, its Jobs nor its memory, nor give anything of one: by why. */
const OTHERS: Record<string, string> = {
  "the Jobs still going that their overseer can't open, by id, status and cost alone, never their agent": "runs.closed",
  "other people's Private pages, by id, kind, owner and date alone, never the agent that built one": "pages.closed",
  "other people's Private workflows, by id, owner and whether going alone, never their steps, and stopping their runs, for their overseer":
    "workflows.closed workflows.stopClosed",
  "who signs in, and their own account":
    "auth.setup auth.resetPassword auth.status auth.me profile.get profile.update push.subscribe push.unsubscribe push.refresh push.remove notifications.get notifications.update notes.markRead connectedApps.list connectedApps.disconnect profile.linkProvider accessTokens.create accessTokens.list accessTokens.revoke",
  "the machines and models agents run on, which name none":
    "runners.setup runners.pairing runners.approvePairing runners.refusePairing runners.update runners.revoke runners.installUpdate runners.stopWaiting runners.refreshClis runners.startEnrollment runners.subscriptions runners.endSubscription runners.move runners.setPlanLimit agents.previewRule spending.setPlanLimit harnesses.create harnesses.models harnesses.detect harnesses.setLimit",
  "makes a new agent, Stem, a plugin's draft, or one from a plugin's template, which consults no private agent":
    "agents.ensureAssistant agents.draft agents.createFromTemplate",
  "a plugin's agent templates, which no private agent is of": "agents.templates agents.templatePreview",
  "makes a new skill, which no agent has yet; writes one of its files and answers nothing; lists others' private skills by id, owner and date alone; or a marketplace, which holds plugins only":
    "skills.closed skills.create skills.setFile skills.removeFile marketplaces.list marketplaces.add marketplaces.remove marketplaces.sync",
  "a plugin, which no private agent is of":
    "plugins.discover plugins.preview plugins.install plugins.uninstall plugins.update plugins.updatePreview plugins.setUp plugins.addServer plugins.resolveConflict plugins.tableChanges plugins.applyTableChange plugins.approveNative plugins.nativePreview plugins.releaseNotes plugins.setReleaseNotes plugins.scanOf plugins.setAutoUpdate starters.get",
  "Dispand's own help": "help.page help.pages",
  "makes an empty workflow": "workflows.create",
  "a page, a widget, a table, its fields and rows, which hold no agent: a page is read by `pages.get` and `pages.versions`, a widget by the first":
    "pages.create pages.use questions.pageRequests questions.stopPageRequests questions.resumePageRequests widgets.update widgets.delete widgets.saveLayout tables.create tables.setPrimitive fields.create fields.update fields.reorder fields.retype fields.delete rows.get rows.summary rows.create rows.import rows.importFile rows.importNew rows.update rows.editFiles rows.delete rows.stream files.upload files.hold",
  "a tool's own fields and accounts, answered as `tools.get` shows them":
    "tools.create tools.add tools.refresh tools.authorize tools.connect tools.connectMailbox tools.disconnectMine tools.shareMine tools.deleteMine tools.catalog tools.installFromCatalog tools.addFromCatalog tools.fillSettings",
  "whom to ask for an account an agent or trigger can't use: only on one the reader manages, else not found, naming no agent (`tools/account-access.test.ts`)":
    "tools.askFor",
  "how many agents a person owns, by access, before their removal: counts, never which": "workspace.ownedBy organization.ownedBy",
  "the workspace, its people and settings":
    "workspace.invite workspace.invitations workspace.invitation workspace.invitationEmail workspace.invitationProvider workspace.invitationReturn workspace.acceptInvitation workspace.registerInvitation workspace.registrationPreview workspace.revokeInvitation workspace.mine workspace.managed workspace.removePerson workspace.checkpoint workspace.setCheckpoint workspace.filesLimit workspace.setFilesLimit workspace.strictPermissions workspace.setStrictPermissions workspace.create workspace.rename organization.directory organization.workspaceDeletion organization.deleteWorkspace organization.rename organization.assign organization.unassign organization.invite organization.removeMember organization.archiveMember organization.archived organization.restoreMember organization.transferOwnership organization.retention organization.setRetention organization.disableTwoFactor workspace.teams workspace.createTeam workspace.updateTeam workspace.deleteTeam workspace.builtinTeams workspace.teamCandidates workspace.setTeamPermission workspace.updateAdmins workspace.setRole audit.traceUrl access.directory",
  "the workspace's own time zone, and a model's price": "spending.setTimeZone spending.setPrice",
  "a manager holding and releasing every automation of the workspace, whose release names only the triggers the reader may open (`workspace/automations.test.ts`)":
    "workspace.holdAutomations workspace.releaseAutomations",
  "an organization's owner holding a workspace to move it: what still runs names a private agent's Job as `Private agent` (`recordedAgentNameSql`)":
    "organization.readyWorkspace organization.workLeft organization.stopAtWork organization.cancelReadying organization.holdWorkspace organization.releaseWorkspace organization.markRunnerGone workspace.held",
  "an organization's owner confirming who they are, and checking their export, a copy of everything of the workspace, private things included, encrypted for them alone":
    "organization.confirmation organization.confirm organization.exportPlan",
  "an organization's owner loading a workspace's copy, whose private agents and triggers stay their person's alone (`imports/readers.test.ts`)":
    "organization.importPart organization.importReview organization.importStatus organization.importRun organization.importDiscard",
};
/**
 * The tools that are no procedure and change something, or read outside: none names another agent. `jobs_wait` changes only its own
 * Job, and refuses a Job it may not read as one that doesn't exist, as `jobs_show` reads them (`engine/waits.test.ts`).
 */
const TOOL_OTHERS =
  "jobs_wait propose setup_propose proposal_apply questions_answer memory_add memory_update memory_remove plugin_decide artifact_show pages_build setup_steps skills_search skills_write notes_leave report_proof check_now decide_check notes_propose settle_call spending_set_plan_limit spending_set_runner_plan_limit spending_set_budget spending_set_job_limit spending_set_price spending_set_time_zone";

/**
 * Pat's private agent, all of whose words are `WORD`, with a tool, a skill, memory, a schedule and a button, two Jobs, one that
 * waits for them, what they cost, and a page it built. Sam, a member, Mia, a manager, and the owner have Jobs on Clerk, which configures.
 */
async function setup() {
  const s = await privateMail();
  const { db, owner } = s;
  const { workspaceId } = owner;
  const configure = { ...s.clerk, id: s.agent.id, bundles: ["data" as const, "configure" as const], toolIds: Object.values(s.toolIds) };
  await call(router.agents.update, configure, { context: owner });
  const skillId = await skillOf(owner, "notes");
  // A tool that no other agent has.
  const own = { name: "Own", url: "https://own.example.com/mcp", transport: "streamable-http" as const, headers: {} };
  const { id: ownTool } = await call(router.tools.create, own, { context: owner });
  const fields = {
    ...{ name: WORD, description: `For ${WORD}.`, systemPrompt: `Mind the ${WORD}.`, harnessId: s.harnessId, model: `model-${WORD}` },
    ...{
      toolIds: [s.toolIds.shared, ownTool],
      skillPackageIds: [skillId],
      bundles: ["data" as const],
      dataTables: [s.table.id],
      selfLearning: ["agent" as const],
    },
  };
  const { id } = await call(router.agents.create, { ...fields, access: "private" }, { context: s.pat });
  const pluginId = await kit(s);
  const words = { agentId: id, name: WORD, instructions: `Read ${WORD}.` };
  const schedule = await call(router.triggers.create, { ...words, config: s.CONFIGS.schedule }, { context: s.pat });
  const button = await call(router.triggers.create, { ...words, config: s.CONFIGS.button }, { context: s.pat });
  expect([schedule.access, button.access]).toEqual(["private", "private"]);
  const entry = { path: `${WORD}.md`, name: WORD, description: WORD, type: "fact" as const, body: WORD };
  const memory = await call(router.memories.write, { where: { scope: "agent", agentId: id }, entry }, { context: s.pat });
  const theirs = [await s.fire("schedule", schedule.id), await s.fire("button", button.id)];
  await owner.engine.idle();
  for (const [i, job] of theirs.entries()) {
    const step = await launchedStep(db, job.id);
    const of = { ownerId: "pat", runId: job.id, stepRunId: step.id };
    await db.insert(messages).values({ ...of, id: `msg_${i}`, role: "assistant", text: `It says ${WORD}.` });
    const art = { id: `art_${i}`, runId: job.id, stepRunId: step.id, messageId: `msg_${i}`, title: WORD, format: "html", code: WORD };
    await db.insert(artifacts).values(art as never);
    await db.insert(questions).values({
      ...{ ...of, id: `q_${i}`, addresseeId: "pat", status: "pending", placement: "notifications", kind: "approval" },
      payload: { kind: "permission", toolName: "echo", input: { message: WORD }, canAlwaysAllow: false },
    });
  }
  // In the month the test's clock is in, and in the days the readers ask the usage of (`USAGE_RANGE`), today's.
  for (const [i, at] of [s.time.now(), new Date()].entries())
    await db.insert(spendingCalls).values({
      ...{ id: `call_${i}`, runId: theirs[0]!.id, stepRunId: "step_x", harnessId: s.harnessId, model: `model-${WORD}`, workspaceId, at },
      ...{ agentId: id, agentName: "Private agent", triggerId: schedule.id, triggerName: "Private trigger", costMicros: 7_000 },
      ...{ inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 1 },
    });
  for (const set of [
    () => call(router.spending.setBudget, { scope: "agent", agentId: id, budget: { period: "month", cents: 100 } }, { context: s.mia }),
    () => call(router.spending.setJobLimit, { scope: "agent", agentId: id, cents: 50 }, { context: s.mia }),
  ])
    await set();
  const built = { workspaceId, title: "Clients", code: "<p>", powers: { addRows: [s.table.id] }, agentId: id, approvedBy: "pat" };
  const { id: pageId } = await db.transaction((tx) => buildPage(tx, built));
  const open = await s.make(s.mia, s.CONFIGS.button, { access: "workspace" });
  const chat = await s.make(owner, { kind: "manual", placement: "chat" }, { access: "workspace" });
  const start = async (by: typeof s.pat, triggerId = open.id): Promise<JobIdentity> => {
    const { runId } = await call(router.jobs.start, { triggerId }, { context: by });
    return { runId, ownerId: by.ownerId, workspaceId, agentId: s.agent.id };
  };
  const given: Ids = {
    agents: [id],
    runs: theirs.map((r) => r.id),
    questions: ["q_0", "q_1"],
    artifacts: ["art_0", "art_1"],
    harnessId: s.harnessId,
    runnerId: `runner_${s.harnessId}`,
    triggers: [schedule.id, button.id],
    pages: [pageId],
    plugins: [pluginId],
    words: [WORD],
  };
  /** Its row, its tools and lists, its triggers and its memory: what nobody else changes. */
  const state = async () => ({
    agent: await db.select().from(agents).where(eq(agents.id, id)),
    tools: await db.select().from(agentTools).where(eq(agentTools.agentId, id)),
    lists: await db
      .select()
      .from(agentConsults)
      .where(or(eq(agentConsults.agentId, id), eq(agentConsults.consultedId, id))),
    triggers: await db.select().from(triggers).where(eq(triggers.agentId, id)).orderBy(asc(triggers.id)),
    memory: await db.select().from(memories).where(eq(memories.agentId, id)),
    runs: (await db.select().from(runs).where(eq(runs.agentId, id)).orderBy(asc(runs.id))).map((r) => [r.id, r.status, r.sharedAt]),
  });
  return {
    ...s,
    id,
    ownTool,
    skillId,
    fields,
    schedule,
    button,
    theirs,
    memoryId: memory.id,
    pluginId,
    pageId,
    chat,
    start,
    state,
    asked: { owner, given, files: [] },
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** A skill of the workspace's. */
const skillOf = async (context: Awaited<ReturnType<typeof privateMail>>["owner"], name: string) =>
  (await call(router.skills.create, { name, description: "Notes", instructions: "Note it.", requiredToolIds: [] }, { context })).packageId;

const usingIt = (id: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Go" } },
  steps: [{ id: "n_ask", key: "ask", type: "agent", name: "Ask", agentId: id, prompt: "Go." }] as never,
  edges: [{ from: "n_start", to: "n_ask" }],
});
/** Each procedure that names an agent, or something of one, with the inputs that name Pat's. Those a manager may use are in `MANAGERS`. */
const ACTS: Record<string, (s: Setup) => object[] | Promise<object[]>> = {
  "agents.create": (s) => [{ name: "Mine", harnessId: s.harnessId, systemPrompt: "", consultMode: "whitelist", consults: [{ agentId: s.id }] }],
  "agents.update": (s) => [
    { ...s.fields, id: s.id, name: "Taken" },
    { ...s.clerk, id: s.agent.id, consultMode: "whitelist", consults: [{ agentId: s.id }] },
  ],
  "agents.delete": (s) => [{ id: s.id }],
  "access.get": (s) => [{ kind: "agent", id: s.id }],
  "access.preview": (s) => [{ kind: "agent", id: s.id, access: "workspace", grants: [] }],
  "access.set": (s) => [{ kind: "agent", id: s.id, access: "workspace", grants: [], version: "" }],
  "agents.privateCopy": (s) => [{ id: s.id, name: "Mine" }],
  "agents.duplicate": (s) => [{ id: s.id, name: "Mine" }],
  "agents.unlink": (s) => [{ id: s.id }],
  "agents.toolAsk": (s) => [{ id: s.id }],
  "agents.setToolPermission": (s) => [{ agentId: s.id, toolId: s.toolIds.shared, action: "list", permission: "run" }],
  "agents.setToolLimits": (s) => [{ agentId: s.id, toolId: s.toolIds.shared, action: "list", schema: "{}", runWhen: [], neverWhen: [] }],
  "agents.setNativePlugins": (s) => [{ agentId: s.id, pluginIds: [] }],
  "agents.setCanWait": (s) => [{ agentId: s.id, on: false }],
  "agents.setPushDefaultBranch": (s) => [{ agentId: s.id, on: true }],
  "agents.setConsultSteering": (s) => [{ agentId: s.id, keepsOwnSettings: false }],
  "agents.nativePlugins": (s) => [{ agentId: s.id }],
  "agents.removeCliRule": (s) => [{ id: s.id, cli: "codex", rule: "ls" }],
  "triggers.create": (s) => [{ agentId: s.id, name: "Mine", instructions: "Go.", config: s.CONFIGS.button }],
  "triggers.update": (s) => [
    { id: s.button.id, name: "Mine" },
    { id: s.button.id, takeOver: true },
    { id: s.button.id, access: "workspace" },
  ],
  "triggers.allowAccount": (s) => [{ id: s.button.id, access: "workspace" }],
  "triggers.delete": (s) => [{ id: s.button.id }],
  "triggers.replaceUrl": (s) => [{ id: s.button.id }],
  "triggers.setSignature": (s) => [{ id: s.button.id, preset: null }],
  "triggers.hold": (s) => [{ id: s.schedule.id }],
  "triggers.release": (s) => [{ id: s.schedule.id }],
  "triggers.dropWaiting": (s) => [{ id: s.schedule.id, expected: 0 }],
  "triggers.checkPoll": (s) => [{ agentId: s.id, config: s.CONFIGS.poll }],
  "triggers.workList": (s) => [{ id: s.button.id }],
  "triggers.takeAgain": (s) => [{ id: s.button.id, rowId: "row_x" }],
  "jobs.start": (s) => [{ triggerId: s.button.id }],
  "jobs.try": (s) => [{ triggerId: s.schedule.id }],
  "jobs.tryChanges": (s) => [{ triggerId: s.schedule.id }],
  "jobs.rerun": (s) => s.theirs.map((r) => ({ runId: r.id })),
  "jobs.continuePastPlanLimit": (s) => s.theirs.map((r) => ({ runId: r.id })),
  "jobs.continueOnSubscription": (s) => s.theirs.map((r) => ({ runId: r.id })),
  "cases.keep": (s) => s.theirs.map((r) => ({ runId: r.id })),
  "cases.run": (s) => [{ agentId: s.id }],
  // One kept while it was the workspace's.
  "cases.delete": async (s) => {
    const kept = { workspaceId: s.owner.workspaceId, agentId: s.id, input: { kind: "webhook" as const, payload: WORD } as never, title: WORD };
    await s.db
      .insert(cases)
      .values({ ...kept, id: "case_1", contentUntil: new Date(Date.now() + 86_400_000) })
      .onConflictDoNothing();
    return [{ id: "case_1" }];
  },
  "workflows.update": async (s) => [{ id: await flowOf(s), name: "Brief", def: usingIt(s.id) }],
  "workflows.save": (s) => [{ name: "Brief", def: usingIt(s.id) }],
  "widgets.create": async (s) => [
    { pageId: (await call(router.pages.create, { title: "Mine" }, { context: s.pat })).id, type: "trigger-form", triggerId: s.button.id },
  ],
  "memories.write": (s) => [
    { where: { scope: "agent", agentId: s.id }, entry: { path: "mine.md", name: "Mine", description: "Mine", type: "fact", body: "Mine" } },
  ],
  "memories.move": (s) => [{ id: s.memoryId, revision: 1, to: { scope: "workspace" } }],
  "memories.remove": (s) => [{ id: s.memoryId }],
  "memories.accept": (s) => [{ id: s.memoryId, revision: 1 }],
  "memories.revert": (s) => [{ id: s.memoryId }],
  "memories.restore": (s) => [{ id: s.memoryId }],
  "spending.setBudget": (s) => [{ scope: "agent", agentId: s.id, budget: null }],
  "spending.setJobLimit": (s) => [{ scope: "agent", agentId: s.id, cents: null }],
  "spending.stopJobs": (s) => [{ subject: { scope: "agent", agentId: s.id }, runIds: s.theirs.map((r) => r.id) }],
  "plugins.resetOverride": (s) => [{ kind: "trigger", id: s.id, field: "name" }],
  "plugins.setupPreview": (s) => [{ id: s.pluginId, pick: {} }],
  "tools.removeAllowedAgent": (s) => [{ id: s.toolIds.mail, agentId: s.id }],
  "tools.allowedAgents": (s) => [{ id: s.toolIds.mail }],
  "tools.get": (s) => [{ id: s.toolIds.shared }],
  "tools.pollable": (s) => [{ id: s.toolIds.shared }],
  "runs.sendChat": (s) => s.theirs.map((r) => ({ runId: r.id, text: "Go on." })),
  "runs.addContext": (s) => s.theirs.map((r) => ({ runId: r.id, text: "Go on." })),
  "runs.setChatSelection": (s) => s.theirs.map((r) => ({ runId: r.id, chatSelection: { harnessId: s.harnessId, model: null, effort: null } })),
  "runs.steerQueued": (s) => s.theirs.map((r) => ({ runId: r.id, queuedId: "queued_1" })),
  "runs.editQueued": (s) => s.theirs.map((r) => ({ runId: r.id, queuedId: "queued_1", text: "Mine" })),
  "runs.removeQueued": (s) => s.theirs.map((r) => ({ runId: r.id, queuedId: "queued_1" })),
  "runs.interruptChat": (s) => s.theirs.map((r) => ({ runId: r.id, turnId: "turn_1" })),
  "runs.stop": (s) => s.theirs.map((r) => ({ runId: r.id })),
  "runs.stopHelper": (s) => s.theirs.map((r) => ({ runId: r.id, helperId: "hlp_1" })),
  "runs.goOn": (s) => s.theirs.map((r) => ({ runId: r.id, waitId: "wait_1" })),
  "runs.changeDeadline": (s) => s.theirs.map((r) => ({ runId: r.id, waitId: "wait_1", dueAt: "2099-01-01T00:00:00.000Z" })),
  "runs.share": (s) => s.theirs.map((r) => ({ runId: r.id, version: 0 })),
  "runs.unshare": (s) => s.theirs.map((r) => ({ runId: r.id, version: 0 })),
  "runs.acknowledge": (s) => s.theirs.map((r) => ({ runId: r.id })),
  "questions.answer": () => ["q_0", "q_1"].map((questionId) => ({ questionId, answer: { kind: "permission", decision: "allow" } })),
  "questions.answerTogether": () => [{ questionIds: ["q_0", "q_1"], decision: "allow" }],
  "questions.receivers": () => [{ questionId: "q_0" }],
  "questions.pass": () => [{ questionId: "q_0", to: "sam" }],
  "questions.takeOver": () => [{ questionId: "q_0" }],
  "questions.consent": () => [{ questionId: "q_0" }],
  "artifacts.setConsent": () => [{ id: "art_0", given: true }],
  "tools.tickSetupStep": (s) => s.theirs.map((r) => ({ runId: r.id, stepId: "step_1", state: "done" })),
  "tools.sendSetupStep": (s) => s.theirs.map((r) => ({ runId: r.id, stepId: "step_1", managerId: "mia" })),
  "tools.postponeSetup": (s) => s.theirs.map((r) => ({ runId: r.id })),
};
/** Those that take the id of something else: made with Pat's agent where one can hold it, on their own where they would delete or change it. */
const BESIDE: typeof ACTS = {
  "agents.people": () => [undefined as never],
  "workspace.people": (s) => [{ organizationId: s.owner.organizationId, workspaceId: s.owner.workspaceId }],
  "workspace.contacts": () => [undefined as never],
  // None in use names a private agent: no save makes one that does (above), and no agent becomes private.
  "workflows.get": async (s) => [{ id: await flowOf(s, s.agent.id) }],
  "workflows.setScheduleEnabled": async (s) => [{ id: await flowOf(s, s.agent.id), enabled: true }],
  "workflows.delete": async (s) => [{ id: await flowOf(s, s.agent.id) }],
  "runs.start": async (s) => [{ workflowId: await flowOf(s, s.agent.id), fields: {} }],
  "skills.get": (s) => [{ packageId: s.skillId }],
  "skills.readFile": (s) => [{ packageId: s.skillId, path: "SKILL.md" }],
  "skills.update": (s) => [{ packageId: s.skillId, name: "notes", description: "Notes", instructions: "Note it.", requiredToolIds: [] }],
  "skills.delete": async (s) => [{ packageId: s.skillId }, { packageId: await skillOf(s.owner, "spare") }],
  "harnesses.update": (s) => [{ id: s.harnessId, kind: "claude-code", name: "Elsewhere", runnerId: s.asked.given.runnerId, permissionMode: "default" }],
  "harnesses.delete": (s) => [{ id: s.harnessId }],
  "tools.update": (s) => [{ id: s.toolIds.shared, name: "Shared" }],
  "tools.setPollable": (s) => [{ id: s.toolIds.shared, action: "list", allowed: true }],
  "tools.setActionEnabled": (s) => [{ toolId: s.toolIds.shared, action: "list", enabled: true }],
  "tools.delete": (s) => [{ id: s.ownTool }],
  "plugins.exportSetup": () => [{ business: "Acme" }],
  "tables.get": (s) => [{ id: s.table.id }],
  "tables.uses": (s) => [{ id: s.table.id }],
  // As it is already: it answers what names the table all the same.
  "tables.setManagersOnly": (s) => [{ id: s.table.id, managersOnly: false }],
  "tables.rename": (s) => [{ id: s.table.id, name: "Clients" }],
  "tables.delete": (s) => [{ id: s.table.id }],
  "rows.list": (s) => [{ tableId: s.table.id }],
  "triggers.listCount": (s) => [{ tableId: s.table.id }],
  "pages.get": (s) => [{ id: s.pageId }],
  "pages.rename": (s) => [{ id: s.pageId, title: "Clients" }],
  "pages.setPinned": (s) => [{ id: s.pageId, pinned: false }],
  "pages.restore": (s) => [{ id: s.pageId, version: 1, latest: 1 }],
  "pages.delete": (s) => [{ id: s.pageId }],
  "spending.topUp": async (s) => {
    const { end } = await periodOf(s.db, "month", "UTC", s.time.now());
    return [{ subject: { scope: "agent", agentId: s.id }, cents: 1, seen: { period: "month", cents: 100, end } }];
  },
  "spending.dropItems": (s) => [{ subject: { scope: "agent", agentId: s.id }, pollItemIds: [], tableChangeIds: [] }],
  "questions.letGoOn": (s) => [{ questionId: "q_0", runIds: [s.theirs[0]!.id], cents: 100 }],
  "questions.stopJobLimit": (s) => [{ questionId: "q_0", runIds: [s.theirs[0]!.id] }],
  "questions.mute": () => [{ questionId: "q_0" }],
  "questions.acknowledge": () => [{ questionId: "q_0" }],
};
const CALLS = { ...ACTS, ...BESIDE };
const flowOf = async (s: Setup, agentId?: string) =>
  agentId
    ? (await call(router.workflows.save, { name: "Brief", def: usingIt(agentId) }, { context: s.pat })).id
    : (await call(router.workflows.create, { name: "Brief" }, { context: s.pat })).id;

const REFUSED = /^(NOT_FOUND|FORBIDDEN): |^BAD_REQUEST: This agent doesn't exist\.$|^CONFLICT: An agent uses this (harness|tool)\.$/;

/** What a manager may do about one they can't read: delete it, and set what it may cost. Tried apart. */
const MANAGERS = ["agents.delete", "triggers.delete", "spending.setBudget", "spending.setJobLimit"];
/** Where a manager is told that it is there, and what it costs. */
const COST = /^(agents\.closed|spending\.(month|agent|waits|periodTotals|trigger)|triggers\.forms|spending_(month|agent|trigger)) /;

test("private agent › every procedure and tool is listed: called below, or with why it neither reads nor uses an agent", () => {
  const others = Object.values(OTHERS).flatMap((paths) => paths.split(" "));
  const listed = [...Object.keys(READERS), ...Object.keys(CALLS), ...others];
  expect(listed.filter((path, i) => listed.indexOf(path) !== i)).toEqual([]);
  expect(procedurePaths(router).sort(), "a new procedure: list it here, called below or with why it neither reads nor uses an agent").toEqual(listed.sort());
  const own = ALL_TOOLS.filter((t) => !PLATFORM_TOOLS.includes(t)).map((t) => t.name);
  expect(own.sort()).toEqual([...Object.keys(TOOL_READERS), ...TOOL_OTHERS.split(" ")].sort());
});

test(
  "private agent › no procedure or tool gives a colleague, a manager or a Job of theirs anything of it, nor does any change or use it",
  { timeout: SLOW },
  async () => {
    const s = await setup();
    const { given } = s.asked;
    const ids = [s.id, ...given.triggers, ...given.runs, s.memoryId];

    // Each is there to be found: Pat finds it by every procedure that tells of one.
    const his = await readBy(s.asked, s.pat);
    const finds = (path: string) => telling(his, [WORD, s.id]).some((name) => name.startsWith(`${path} `));
    const places = ["agents.list", "agents.get", "triggers.list", "runs.list", "jobs.list", "jobs.get", "search.resources", "memories.list"];
    for (const path of [...places, "spending.month", "spending.usage", "questions.list", "pages.list"]) expect(finds(path), path).toBe(true);

    const jobs = [await s.start(s.sam), await s.start(s.mia), await s.start(s.mia, s.chat.id), await s.start(s.pat)];
    await s.owner.engine.idle();
    const before = await s.state();
    for (const person of [s.sam, s.mia, s.owner]) {
      const manages = person !== s.sam;
      const read = await readBy(s.asked, person);
      expect(telling(read, [WORD]), person.ownerId).toEqual([]);
      expect(
        telling(read, ids).filter((name) => !(manages && COST.test(name))),
        person.ownerId,
      ).toEqual([]);
      const wrong: string[] = [];
      for (const [path, inputs] of Object.entries(CALLS)) {
        if (manages && MANAGERS.includes(path)) continue;
        for (const input of await inputs(s)) {
          const out = await call(procedureOf(router, path) as never, input as never, { context: person as never }).then(
            (value: unknown) => JSON.stringify(value) ?? "",
            // Refused as an id that names nothing is; a wrong input would prove nothing.
            (err: { code?: string; message: string }) => (REFUSED.test(`${err.code}: ${err.message}`) ? err.message : `${WORD}? ${err.code}: ${err.message}`),
          );
          if ([WORD, ...ids].some((text) => out.includes(text))) wrong.push(`${path} ${JSON.stringify(input)}: ${out.slice(0, 300)}`);
        }
      }
      expect(wrong, person.ownerId).toEqual([]);
      expect(await s.state(), person.ownerId).toEqual(before);
    }
    for (const job of jobs) {
      const as = `a Job of ${job.ownerId}`;
      const read = await readByJob(s.asked, job);
      expect(telling(read, [WORD]), as).toEqual([]);
      expect(telling(read, ids), as).toEqual([]);
      // Each write as a call of its own, and as an item its person approved: Pat's as one that someone else did.
      const wrong: string[] = [];
      for (const tool of PLATFORM_TOOLS.filter((t) => CALLS[t.path]))
        for (const input of await CALLS[tool.path]!(s)) {
          const direct = JSON.stringify(await callPlatformTool(s.owner, job, tool.name, input));
          const applied = { ...s.owner, job, approvedBy: job.ownerId === "pat" ? "sam" : job.ownerId };
          const done = await call(procedureOf(router, tool.path) as never, input as never, { context: applied as never }).then(
            (value: unknown) => JSON.stringify(value) ?? "",
            (err: { code?: string; message: string }) => (REFUSED.test(`${err.code}: ${err.message}`) ? "" : `${WORD}? ${err.code}: ${err.message}`),
          );
          for (const out of [direct, done])
            if ([WORD, ...ids].some((text) => out.includes(text))) wrong.push(`${tool.name} ${JSON.stringify(input)}: ${out.slice(0, 300)}`);
        }
      expect(wrong, as).toEqual([]);
      expect(await s.state(), as).toEqual(before);
    }
    // A proposal's card about it names it to nobody else.
    const items = [
      { tool: "agents_update", input: { id: s.id, name: "Taken" } },
      { tool: "agents_delete", input: { id: s.id } },
    ] as never;
    const card = async (ownerId: string) => JSON.stringify(await itemsView(s.db, s.owner.workspaceId, items, { userId: ownerId }, { db: s.db, ownerId }));
    expect(await card("pat")).toContain(WORD);
    for (const ownerId of ["sam", "mia"]) expect(await card(ownerId)).not.toContain(WORD);
  },
);

test("private agent › who manages the workspace is told that it is there, whose, and what it costs, and may delete it; a member neither", async () => {
  const s = await setup();
  expect(await call(router.agents.closed, undefined, { context: s.mia })).toEqual([{ id: s.id, owner: { name: "pat" }, createdAt: expect.any(Date) }]);
  expect(await call(router.agents.closed, undefined, { context: s.pat }).catch((e: { code: string }) => e.code)).toBe("FORBIDDEN");
  // Its triggers are part of it: no list tells of them apart.
  expect(await call(router.triggers.closed, undefined, { context: s.mia })).toEqual([]);
  const month = async (context: typeof s.pat) =>
    (await call(router.spending.month, undefined, { context })) as never as { byAgent: { agentId: string }[]; budgets: { agentId?: string }[] };
  const mine = (read: Awaited<ReturnType<typeof month>>) => [read.byAgent.filter((a) => a.agentId === s.id), read.budgets.filter((b) => b.agentId === s.id)];
  const spend = { estimatedMicros: 7_000 };
  expect(mine(await month(s.pat))).toMatchObject([[{ name: WORD, spend, triggers: [{ name: WORD }] }], [{ name: WORD }]]);
  expect(mine(await month(s.mia))).toMatchObject([[{ name: "Private agent", spend, triggers: [], other: spend }], [{ name: "Private agent" }]]);
  expect(mine(await month(s.sam))).toEqual([[], []]);

  await expect(call(router.agents.delete, { id: s.id }, { context: s.sam })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await call(router.agents.delete, { id: s.id }, { context: s.mia });
  expect(await s.db.select().from(agents).where(eq(agents.id, s.id))).toEqual([]);
  // Nothing it leaves says what it was called, and the Audit tells of it only to who did something about it.
  const rows = await s.db.select().from(audit);
  expect(JSON.stringify(rows)).not.toContain(WORD);
  expect((await s.db.select().from(runs).where(inArray(runs.id, s.asked.given.runs))).map((r) => r.agentName)).toEqual(["Private agent", "Private agent"]);
  const told = async (context: typeof s.pat) => JSON.stringify((await call(router.audit.list, {}, { context })).rows).includes(s.id);
  expect([await told(s.mia), await told(s.owner)]).toEqual([true, false]);
  expect((await month(s.sam)).byAgent.filter((a) => a.agentId === s.id)).toEqual([]);
  expect((await month(s.owner)).byAgent.filter((a) => a.agentId === s.id)).toMatchObject([{ name: "Private agent", deleted: true }]);
});

test("private agent › any access but its three is open to nobody", async () => {
  const s = await setup();
  // Put back as the schema has it, whatever its values: read before it is lifted.
  const { rows } = (await s.db.execute(sql`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'agents_access_check'`)) as unknown as {
    rows: { def: string }[];
  };
  await s.db.execute(sql`alter table agents drop constraint agents_access_check`);
  try {
    await s.db.execute(sql`update agents set access = 'team' where id = ${s.id}`);
    for (const context of [s.pat, s.sam, s.mia, s.owner])
      await expect(call(router.agents.get, { id: s.id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(call(router.jobs.start, { triggerId: s.button.id }, { context: s.pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
  } finally {
    await s.db.execute(sql`update agents set access = 'private' where access = 'team'`);
    await s.db.execute(sql.raw(`alter table agents add constraint agents_access_check ${rows[0]!.def}`));
  }
  expect(await s.db.select().from(pageVersions)).toHaveLength(1);
});
