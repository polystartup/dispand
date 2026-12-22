import { ORPCError } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { AgentFields } from "../agents/procedures.ts";
import { plugins } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { generatedPlugin, MAX_PLUGIN } from "../platform/proposals.ts";
import { memberProcedure } from "../rpc/context.ts";
import { meter } from "../telemetry/index.ts";
import { AgentFrontmatter } from "./definitions.ts";

// A drafted agent: one a setup needs that can't run yet (it needs Claude Code or Codex on a
// runner, or a model), kept as a definition of the setup's generated plugin instead of dropped.
// A definition is data: it holds no right, has no agent id, and nothing can start a Job of it. It
// becomes an agent only through an approved proposal or a manager's setup (Settings › Plugins),
// on a harness picked then.

const counts = meter("platform");

/** Its plugin definition, written as the plugin's own files are, with the setup's business name and the kind of harness it needs. */
export const DraftInput = AgentFrontmatter.omit({ skills: true, consults: true }).extend({
  plugin: z
    .string()
    .trim()
    .min(1)
    .max(MAX_PLUGIN)
    .describe("The setup's business name, as the proposal's plugin: the draft is kept in its plugin \"Generated: <this name>\"."),
  harness: z
    .enum(["cli", "cloud"])
    .describe('"cli" for an agent that must run code (check out, build, test): Claude Code or Codex on a runner. "cloud" for one waiting for a model.'),
  systemPrompt: AgentFields.shape.systemPrompt,
});

/** The most definitions of each kind a plugin holds (`definitions.ts`). */
const MAX_DRAFTS = 100;

/**
 * `agents.draft`: keeps the draft in the generated plugin; a draft of the same name is replaced, so a
 * proposal made again doesn't repeat it. A Job's call only, as an item of an approved proposal
 * (`platform/tools.ts`, a grant). A member's, as `agents.create` is: a definition holds no right, so a
 * member's setup keeps the agents that need what only a manager adds as drafts (`createProposal`).
 */
export const draft = memberProcedure.input(DraftInput).handler(async ({ input, context }) => {
  const job = context.job;
  if (!job) throw new ORPCError("FORBIDDEN", message("workspace.jobOnly"));
  const { plugin: business, systemPrompt, ...frontmatter } = input;
  const result = await context.db.transaction(async (tx) => {
    const plugin = await generatedPlugin(tx, { ownerId: job.ownerId, workspaceId: context.access.workspaceId }, business);
    if (!plugin) return null;
    const others = plugin.definitions.agents.filter((d) => d.name.toLowerCase() !== input.name.toLowerCase());
    if (others.length >= MAX_DRAFTS) return null;
    const definitions = { ...plugin.definitions, agents: [...others, { ...frontmatter, skills: [], consults: [], systemPrompt }] };
    await tx
      .update(plugins)
      .set({ definitions, updatedAt: sql`now()` })
      .where(eq(plugins.id, plugin.id));
    return { draft: input.name, pluginId: plugin.id };
  });
  counts.counter("dispand.setup.drafts").add(1, { "dispand.result": result ? "ok" : "refused" });
  if (!result) throw new ORPCError("BAD_REQUEST", message("plugins.draft.refused", { max: MAX_DRAFTS }));
  return result;
});
