import type { PlatformTool } from "../platform/tools.ts";
import { AuditId, type AuditResource } from "./model.ts";

// What a platform call's Audit row is about. The type comes from the tool alone; the id only
// from what the server verified: what the call created, or the id its successful output names.
// A refused or failed call names no id: its input may be any string the agent wrote.

/** Each tool's resource, by its procedure path's first segment, or its name's for a tool that is no procedure. */
export const RESOURCE_OF: Record<string, AuditResource> = {
  tables: "table",
  rows: "row",
  fields: "field",
  agents: "agent",
  harnesses: "harness",
  workspace: "workspace",
  triggers: "trigger",
  jobs: "job",
  // The workspace's workflows: no resource type of their own yet; a save names the workflow's id.
  workflows: "workspace",
  tools: "tool",
  plugins: "plugin",
  marketplaces: "marketplace",
  // Audit's own list: the workspace's record.
  audit: "workspace",
  // The spending reads: the workspace's budgets.
  spending: "budget",
  propose: "proposal",
  proposal: "proposal",
  questions: "question",
  memory: "memory",
  // `plugin_decide`: a Stem Job's decision on one of a plugin's fields.
  plugin: "plugin",
  // `notes_propose`, by its whole name: the fix a reading Job drafted (`notes` is `notes_leave`'s).
  notes_propose: "proposal",
  // `artifact_show`: the artifact it stored.
  artifact: "artifact",
  // `pages_build`: the page it made.
  pages: "page",
  // `setup_readiness`, `setup_steps`: what the Job's own conversation sets up.
  setup: "job",
  // `setup_propose`, by its whole name: the proposal it makes, as `propose`'s.
  setup_propose: "proposal",
  // The workspace's teams, by the tools' whole names.
  workspace_teams: "team",
  workspace_create_team: "team",
  workspace_update_team: "team",
  workspace_delete_team: "team",
  // `skills_search`: a search of the skill directory, outside the workspace: no row of its own.
  skills: "workspace",
  // `files_read`: a file the Job read, named in its details. `files_search`: how many it found.
  files: "job",
  // `starters_get`: the setups Dispand ships, the same for every workspace: no row of their own.
  starters: "workspace",
  // `notes_leave`: a note the Job left its person, named by its id in its details.
  notes: "job",
  // `settle_call`: one of the Job's own calls whose answer was lost (its `tool.settled` row names the tool).
  settle: "job",
  // `report_proof`: a claim on the Job's own proof.
  report: "job",
  // `check_now`: an early check on the Job's own proof.
  check: "job",
  // `decide_check`: the decider's Job, deciding the check of the Job it was opened for (`engine/check-decider.ts`).
  decide: "job",
};

/** The key `RESOURCE_OF` holds for a tool. */
export function resourceKey(tool: PlatformTool): string {
  return (tool.path ? tool.path.split(".") : tool.name.split("_"))[0]!;
}

const idIn = (value: unknown, key: string): string | null => {
  const id = (value as Record<string, unknown> | null)?.[key];
  return AuditId.safeParse(id).success ? (id as string) : null;
};

/** The row's resource. `output`: undefined unless the call succeeded. */
export function auditResource(tool: PlatformTool, input: unknown, output: unknown): { type: AuditResource; id: string | null } {
  const type = RESOURCE_OF[tool.name] ?? RESOURCE_OF[resourceKey(tool)] ?? "workspace";
  if (output === undefined) return { type, id: null };
  const created = tool.creates?.id(output) ?? null;
  // `proposal_apply` succeeded: the proposal it named is one of the Job's, approved.
  const id =
    created ??
    idIn(output, "id") ??
    idIn(output, "proposalId") ??
    idIn(output, "artifactId") ??
    (tool.name === "proposal_apply" ? idIn(input, "proposalId") : null);
  return { type, id: id !== null && AuditId.safeParse(id).success ? id : null };
}
