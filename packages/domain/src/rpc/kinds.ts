import { isProcedure } from "@orpc/server";

// What each procedure of the router, and each tool the workspace's MCP endpoints and connected AI apps
// expose, does to a workspace: it reads it, changes it, or leaves it alone. A held workspace
// (`workspace/gate.ts`) answers the first and refuses a person or a connected app the second, but for what a running
// Job needs to end (`FOR_RUNNING`); a running Job's own calls all go on. By declaration, never by omission: a test
// walks the router and the tools and fails on one that isn't in exactly one list, and one listed nowhere is
// taken for a change.

/** Reads the workspace, and changes nothing a person or an agent would call its own: these answer while it is held. */
export const READS: string[] = [
  "assistantCommands",
  "search.resources",
  "runners.setup",
  "runners.pairing",
  "runners.list",
  "runners.subscriptions",
  "runners.work",
  "harnesses.list",
  "harnesses.get",
  "harnesses.models",
  "harnesses.detect",
  "harnesses.limits",
  "agents.list",
  "agents.get",
  "agents.people",
  "agents.toolAsk",
  "agents.nativePlugins",
  "agents.cliRules",
  "agents.assistant",
  "triggers.list",
  "triggers.get",
  "triggers.forms",
  "jobs.def",
  "jobs.consults",
  "jobs.list",
  "jobs.get",
  "skills.list",
  "skills.get",
  "skills.readFile",
  "marketplaces.list",
  "plugins.discover",
  "plugins.preview",
  "plugins.list",
  "plugins.uninstallPreview",
  "plugins.setupPreview",
  "plugins.conflicts",
  "plugins.tableChanges",
  "workflows.list",
  "workflows.get",
  "runs.access",
  "runs.moved",
  "runs.agentUpdated",
  "runs.instructions",
  "runs.get",
  "runs.stream",
  "runs.list",
  // Listing them moves on an escalation whose addressee may no longer answer it. Still a read: a move's final copy is one snapshot.
  "runs.conversations",
  "runs.failures",
  // The Inbox and its count do the same, and open or close the notices that spending no longer matches: a running Job's
  // person must still find its question there.
  "questions.list",
  "questions.notices",
  "questions.setups",
  "questions.count",
  "questions.stream",
  "push.list",
  "connectedApps.list",
  "pages.list",
  "pages.get",
  "pages.versions",
  // What a page's code calls is another procedure, which is classed itself: a page keeps reading. Each use adds its Audit
  // row. Still a read: a move's final copy is one snapshot.
  "pages.use",
  "onboarding.status",
  "tables.list",
  "tables.get",
  "rows.list",
  "rows.get",
  "rows.stream",
  "tools.list",
  "tools.get",
  "tools.setupReadiness",
  "tools.catalog",
  "tools.pollable",
  "workspace.invitations",
  "workspace.invitation",
  "workspace.registrationPreview",
  "workspace.mine",
  "workspace.managed",
  "workspace.contacts",
  "workspace.people",
  "workspace.checkpoint",
  "workspace.filesLimit",
  "workspace.strictPermissions",
  "workspace.review",
  "workspace.held",
  "organization.directory",
  "organization.workspaceDeletion",
  "organization.archived",
  "organization.retention",
  "system.status",
  "audit.list",
  "audit.daily",
  "audit.traceUrl",
  "memories.list",
  "memories.mine",
  "artifacts.get",
  "artifacts.consent",
  "spending.workspace",
  "spending.month",
  "spending.job",
  "spending.agent",
  "spending.trigger",
  "spending.waits",
  "spending.mine",
  "spending.usage",
  "spending.shares",
  "spending.periodTotals",
  "spending.prices",
  "spending.pastJobLimit",
];

/**
 * Changes a workspace, or starts something in it: refused while it is held. `member` refuses those that work
 * in the workspace the request names; any other asks `refuseHeld` for the workspaces it changes, once its
 * caller is admitted there.
 */
export const WRITES: string[] = [
  "runners.approvePairing",
  "runners.refusePairing",
  "runners.update",
  "runners.revoke",
  "runners.installUpdate",
  "runners.refreshClis",
  "runners.startEnrollment",
  "runners.endSubscription",
  "runners.move",
  "harnesses.create",
  "harnesses.update",
  "harnesses.delete",
  "harnesses.setLimit",
  "agents.create",
  "agents.update",
  "agents.delete",
  "agents.setToolPermission",
  "agents.setNativePlugins",
  "agents.removeCliRule",
  "agents.ensureAssistant",
  "agents.chat",
  "agents.draft",
  "triggers.create",
  "triggers.update",
  "triggers.delete",
  "triggers.replaceUrl",
  "triggers.setSignature",
  "jobs.start",
  "skills.create",
  "skills.update",
  "skills.delete",
  "skills.setFile",
  "skills.removeFile",
  "marketplaces.add",
  "marketplaces.remove",
  "marketplaces.sync",
  "plugins.install",
  "plugins.uninstall",
  "plugins.update",
  // Both previews read the marketplace again, and keep what it lists now.
  "plugins.updatePreview",
  "plugins.nativePreview",
  "plugins.setUp",
  "plugins.resetOverride",
  "plugins.addServer",
  "plugins.resolveConflict",
  "plugins.applyTableChange",
  "plugins.approveNative",
  "workflows.create",
  "workflows.update",
  "workflows.save",
  "workflows.delete",
  "workflows.setScheduleEnabled",
  "runs.start",
  "runs.sendChat",
  "runs.setChatSelection",
  "runs.steerQueued",
  "runs.editQueued",
  "runs.removeQueued",
  "runs.interruptChat",
  "runs.share",
  "runs.unshare",
  "runs.acknowledge",
  "questions.acknowledge",
  "questions.mute",
  "questions.letGoOn",
  "questions.stopJobLimit",
  "connectedApps.disconnect",
  "pages.create",
  "pages.rename",
  "pages.setPinned",
  "pages.delete",
  "pages.restore",
  "widgets.create",
  "widgets.update",
  "widgets.delete",
  "widgets.saveLayout",
  "tables.create",
  "tables.rename",
  "tables.delete",
  "tables.setPrimitive",
  "fields.create",
  "fields.update",
  "fields.reorder",
  "fields.retype",
  "fields.delete",
  "rows.create",
  "rows.update",
  "rows.editFiles",
  "rows.delete",
  "files.upload",
  "files.hold",
  "tools.create",
  "tools.add",
  "tools.update",
  "tools.delete",
  "tools.refresh",
  "tools.authorize",
  "tools.tickSetupStep",
  "tools.sendSetupStep",
  "tools.postponeSetup",
  "tools.installFromCatalog",
  "tools.addFromCatalog",
  "tools.fillSettings",
  "tools.setPollable",
  "tools.setActionEnabled",
  "workspace.invite",
  "workspace.acceptInvitation",
  "workspace.registerInvitation",
  "workspace.revokeInvitation",
  "workspace.removePerson",
  "workspace.setCheckpoint",
  "workspace.setFilesLimit",
  "workspace.setStrictPermissions",
  "workspace.rename",
  "organization.deleteWorkspace",
  "organization.assign",
  "organization.unassign",
  "organization.invite",
  "organization.removeMember",
  "organization.archiveMember",
  "organization.transferOwnership",
  "memories.write",
  "memories.move",
  "memories.remove",
  "memories.accept",
  "memories.revert",
  "memories.restore",
  "artifacts.setConsent",
  "spending.stopJobs",
  "spending.dropItems",
  "spending.setBudget",
  "spending.setJobLimit",
  "spending.setTimeZone",
  "spending.setPrice",
  "spending.topUp",
];

/** Changes a workspace, and goes on while it is held: what a running Job needs of a person to end. */
export const FOR_RUNNING: string[] = [
  // Of a running Job's question only, and never "always": any other is refused as it is found (`answerItem`).
  "questions.answer",
  // The second half of an answer another person gave a personal action.
  "questions.consent",
  // Ends one: a hold must not leave a runaway Job going.
  "runs.stop",
];

/** Changes no workspace's content: a person's own account, the organization itself, and the hold. These go on while one is held. */
export const APART: string[] = [
  "auth.setup",
  "auth.resetPassword",
  "auth.status",
  "auth.me",
  "push.subscribe",
  "push.unsubscribe",
  "profile.get",
  "profile.update",
  "workspace.create",
  "organization.rename",
  "organization.restoreMember",
  "organization.setRetention",
  "organization.holdWorkspace",
  "organization.releaseWorkspace",
];

/**
 * The tools that are no procedure and only read, but for what the conversation read (`workspace/private-reads.ts`) and that
 * its agent saw a setup's steps, which are kept with it; a tool of a procedure is classed as it is.
 */
export const TOOL_READS: string[] = [
  "questions_list",
  "questions_get",
  "memory_read",
  "pages_list",
  "pages_get",
  "setup_readiness",
  // A connected app's: an approved proposal it finds is applied by calls that are classed themselves.
  "answer_status",
];

/** The tools that are no procedure and change the workspace, or start something in it. */
export const TOOL_WRITES: string[] = [
  "propose",
  "setup_propose",
  "proposal_apply",
  "questions_answer",
  "memory_add",
  "memory_update",
  "memory_remove",
  "plugin_decide",
  "artifact_show",
  // A card in the chat.
  "jobs_show",
  "pages_build",
  "setup_steps",
  // It keeps what it found for the workspace.
  "skills_search",
  "spending_set_budget",
  "spending_set_job_limit",
  "spending_set_price",
  "spending_set_time_zone",
  // A connected app's.
  "stem_start",
  "request_approval",
];

const paths = new WeakMap<object, string>();

/** Notes each procedure's path in the router, for `changes`: a call in process may name none. */
export function notePaths(tree: object, prefix = ""): void {
  for (const [key, value] of Object.entries(tree) as [string, unknown][])
    if (isProcedure(value)) paths.set(value, `${prefix}${key}`);
    else if (value && typeof value === "object") notePaths(value, `${prefix}${key}.`);
}

/** Whether a held workspace refuses the procedure: it changes one, or isn't classed. */
export function changes(procedure: object): boolean {
  const path = paths.get(procedure) ?? "";
  return ![READS, FOR_RUNNING, APART].some((list) => list.includes(path));
}

/** Whether the tool changes the workspace: as its procedure (`path`) does, else as it is listed; one that isn't classed does. */
export const toolChanges = (tool: { name: string; path?: string }): boolean => (tool.path ? !READS.includes(tool.path) : !TOOL_READS.includes(tool.name));
