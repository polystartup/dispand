import { firstChatTrigger } from "./chat-trigger.ts";
import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { STEM_NAME, syncPlatformSkill } from "../assistant/skill.ts";
import { agents, agentSkills, spendingLimits, triggers } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { errorKind } from "../log.ts";
import { type Message, say } from "../messages/index.ts";
import { can } from "../workspace/permissions.ts";
import { DEFAULT_STEM_BUDGET, limitsOf } from "../spending/limits.ts";
import { emitLog, inSpan, tracer } from "../telemetry/index.ts";
import type { TriggerConfig } from "../triggers/model.ts";

// Stem: an agent like the others, marked `builtIn: "assistant"`, one per workspace. It is made with the settings
// below, and they are its row's from then on: nothing puts them back. Only its place and its name are not for anyone to
// change (`assistantGuard`, for the procedures and for proposals alike).

const traces = tracer("assistant");

/** The instructions Stem is made with. A later version's reach no Stem that exists: what must keep improving goes in the platform skill. */
export const STARTING_INSTRUCTIONS = [
  `You are ${STEM_NAME}, the built-in agent of this Dispand workspace: the agent that knows how the platform works, how this workspace is configured, and the business it runs.`,
  "You answer questions about the platform, the setup and the business by reading them through your tools, and you configure the workspace by proposing changes for the owner to approve.",
].join(" ");

/**
 * The review of the workspace Stem is made with: a schedule like any other, Mondays at 09:00 in the workspace's budget
 * time zone, off until someone turns it on. One at a time: a review waiting on their answers isn't doubled by the next
 * Monday's.
 */
const REVIEW = {
  name: "Review the workspace",
  instructions:
    "Review the workspace, as your platform skill's review section says: call workspace_review, then make one proposal for each signal it gives, and ask for each with request_approval. Apply what is approved with proposal_apply. Change nothing else.",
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

/**
 * Why `actorId` may not change this agent's settings, or null when they may: Stem's instructions, tools, model and skills run in
 * everyone's chats with each person's rights, so changing them takes Change workspace settings.
 */
export async function stemChange(db: Db | Tx, workspaceId: string, actorId: string, agentId: string): Promise<Message | null> {
  const [agent] = await db.select({ builtIn: agents.builtIn }).from(agents).where(eq(agents.id, agentId));
  if (agent?.builtIn !== "assistant") return null;
  return (await can(db, workspaceId, actorId, "settings")) ? null : say("agent.guard.settings");
}

/** The workspace's Stem, with the chat `/assistant` opens (null while it has none that is on). */
export type Assistant = { agentId: string; triggerId: string | null };

/** The workspace's Stem (its row's key, `agents_one_assistant_idx`), or null when there is none yet. */
export async function findAssistant(db: Db | Tx, workspaceId: string): Promise<Assistant | null> {
  const [agent] = await db
    .select({ agentId: agents.id, triggerId: sql<string | null>`(${firstChatTrigger(db, agents.id)})` })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.builtIn, "assistant")));
  return agent ?? null;
}

/**
 * Makes the workspace's Stem for `ownerId`, who opened it first, on `harnessId`, with its platform skill (written from the build's files
 * first, `syncPlatformSkill`), its chat, its review and its budget (no person set it: theirs to change); the one there is, is given as it is. One row per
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
          // Every agent: Stem answers for the whole workspace.
          consultMode: "auto",
          // So the questions of its scheduled Jobs, which nobody started, reach whoever set them up. Anyone else, only
          // once they are picked.
          escalateMode: "whitelist",
          builtIn: "assistant",
        })
        .onConflictDoNothing()
        .returning({ id: agents.id });
      if (made) {
        const agentId = made.id;
        const packageId = await syncPlatformSkill(tx, workspaceId, ownerId);
        await tx.insert(agentSkills).values({ agentId, packageId });
        const review: TriggerConfig = { kind: "schedule", cron: "0 9 * * 1", timezone: (await limitsOf(tx, workspaceId)).timeZone };
        await tx.insert(triggers).values([
          { id: newId("trigger"), ownerId, agentId, kind: "manual", name: "Chat", instructions: "", config: { kind: "manual", placement: "chat" } },
          // Off, so no time to fire: turning it on computes its next Monday (`scheduleColumns`).
          { id: newId("trigger"), ownerId, agentId, kind: "schedule", ...REVIEW, config: review, enabled: false, concurrency: "one-at-a-time" },
        ]);
        const { cents: amountCents, period } = DEFAULT_STEM_BUDGET;
        await tx.insert(spendingLimits).values({ id: newId("limit"), workspaceId, kind: "budget", scope: "agent", agentId, period, amountCents });
        emitLog("assistant", "info", "assistant.created", { "dispand.agent.id": agentId });
      }
      const assistant = (await findAssistant(tx, workspaceId))!;
      span.setAttributes({ "dispand.agent.id": assistant.agentId, "dispand.result": made ? "created" : "existing" });
      return assistant;
    }),
  );
}
