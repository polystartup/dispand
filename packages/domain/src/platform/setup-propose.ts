import { everyone } from "../access/kinds.ts";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { agents, harnesses, tables, workflows } from "../db/schema.ts";
import { type DraftAgent, type DraftProblem, previewDraft, type SetupDraft } from "../plugins/setup-draft.ts";
import type { JobIdentity } from "./call.ts";
import { ProposeInput } from "./proposals.ts";

// `setup_propose`: a setup drafted outside Dispand (the plugin's skill, a person's paste), mapped to the items Stem would
// propose for it (`plugins/setup-draft.ts`) against the live workspace, then proposed as `propose` does (`createProposal`).

export const SetupProposeInput = z.object({
  outcome: ProposeInput.shape.outcome,
  difference: ProposeInput.shape.difference,
  draft: z
    .record(z.string(), z.unknown())
    .describe("The setup draft, as the Dispand plugin's skill writes it: business, tables, tools, agents, triggers, workflows and pages."),
});

/** What `createProposal` takes for it, with the agents kept as drafts, the page plans to propose once it is applied (tables and powers by name) and the draft's notes; or the draft's problems. */
export type SetupProposal =
  | { proposal: { outcome: string; difference: string; plugin: string; items: unknown[] }; drafted: string[]; pages: SetupDraft["pages"]; notes: string[] }
  | { problems: DraftProblem[] };

/**
 * Each agent's harness: Stem's own, which runs any agent, unless the agent must run code and Stem's is a model, when it is
 * a CLI of the workspace; with none, the agent is kept as a draft.
 */
async function harnessPicker(db: Db, job: JobIdentity): Promise<(agent: DraftAgent) => string | null> {
  const rows = await db.select({ id: harnesses.id, type: harnesses.type }).from(harnesses).where(eq(harnesses.workspaceId, job.workspaceId));
  const [stem] = await db.select({ harnessId: agents.harnessId }).from(agents).where(eq(agents.id, job.agentId));
  const own = rows.find((h) => h.id === stem?.harnessId);
  const cli = own?.type === "cli" ? own : rows.find((h) => h.type === "cli");
  return (agent) => (agent.harness === "cli" ? (cli?.id ?? null) : (own?.id ?? cli?.id ?? null));
}

/** The draft's tables, agents and workflows whose names the workspace already holds. */
async function clashes(db: Db, workspaceId: string, draft: { tables: { name: string }[]; agents: { name: string }[]; workflows: { name: string }[] }) {
  const taken = async (rows: Promise<{ name: string }[]>) => new Set((await rows).map((r) => r.name.toLowerCase()));
  const lower = (names: { name: string }[]) => names.map((n) => n.name.toLowerCase());
  const [t, a, w] = await Promise.all([
    taken(
      db
        .select({ name: tables.name })
        .from(tables)
        .where(and(eq(tables.workspaceId, workspaceId), isNull(tables.pluginId))),
    ),
    // Someone's private agent takes no name from anyone.
    taken(
      db
        .select({ name: agents.name })
        .from(agents)
        .where(and(eq(agents.workspaceId, workspaceId), everyone("agent"))),
    ),
    taken(
      db
        .select({ name: workflows.name })
        .from(workflows)
        .where(and(eq(workflows.workspaceId, workspaceId), everyone("workflow"), isNull(workflows.archivedAt))),
    ),
  ]);
  const problems: DraftProblem[] = [];
  const check = (kind: "tables" | "agents" | "workflows", names: { name: string }[], set: Set<string>, what: string) =>
    lower(names).forEach((name, i) => {
      if (set.has(name))
        problems.push({ path: `${kind}.${i}.name`, problem: `The workspace already has ${what} “${names[i]!.name}”: give the draft's another name` });
    });
  check("tables", draft.tables, t, "a table");
  check("agents", draft.agents, a, "an agent");
  check("workflows", draft.workflows, w, "a workflow");
  return problems;
}

/** A draft's problems as the model reads them: each with where it is. */
export const problemsText = (problems: DraftProblem[]) => `Fix the draft first: ${problems.map((p) => `${p.path}: ${p.problem}`).join("; ")}`;

/** The proposal for `input`'s draft in `job`'s workspace, or what to fix in it first. */
export async function setupProposal(db: Db, job: JobIdentity, input: z.infer<typeof SetupProposeInput>): Promise<SetupProposal> {
  const preview = previewDraft(input.draft, await harnessPicker(db, job));
  if ("problems" in preview) return preview;
  const { draft } = preview;
  // shortcut: community skills install only through Stem's own flow (skills_search, then propose), until the setup reads and pins them.
  const community = draft.agents.flatMap((a, i) => (a.communitySkills.length ? [i] : []));
  if (community.length)
    return {
      problems: community.map((i) => ({
        path: `agents.${i}.communitySkills`,
        problem: "Community skills can't be set up from a draft yet: leave them out, then find each with skills_search and propose installing it",
      })),
    };
  const problems = await clashes(db, job.workspaceId, draft);
  if (problems.length) return { problems };
  return {
    proposal: { outcome: input.outcome, difference: input.difference, plugin: preview.plugin, items: preview.items },
    drafted: preview.drafted,
    pages: draft.pages,
    notes: preview.notes,
  };
}
