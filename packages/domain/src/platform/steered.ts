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
  "agents_list",
  "agents_get",
  "agents_tool_ask",
  "harnesses_limits",
  "workspace_checkpoint",
  "spending_month",
  "spending_agent",
  "spending_trigger",
  "spending_job",
  "triggers_list",
  "triggers_get",
  "jobs_list",
  "jobs_get",
  "jobs_def",
  "workspace_review",
  "audit_list",
  "workflows_list",
  "tools_list",
  "tools_get",
  "tools_catalog",
  "plugins_discover",
  "plugins_preview",
  "plugins_list",
  "questions_list",
  "questions_get",
  "memory_read",
  "setup_readiness",
];

/**
 * How it asks, and what it shows its person in the conversation: `propose` stores a draft,
 * `proposal_apply` makes only approved items (each through `callPlatformTool` as that item), and
 * `artifact_show` and `jobs_show` change nothing of the workspace.
 */
const ASKING = ["propose", "proposal_apply", "artifact_show", "jobs_show"];

/** The tools a steered Job calls freely. Not listed, so asking: `questions_answer` (its answer would reach another Job), `plugin_decide`. */
export const STEERED_FREE: ReadonlySet<string> = new Set([...READS, ...ASKING]);

/** Whether a steered Job calls `name` with `input` freely: a free tool, or a call that only reads (`fields_retype`'s dry run). */
export function steeredFree(name: string, input: unknown): boolean {
  return STEERED_FREE.has(name) || (name === "fields_retype" && (input as { dryRun?: unknown }).dryRun === true);
}

/** What a steered Job is told when a call needs an approved item. */
export const STEERED_NEEDS_PROPOSAL =
  "This conversation received text from outside the workspace's settings (an agent that can't change the workspace, a skill directory or a marketplace), so every change now needs the owner's approval: list it in a proposal (propose), ask for it (request_approval with the proposal's id), then have proposal_apply make it.";

/** What a Job on a CLI harness is told of a tool whose result would steer it (`PlatformTool.steers`). */
export const STEERING_TOOL_ON_CLI =
  "This tool reads text from outside the workspace, which can't reach a Claude Code or Codex session yet: use it from a conversation on a cloud harness";
