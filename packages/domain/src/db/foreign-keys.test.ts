import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { testDb } from "../runners/test-support.ts";

// A foreign key says a row exists, not that it is of the same workspace: two rows of different
// workspaces can name each other. Every foreign key between workspace rows is listed here with
// what keeps both ends in one workspace:
// - child: the row has no workspace of its own and this key names the row it belongs to;
// - written: the row takes its workspace, or the id, from the row it names when it is written;
// - checked: the code that matches the two workspaces, at the write or at each use;
// - one workspace: written only by procedures that admit the install's one workspace, until they
//   are gated by workspace role.
// A new key fails until it is listed, and a listed key that is gone fails too.

type Kind = "child" | "written" | "checked" | "one workspace";
/** "table.column → parent": [kind, where]. */
const LISTED: Record<string, [Kind, string]> = {
  "agent_consults.agent_id → agents": ["child", "the agent's list"],
  "agent_escalations.agent_id → agents": ["child", "the agent's list"],
  "agent_consults.consulted_id → agents": ["checked", "pairProblem"],
  "agent_tool_decisions.agent_id → agents": ["child", "the agent's choices"],
  "agent_tool_decisions.tool_id → tools": ["checked", "writePermission, saveChosenTools"],
  "agent_native_plugins.agent_id → agents": ["child", "the agent's native plugins"],
  "agent_native_plugins.plugin_id → plugins": ["checked", "setNativePlugins, toolingOf"],
  "agent_skills.agent_id → agents": ["child", "the agent's packages"],
  "agent_skills.package_id → skill_packages": ["checked", "skillsAndTools"],
  "agent_tools.agent_id → agents": ["child", "the agent's tools"],
  "agent_tools.tool_id → tools": ["checked", "toolingOf"],
  "job_helpers.run_id → runs": ["child", "the Job's helpers"],
  "job_helpers.step_run_id → step_runs": ["written", "helperReported: the step whose session reported it, of the same run"],
  "job_narrowings.run_id → runs": ["child", "that the Job holds private code"],
  "run_limits.run_id → runs": ["child", "the restricted items the run used"],
  "access_grants.team_id → teams": ["checked", "checkSubjects: a team of the item's workspace; imports/write.ts: the archive's own teams"],
  "job_repositories.run_id → runs": ["child", "the repositories the Job opened"],
  "job_repositories.tool_id → tools": ["checked", "openRepository: one of the Job's own tools"],
  "staged_pushes.run_id → runs": ["child", "the pushes the Job staged"],
  "staged_pushes.tool_id → tools": ["checked", "servePush: the tool that opened the repository (grantOf)"],
  "published_branches.tool_id → tools": ["written", "recordPublished: the staged push's tool"],
  "published_branches.agent_id → agents": ["written", "recordPublished: the staged push's Job's agent"],
  "published_branches.run_id → runs": ["written", "recordPublished: the staged push's Job"],
  "agents.harness_id → harnesses": ["checked", "sessionHarness"],
  "agents.plugin_id → plugins": ["one workspace", "plugins/setup.ts"],
  "artifact_consents.artifact_id → artifacts": ["child", "who lets the artifact run"],
  "artifacts.message_id → messages": ["written", "artifacts/show.ts: the Job's own message"],
  "artifacts.run_id → runs": ["child", "the Job's artifacts"],
  "artifacts.step_run_id → step_runs": ["written", "artifacts/show.ts: the Job's own step"],
  "attachment_texts.attachment_id → attachments": ["written", "readNewTexts: the file's workspace"],
  "attachments.job_id → runs": ["written", "keepJobFiles: the run's workspace"],
  "attachments.table_id → tables": ["checked", "lockAttachments"],
  "cases.agent_id → agents": ["written", "jobs/cases.ts: the Job's agent, locked in the caller's workspace"],
  "cases.source_run_id → runs": ["written", "jobs/cases.ts: a Job of the caller's workspace"],
  "chat_queue.run_id → runs": ["child", "the run's queue"],
  "notes.run_id → runs": ["child", "the Job's notes"],
  "chat_queue.step_run_id → step_runs": ["written", "Engine.sendChat: the run's chat step"],
  "cloud_sessions.step_run_id → step_runs": ["child", "the step's session"],
  "event_fires.event_id → events": ["checked", "Scheduler: events of the trigger's agent's workspace"],
  "event_fires.run_id → runs": ["written", "Engine.createJob: the trigger's agent's workspace"],
  "event_fires.trigger_id → triggers": ["child", "the trigger's fires"],
  "take_decisions.trigger_id → triggers": ["child", "the trigger's last pick"],
  "take_rows.event_id → events": ["written", "takeOne: the latest change of the row its Job was taken for, of the trigger's table"],
  "take_rows.run_id → runs": ["written", "takeOn: the Job its trigger's agent made for the row"],
  "take_rows.trigger_id → triggers": ["child", "the trigger's work list"],
  "conversation_reads.conversation_id → runs": ["child", "the conversation's reads"],
  "events.root_id → roots": ["written", "recordJobEvent: the run's root and workspace"],
  "fields.references_table_id → tables": ["checked", "writeRow: a referenced row's table"],
  "fields.table_id → tables": ["child", "the table's fields"],
  "harnesses.runner_id → runners": ["checked", "sessionHarness"],
  "memories.agent_id → agents": ["checked", "scopeExists"],
  "memories.table_id → tables": ["checked", "scopeExists"],
  "memory_revisions.memory_id → memories": ["child", "the entry's revisions"],
  "model_prices.harness_id → harnesses": ["child", "the harness's prices"],
  "message_parts.message_id → messages": ["child", "the message's parts"],
  "messages.run_id → runs": ["child", "the run's transcript"],
  "messages.step_run_id → step_runs": ["written", "the run's own step"],
  "plugin_conflicts.plugin_id → plugins": ["child", "the plugin's conflicts"],
  "plugin_conflicts.run_id → runs": ["written", "handToStem: the Stem Job it makes"],
  "plugin_readings.plugin_id → plugins": ["child", "the plugin's readings"],
  "plugin_readings.run_id → runs": ["written", "readNotes: the reading Job it makes"],
  "plugin_files.plugin_id → plugins": ["child", "the plugin's files"],
  "plugin_native_files.plugin_id → plugins": ["child", "the plugin's native files"],
  "plugins.marketplace_id → marketplaces": ["one workspace", "plugins/procedures.ts"],
  "poll_items.run_id → runs": ["written", "Engine.createJob: the trigger's agent's workspace"],
  "poll_items.trigger_id → triggers": ["child", "the trigger's items"],
  "held_deliveries.trigger_id → triggers": ["child", "the trigger's deliveries, while its workspace was held"],
  "polls.trigger_id → triggers": ["child", "the trigger's polls"],
  "proposals.run_id → runs": ["child", "the Job's proposals"],
  "questions.addressee_agent_id → agents": ["checked", "pairProblem, before a consult opens"],
  "questions.consult_run_id → runs": ["written", "Engine.createJob: the asking run's root"],
  "questions.decides → questions": ["written", "Consulting.openDecision: the end-of-tries Question of the same run"],
  "questions.root_id → roots": ["written", "the run's root"],
  "questions.run_id → runs": ["child", "the run's questions"],
  "questions.spending_id → spending": ["child", "a run-less item's spending row"],
  "questions.plugin_id → plugins": ["child", "a plugin scan's notice (pluginScanNotice checks the plugin is the workspace's)"],
  "questions.step_run_id → step_runs": ["written", "the run's own step"],
  "setup_steps.run_id → runs": ["child", "the conversation's steps"],
  "rows.table_id → tables": ["child", "the table's rows"],
  "runner_pair_requests.runner_id → runners": ["written", "approvePairing: the runner it creates in the approver's workspace"],
  "subscription_challenges.runner_id → runners": ["checked", "startEnrollment: a runner of the caller's workspace"],
  "subscription_enrollments.runner_id → runners": ["checked", "confirmEnrollment: the challenge's runner and workspace"],
  "subscription_limits.enrollment_id → subscription_enrollments": ["written", "RunnerHub.personalLimits: the workspace copied from the enrollment it names"],
  "personal_grants.runner_id → runners": ["written", "issueGrant: the step's runner, its enrollment's"],
  "personal_grants.step_run_id → step_runs": ["written", "issueGrant: the step, its run's workspace"],
  "runs.agent_id → agents": ["written", "Engine.createJob: the agent's workspace"],
  "runs.rerun_of → runs": ["written", "jobs/rerun.ts: the failed Job, of the trigger the new Job is made from"],
  "runs.conversation_id → runs": ["written", "Engine.createJob, Engine.createRun: itself, or a consult's asking run, in the same workspace"],
  "runs.root_id → roots": ["checked", "Engine.createJob"],
  "runs.trigger_id → triggers": ["written", "Engine.createJob: the trigger of its agent"],
  "runs.workflow_id → workflows": ["written", "Engine.createRun: the workflow's workspace"],
  "schedule_fires.run_id → runs": ["written", "Engine.createRun: the workflow's workspace"],
  "schedule_fires.workflow_id → workflows": ["child", "the workflow's fires"],
  "schedules.workflow_id → workflows": ["child", "the workflow's schedule"],
  "skill_file_upstream.package_id → skill_packages": ["child", "the package's files"],
  "skill_files.package_id → skill_packages": ["child", "the package's files"],
  "agent_tables.agent_id → agents": ["child", "the agent's tables"],
  "agent_tables.table_id → tables": ["checked", "ownTables, joinCreatedTable"],
  "skill_package_tools.package_id → skill_packages": ["child", "the package's required tools"],
  "skill_package_tools.tool_id → tools": ["checked", "requireTools"],
  "skill_packages.plugin_id → plugins": ["one workspace", "plugins/setup.ts"],
  "skills.package_id → skill_packages": ["child", "the package's skills"],
  "spending_limits.agent_id → agents": ["written", "an agent's limits take the agent's workspace"],
  "spending_reservations.spending_id → spending": ["written", "decide: the step's workspace's spending row"],
  "step_runs.harness_id → harnesses": ["checked", "agentHarnesses, sessionHarness"],
  "step_runs.run_id → runs": ["child", "the run's steps"],
  "team_members.team_id → teams": ["child", "the team's people"],
  "team_permissions.team_id → teams": ["child", "what the team holds"],
  "tool_effects.run_id → runs": ["written", "startEffect: the Job's own workspace, read from its row"],
  "tables.parent_field_id → fields": ["written", "a field of the table itself"],
  "tables.plugin_id → plugins": ["one workspace", "plugins/setup.ts"],
  "tool_sign_in_agents.agent_id → agents": [
    "checked",
    "signInFor: the agent of a run that calls its workspace's tool; removeAllowedAgent: the agent of a poll of that tool",
  ],
  "tool_sign_in_agents.sign_in_id → tool_sign_ins": ["child", "the sign-in's agents"],
  "tool_sign_ins.tool_id → tools": ["written", "ownSignIn: the tool's workspace"],
  "tools.plugin_id → plugins": ["one workspace", "plugins/setup.ts"],
  "tools.runner_id → runners": ["checked", "runnerServers: only the session's runner"],
  "trigger_fires.run_id → runs": ["written", "Engine.createJob: the trigger's agent's workspace"],
  "trigger_fires.trigger_id → triggers": ["child", "the trigger's fires"],
  "triggers.agent_id → agents": ["child", "the agent's triggers"],
  "triggers.plugin_id → plugins": ["one workspace", "plugins/setup.ts"],
  "page_pins.page_id → pages": ["child", "the page's pins"],
  "page_requests.page_id → pages": ["written", "approvalsAsk: the page whose version asks, read in its workspace"],
  "questions.page_request_id → page_requests": ["child", "a page request's Approval"],
  "page_request_stops.page_id → pages": ["written", "stopRequests: the page of a request its addressee read in their workspace"],
  "page_versions.agent_id → agents": ["written", "buildPage: the agent of the Job that proposed it"],
  "page_versions.page_id → pages": ["child", "the page's versions"],
  "waits.run_id → runs": ["written", "Engine.waitFor: the Job's own run, its workspace taken from it"],
  "waits.step_run_id → step_runs": ["written", "Engine.waitFor: the Job's own step"],
  "widgets.page_id → pages": ["child", "the page's widgets"],
  "widgets.table_id → tables": ["checked", "checkConfig (pages)"],
  "widgets.trigger_id → triggers": ["one workspace", "pages/procedures.ts"],
  "widgets.workflow_id → workflows": ["one workspace", "pages/procedures.ts"],
  "workflow_versions.workflow_id → workflows": ["child", "the workflow's versions"],
};

// Not workspace rows: people, organizations, workspaces themselves, a person's devices, and Better Auth's
// tables (its OAuth provider's too: a connector grant names its workspace, `connector_grants`).
const OUTSIDE = new Set([
  "user",
  "account",
  "session",
  "verification",
  "two_factor",
  "oauth_client",
  "oauth_resource",
  "oauth_client_resource",
  "oauth_access_token",
  "oauth_refresh_token",
  "oauth_consent",
  "oauth_client_assertion",
  "organizations",
  "organization_members",
  "workspaces",
  "push_subscriptions",
  "push_deliveries",
  "push_failure_deliveries",
  "note_push_deliveries",
  "push_keys",
  "notification_settings",
  "email_deliveries",
  "email_failure_deliveries",
]);

test("every foreign key between workspace tables is listed with what keeps it in one workspace", async () => {
  const db = await testDb();
  const result = await db.execute(sql`
    select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent,
      (select string_agg(a.attname, ',') from pg_attribute a where a.attrelid = c.conrelid and a.attnum = any(c.conkey)) as cols
    from pg_constraint c where c.contype = 'f'`);
  const { rows } = result as { rows: { child: string; parent: string; cols: string }[] };
  const keys = rows
    .map((r) => ({ child: r.child.replaceAll('"', ""), parent: r.parent.replaceAll('"', ""), cols: r.cols }))
    .filter((r) => !OUTSIDE.has(r.child) && !OUTSIDE.has(r.parent))
    .map((r) => `${r.child}.${r.cols} → ${r.parent}`)
    .sort();
  expect(keys.filter((k) => !(k in LISTED))).toEqual([]);
  expect(Object.keys(LISTED).filter((k) => !keys.includes(k))).toEqual([]);
});
