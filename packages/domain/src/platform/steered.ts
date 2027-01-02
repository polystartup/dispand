// What a steered Job (`engine/steering.ts`) may still call without an item of an approved
// proposal: reads, and the tools through which it asks. Every other tool of Dispand's, a write
// or not, needs that item once the Job is steered (`callPlatformTool`). Listed by name, so a new
// tool asks until it is listed here (`steered.test.ts` makes each one be classified).

/** Reads: they change nothing. */
const READS = [
  "tables_list",
  "tables_get",
  "rows_list",
  "rows_get",
  "rows_summary",
  "agents_list",
  "agents_get",
  "agents_tool_ask",
  "agents_record",
  "harnesses_limits",
  "workspace_checkpoint",
  "workspace_teams",
  "spending_month",
  "spending_agent",
  "spending_trigger",
  "spending_job",
  "triggers_list",
  "triggers_get",
  "jobs_list",
  "jobs_get",
  "jobs_def",
  "jobs_did",
  "workspace_review",
  "audit_list",
  "workflows_list",
  "workflows_get",
  "pages_list",
  "pages_get",
  "tools_list",
  "tools_get",
  "tools_catalog",
  "starters_get",
  "plugins_discover",
  "plugins_preview",
  // It sends words outside, to the directory the server names, without an approval, as we decided: keywords only,
  // each shown in the conversation (docs/security/plugins.md). It changes nothing but the directory skills it read.
  "skills_search",
  "plugins_list",
  "questions_list",
  "questions_get",
  "memory_read",
  "skills_read",
  "files_read",
  "files_search",
  "setup_readiness",
];

/**
 * How it asks, and what it shows its person in the conversation: `propose` and `setup_propose` store a draft,
 * `proposal_apply` makes only approved items (each through `callPlatformTool` as that item), and
 * `artifact_show`, `jobs_show`, `jobs_wait`, `setup_steps` and `files_save` (a file handed over in the conversation, kept as the Job's) change nothing of the workspace,
 * nor `notes_leave` (a note to its person, shown as plain text naming the agent and its Job: docs/security/agents.md) or `report_proof`
 * (a claim on its own Job, shown as its words), nor `check_now` (its trigger's own check, as its end runs it, whose result steers the
 * Job as it arrives); `notes_propose` stores a draft.
 * `settle_call` says what came of the Job's own call whose answer was lost, in its own run's record: a call it lets out again still goes
 * through its normal path, so a steered Job still proposes it. * `decide_check` (a decider's Job, always steered by the check output it reads) gives only tries the check must still pass, and its
 * guidance reaches only the Job it decides for, which that output steered already (`engine/check-decider.ts`).
 */
const ASKING = [
  "propose",
  "setup_propose",
  "proposal_apply",
  "artifact_show",
  "jobs_show",
  "jobs_wait",
  "setup_steps",
  "files_save",
  "notes_leave",
  "report_proof",
  "check_now",
  "notes_propose",
  "settle_call",
  "decide_check",
];

/** The tools a steered Job calls freely. Not listed, so asking: `questions_answer` (its answer would reach another Job), `plugin_decide`. */
export const STEERED_FREE: ReadonlySet<string> = new Set([...READS, ...ASKING]);

/** Whether a steered Job calls `name` with `input` freely: a free tool, or a call that only reads (a dry run, of `fields_retype` or `rows_import_file`). */
export function steeredFree(name: string, input: unknown): boolean {
  return STEERED_FREE.has(name) || ((name === "fields_retype" || name === "rows_import_file") && (input as { dryRun?: unknown }).dryRun === true);
}

/** What a steered Job is told when a call needs an approved item. */
export const STEERED_NEEDS_PROPOSAL =
  "This conversation is a trial of its trigger, or received text from outside the workspace's settings (an agent that can't change the workspace, a skill directory or a marketplace), so every change now needs the owner's approval. Ask for them together, not one by one: read what you still need, then list every change this request still needs (tables, fields, rows, agents, triggers, memory) in one proposal (propose), ask for it once (request_approval with the proposal's id), then have proposal_apply make it.";

/** What a steered Job that can't propose is told of a change: stored as it called it, for its person to approve (`proposeCall`). */
export const steeredAsks = (proposalId: string): string =>
  `This conversation is a trial of its trigger, or received text from outside the workspace's settings (an agent that can't change the workspace, a skill directory or a marketplace), so this change waits for its person's approval. Ask for it: call request_approval (in Claude Code it is mcp__dispand__request_approval, not a tool of the job server) with a message saying why, and proposal: "${proposalId}"; the person sees this exact change. Once approved, make this same call again, exactly as you did: it runs once.`;

/** What a steered Job that can't propose is told of a change no proposal can hold (an answer to another Job, a hand-off's decision). */
export const STEERED_REFUSED =
  "This conversation is a trial of its trigger, or received text from outside the workspace's settings (an agent that can't change the workspace, a skill directory or a marketplace), so this can't be done in it: tell its person what you would have done.";

/** What a case run is told of its first change: it is over (`Engine.stopCase`). */
export const CASE_STOPPED = "This Job runs a saved case, to show what you would do: it stops at this change, which was not made.";

/** What a Job on a CLI harness is told of a tool whose result would steer it (`PlatformTool.steers`). */
export const STEERING_TOOL_ON_CLI =
  "This tool reads text from outside the workspace, which can't reach a Claude Code or Codex session yet: use it from a conversation on a cloud harness";
