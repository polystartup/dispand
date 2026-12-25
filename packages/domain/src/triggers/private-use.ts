import { ORPCError } from "@orpc/server";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { skillsAndTools } from "../agents/skills-and-tools.ts";
import type { Db, Tx } from "../db/client.ts";
import { agentSkills, agentTools, skillPackageTools, tools, type TriggerAccess, triggers } from "../db/schema.ts";
import { lockTriggers } from "../engine/step-rows.ts";
import { type Message, message, say } from "../messages/index.ts";
import type { TriggerConfig } from "./model.ts";

// When a trigger uses a private account, whose, and who may see it then. The use is its owner's to open, in their own name; whether
// it still holds is read at each use (`ownTrigger`, `runners/grants.ts`).

/** The tool of private accounts a poll reads; null for one of a shared account and for any other trigger. */
export async function privatePolled(tx: Db | Tx, config: TriggerConfig): Promise<string | null> {
  if (config.kind !== "poll") return null;
  const [tool] = await tx
    .select({ id: tools.id })
    .from(tools)
    .where(and(eq(tools.id, config.toolId), eq(tools.signInMode, "private")));
  return tool?.id ?? null;
}

/** Whether the agent has a tool of private accounts. */
export async function holdsPrivate(tx: Db | Tx, agentId: string): Promise<boolean> {
  const ids = (await skillsAndTools(tx, agentId)).tools.map((t) => t.toolId);
  if (!ids.length) return false;
  const [held] = await tx
    .select({ id: tools.id })
    .from(tools)
    .where(and(inArray(tools.id, ids), eq(tools.signInMode, "private")))
    .limit(1);
  return !!held;
}

/** Whether an agent had one, with these tools and skill packages: read once its packages are held, as its new ones are given. */
export async function heldPrivate(tx: Db | Tx, had: { toolIds: string[]; skillPackageIds: string[] }): Promise<boolean> {
  const required = tx.select({ id: skillPackageTools.toolId }).from(skillPackageTools).where(inArray(skillPackageTools.packageId, had.skillPackageIds));
  const [held] = await tx
    .select({ id: tools.id })
    .from(tools)
    .where(and(eq(tools.signInMode, "private"), or(inArray(tools.id, had.toolIds), inArray(tools.id, required))))
    .limit(1);
  return !!held;
}

/** Whether a trigger uses a private account: it polls one, or its agent has a tool of them. A chat's Jobs are whoever writes there, each with their own. */
export const usesPrivate = async (tx: Db | Tx, agentId: string, config: TriggerConfig): Promise<boolean> =>
  !isChat(config) && ((await privatePolled(tx, config)) !== null || (await holdsPrivate(tx, agentId)));

/**
 * What a trigger's owner alone is told of one that uses their private account and is open to the workspace: that others may change
 * what it reads there. Null for anyone else, a Job included, and for any other trigger.
 */
export function sharedUse(reader: { ownerId: string; job?: unknown }, t: Use & { ownerId: string | null }, uses: boolean): Message | null {
  if (!uses || reader.job || t.access !== "workspace" || t.ownerId !== reader.ownerId || t.privateOpenedBy !== t.ownerId) return null;
  return say("triggers.sharedUse");
}

/** Whether it runs without its owner's private account, whose use they haven't opened: told to them alone, never to a Job, as only they open it (`triggers.allowAccount`). */
export const unopenedUse = (reader: { ownerId: string; job?: unknown }, t: Use & { ownerId: string | null }, uses: boolean): boolean =>
  uses && !reader.job && t.ownerId === reader.ownerId && t.privateOpenedBy !== t.ownerId;

/** A chat's Jobs are whoever writes there, each with their own account: the trigger uses none. */
export const isChat = (config: TriggerConfig) => config.kind === "manual" && config.placement === "chat";

type Use = { access: TriggerAccess; privateOpenedBy: string | null };

/**
 * A trigger's access and private use after a save, in the save's transaction (`previous`: as stored, null for a new one). It uses a
 * private account when it polls one or its agent has a tool of them. As it starts to, by its owner's own save (`person`: the caller, or
 * who approved a Job's item), the use is opened in their name and it is private, unless they ask for the workspace; asking for
 * `private` opens it too, after it ended. It ends as the owner changes, as it polls another account, or with the sign-in it was opened for (`endUse`): never as its agent changes, whose
 * calls their owner allows apart (`tools/ask-later.ts`). Only its owner
 * changes its access, or points it at a private account: refused to anyone else, from every door.
 */
export async function privateUseAfter(
  tx: Tx,
  previous: (Use & { ownerId: string | null; config: TriggerConfig }) | null,
  next: { agentId: string; config: TriggerConfig; ownerId: string | null; person: string | null; asked: TriggerAccess | undefined },
): Promise<Use> {
  const { agentId, config, ownerId, person, asked } = next;
  const owns = person !== null && person === ownerId;
  const polled = await privatePolled(tx, config);
  const moved = previous !== null && polled !== (await privatePolled(tx, previous.config));
  if (moved && polled !== null && !owns) throw new ORPCError("FORBIDDEN", message("triggers.ownAccount"));
  const uses = await usesPrivate(tx, agentId, config);
  const starts = uses && (!previous || moved || isChat(previous.config));
  const now = previous?.access ?? (uses ? "private" : "workspace");
  if (asked !== undefined && asked !== now && !owns) throw new ORPCError("FORBIDDEN", message("triggers.ownAccess"));
  const access = asked ?? (starts && owns ? "private" : now);
  if (owns && uses && (starts || asked === "private")) return { access, privateOpenedBy: person };
  const ended = previous && (ownerId !== previous.ownerId || moved);
  return { access, privateOpenedBy: ended ? null : (previous?.privateOpenedBy ?? null) };
}

/**
 * These private sign-ins ended, or gave way to another account: the use their person opened on their triggers of that tool, a poll of it or
 * any on an agent that has it, ends with them. Only they open it again, for the account they have then (`triggers.allowAccount`).
 */
export async function endUse(tx: Tx, signIns: { toolId: string; userId: string }[]): Promise<void> {
  if (!signIns.length) return;
  const ofTool = (toolId: string) =>
    or(
      and(eq(triggers.kind, "poll"), sql`${triggers.config} ->> 'toolId' = ${toolId}`),
      inArray(triggers.agentId, tx.select({ id: agentTools.agentId }).from(agentTools).where(eq(agentTools.toolId, toolId))),
      inArray(
        triggers.agentId,
        tx
          .select({ id: agentSkills.agentId })
          .from(agentSkills)
          .innerJoin(skillPackageTools, eq(skillPackageTools.packageId, agentSkills.packageId))
          .where(eq(skillPackageTools.toolId, toolId)),
      ),
    );
  const opened = or(...signIns.map((s) => and(eq(triggers.privateOpenedBy, s.userId), ofTool(s.toolId))));
  await tx
    .update(triggers)
    .set({ privateOpenedBy: null })
    .where(inArray(triggers.id, lockTriggers(tx, opened, "no key update")));
}

/**
 * The agent was just given its first tool of private accounts by `person`: their own triggers on it start using theirs, as by a save of
 * each. Anyone else's stay as they are, and use none until their owner opens it. Gives those it changed.
 */
export function openTheirs(tx: Tx, agentId: string, person: string) {
  const theirs = and(eq(triggers.agentId, agentId), eq(triggers.ownerId, person), sql`${triggers.config}->>'placement' is distinct from 'chat'`);
  return (
    tx
      .update(triggers)
      .set({ access: "private", privateOpenedBy: person })
      // Several, so locked by id first (`lockTriggers`), after their agent, which the caller holds.
      .where(inArray(triggers.id, lockTriggers(tx, theirs, "no key update")))
      .returning()
  );
}
