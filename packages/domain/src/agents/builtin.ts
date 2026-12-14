import { firstChatTrigger } from "./chat-trigger.ts";
import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { STEM_NAME, syncPlatformSkill } from "../assistant/skill.ts";
import { agents, agentSkills, triggers } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { errorKind } from "../log.ts";
import { type Message, say } from "../messages/index.ts";
import { emitLog, inSpan, tracer } from "../telemetry/index.ts";
import type { TriggerConfig } from "../triggers/model.ts";
import { DEFAULT_TIMEZONE } from "../workflows/schedule.ts";

// Stem: an agent like the others, marked `builtIn: "assistant"`, one per person in each workspace they open. It is made
// with the settings below, and they are its row's from then on: nothing puts them back. Only its place and its name are
// not its person's to change (`assistantGuard`, for the procedures and for proposals alike).

const traces = tracer("assistant");

/** The instructions Stem is made with. A later version's reach no Stem that exists: what must keep improving goes in the platform skill. */
export const STARTING_INSTRUCTIONS = [
  `You are ${STEM_NAME}, the built-in agent of this Dispand workspace: the agent that knows how the platform works, how this workspace is configured, and the business it runs.`,
  "You answer questions about the platform, the setup and the business by reading them through your tools, and you configure the workspace by proposing changes for the owner to approve.",
].join(" ");

/**
 * Stem's review of the workspace: a schedule, Mondays at 09:00, made off. Turning it on is its
 * person's (the switch on Stem's page sets their time zone then). One at a time: a review waiting
 * on their answers isn't doubled by the next Monday's.
 */
export const REVIEW = {
  name: "Review the workspace",
  instructions:
    "Review the workspace, as your platform skill's review section says: call workspace_review, then make one proposal for each signal it gives, and ask for each with request_approval. Apply what is approved with proposal_apply. Change nothing else.",
  config: { kind: "schedule", cron: "0 9 * * 1", timezone: DEFAULT_TIMEZONE } satisfies TriggerConfig,
};

/** Why this change of the agent can't be made, or null when it can: Stem is neither deleted nor renamed. */
export async function assistantGuard(db: Db | Tx, workspaceId: string, agentId: string, change: "delete" | { name: string }): Promise<Message | null> {
  const [agent] = await db
    .select({ builtIn: agents.builtIn, name: agents.name })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId)));
  if (agent?.builtIn !== "assistant") return null;
  if (change === "delete") return say("agent.guard.delete");
  return change.name === agent.name ? null : say("agent.guard.rename");
}

/** Why this trigger can't be deleted, or null when it can: Stem's review is only turned off. */
export async function reviewGuard(db: Db | Tx, workspaceId: string, triggerId: string): Promise<Message | null> {
  const [trigger] = await db
    .select({ builtIn: triggers.builtIn })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(eq(triggers.id, triggerId), eq(agents.workspaceId, workspaceId)));
  return trigger?.builtIn === "review" ? say("agent.guard.reviewDelete") : null;
}

/** The person's Stem in the workspace, with the chat `/assistant` opens (null while it has none that is on) and its review. */
export type Assistant = { agentId: string; triggerId: string | null; reviewTriggerId: string | null };

/** The person's Stem in the workspace (its row's key, `agents_one_assistant_idx`), or null when there is none yet. */
export async function findAssistant(db: Db | Tx, ownerId: string, workspaceId: string): Promise<Assistant | null> {
  // One statement: the agent with its chat and its review (`triggers_one_review_idx`: one at most).
  const [agent] = await db
    .select({
      agentId: agents.id,
      triggerId: sql<string | null>`(${firstChatTrigger(db, agents.id)})`,
      reviewTriggerId: sql<string | null>`(${db
        .select({ id: triggers.id })
        .from(triggers)
        .where(and(eq(triggers.agentId, agents.id), eq(triggers.builtIn, "review")))})`,
    })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.ownerId, ownerId), eq(agents.builtIn, "assistant")));
  return agent ?? null;
}

/**
 * Makes the person's Stem in the workspace, on `harnessId`, with its platform skill (written from the build's files
 * first, `syncPlatformSkill`), its chat and its review; the one there is, is given as it is. One row per person and
 * workspace whatever runs it at once (the partial unique index). `harnessId` must be the workspace's: the caller checks it.
 */
export async function ensureAssistant(db: Db, ownerId: string, harnessId: string, workspaceId: string): Promise<Assistant> {
  return inSpan(traces, "assistant.ensure", {}, errorKind, (span) =>
    db.transaction(async (tx) => {
      const [made] = await tx
        .insert(agents)
        .values({
          id: newId("agent"),
          ownerId,
          workspaceId,
          name: STEM_NAME,
          harnessId,
          systemPrompt: STARTING_INSTRUCTIONS,
          bundles: ["data", "configure"],
          allTables: true,
          selfLearning: ["workspace"],
          // Every agent its side allows: Stem answers for the whole workspace.
          consultMode: "auto",
          builtIn: "assistant",
        })
        .onConflictDoNothing()
        .returning({ id: agents.id });
      if (made) {
        const agentId = made.id;
        const packageId = await syncPlatformSkill(tx, workspaceId, ownerId);
        await tx.insert(agentSkills).values({ agentId, packageId });
        await tx.insert(triggers).values([
          { id: newId("trigger"), ownerId, agentId, kind: "manual", name: "Chat", instructions: "", config: { kind: "manual", placement: "chat" } },
          // Off, so no time to fire: turning it on computes its next Monday (`scheduleColumns`).
          { id: newId("trigger"), ownerId, agentId, kind: "schedule", ...REVIEW, enabled: false, concurrency: "one-at-a-time", builtIn: "review" },
        ]);
        emitLog("assistant", "info", "assistant.created", { "dispand.agent.id": agentId });
      }
      const assistant = (await findAssistant(tx, ownerId, workspaceId))!;
      span.setAttributes({ "dispand.agent.id": assistant.agentId, "dispand.result": made ? "created" : "existing" });
      return assistant;
    }),
  );
}
