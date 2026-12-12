import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { AgentFields } from "../agents/procedures.ts";
import { plugins } from "../db/schema.ts";
import { meter } from "../telemetry/index.ts";
import { generatedPlugin, MAX_PLUGIN } from "../platform/proposals.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "../platform/call.ts";
import { AgentFrontmatter } from "./definitions.ts";

// A drafted agent: one a setup needs that can't run yet (it needs Claude Code or Codex on a
// runner, or a model), kept as a definition of the setup's generated plugin instead of dropped.
// A definition is data: it holds no right, has no agent id, and nothing can start a Job of it. It
// becomes an agent only through an approved proposal or a manager's setup (Settings › Plugins),
// on a harness picked then.

const counts = meter("platform");

/** Its plugin definition, written as the plugin's own files are, with the setup's business name and the kind of harness it needs. */
export const DraftInput = AgentFrontmatter.extend({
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
export type DraftInput = z.infer<typeof DraftInput>;

/** The most definitions of each kind a plugin holds (`definitions.ts`). */
const MAX_DRAFTS = 100;

/** Keeps the draft in the generated plugin: a draft of the same name is replaced, so a proposal made again doesn't repeat it. */
export async function draftAgent(app: PlatformApp, job: JobIdentity, input: DraftInput): Promise<ToolResult> {
  const { plugin: business, systemPrompt, ...frontmatter } = input;
  const result = await app.db.transaction(async (tx) => {
    const plugin = await generatedPlugin(tx, job, business);
    if (!plugin) return { ok: false as const, error: "The setup's plugin was removed meanwhile: propose again" };
    const others = plugin.definitions.agents.filter((d) => d.name.toLowerCase() !== input.name.toLowerCase());
    if (others.length >= MAX_DRAFTS) return { ok: false as const, error: `A setup holds at most ${MAX_DRAFTS} drafts` };
    const definitions = { ...plugin.definitions, agents: [...others, { ...frontmatter, systemPrompt }] };
    await tx
      .update(plugins)
      .set({ definitions, updatedAt: sql`now()` })
      .where(eq(plugins.id, plugin.id));
    return { ok: true as const, output: { draft: input.name, pluginId: plugin.id } };
  });
  counts.counter("dispand.setup.drafts").add(1, { "dispand.result": result.ok ? "ok" : "refused" });
  return result;
}
