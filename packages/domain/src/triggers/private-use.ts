import { byList, ownersAlone } from "../access/kinds.ts";
import { ORPCError } from "@orpc/server";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { skillsAndTools } from "../agents/skills-and-tools.ts";
import type { Db, Tx } from "../db/client.ts";
import { accessGrants, type AccountShown, skillPackageTools, tools, toolSignIns, type TriggerAccess, triggers } from "../db/schema.ts";
import { lockTriggers } from "../engine/step-rows.ts";
import { type Message, message, say } from "../messages/index.ts";
import { covers } from "../runners/grants.ts";
import { isPrivate } from "./access.ts";
import type { TriggerConfig } from "./model.ts";

// When a trigger uses a private account, whose, and who may see it then. The use is its owner's to open, in their own name; whether
// it still holds, and for the account they have now, is read at each use (`ownTrigger` and `covers`, `runners/grants.ts`).

/** The tool of private accounts a poll reads; null for one of a shared account and for any other trigger. */
export async function privatePolled(tx: Db | Tx, config: TriggerConfig): Promise<string | null> {
  if (config.kind !== "poll") return null;
  const [tool] = await tx
    .select({ id: tools.id })
    .from(tools)
    .where(and(eq(tools.id, config.toolId), eq(tools.signInMode, "private")));
  return tool?.id ?? null;
}

/** The tools of private accounts the agent has, a skill package's included. */
export async function privateHeld(tx: Db | Tx, agentId: string): Promise<string[]> {
  const ids = (await skillsAndTools(tx, agentId)).tools.map((t) => t.toolId);
  if (!ids.length) return [];
  const held = await tx
    .select({ id: tools.id })
    .from(tools)
    .where(and(inArray(tools.id, ids), eq(tools.signInMode, "private")));
  return held.map((t) => t.id);
}

/** Whether the agent has a tool of private accounts. */
export const holdsPrivate = async (tx: Db | Tx, agentId: string): Promise<boolean> => (await privateHeld(tx, agentId)).length > 0;

/** Those of private accounts among these tools and what these skill packages require. */
export function privateAmong(
  tx: Db | Tx,
  had: { toolIds: string[]; skillPackageIds: string[] },
): Promise<Pick<typeof tools.$inferSelect, "id" | "name" | "signInMode" | "catalogId">[]> {
  const required = tx.select({ id: skillPackageTools.toolId }).from(skillPackageTools).where(inArray(skillPackageTools.packageId, had.skillPackageIds));
  return tx
    .select({ id: tools.id, name: tools.name, signInMode: tools.signInMode, catalogId: tools.catalogId })
    .from(tools)
    .where(and(eq(tools.signInMode, "private"), or(inArray(tools.id, had.toolIds), inArray(tools.id, required))))
    .orderBy(tools.name, tools.id);
}

/** The tools of private accounts a trigger uses: the one it polls, and its agent's. None for a chat, whose Jobs are whoever writes there, each with their own. */
async function privateUsed(tx: Db | Tx, agentId: string, config: TriggerConfig): Promise<string[]> {
  if (isChat(config)) return [];
  const polled = await privatePolled(tx, config);
  return [...(polled === null ? [] : [polled]), ...(await privateHeld(tx, agentId))];
}

/** The person's sign-ins on the private accounts a trigger uses, by tool name; null for one that uses none. What its dialog names. */
export async function signInsOn(tx: Db | Tx, agentId: string, config: TriggerConfig, person: string) {
  const used = await privateUsed(tx, agentId, config);
  if (!used.length) return null;
  return tx
    .select({
      tool: tools.id,
      signIn: toolSignIns.id,
      status: toolSignIns.oauthStatus,
      name: tools.name,
      signInMode: tools.signInMode,
      catalogId: tools.catalogId,
    })
    .from(toolSignIns)
    .innerJoin(tools, eq(tools.id, toolSignIns.toolId))
    .where(and(inArray(toolSignIns.toolId, used), eq(toolSignIns.userId, person)))
    .orderBy(tools.name, toolSignIns.id);
}

/** Whether a trigger uses a private account. */
export const usesPrivate = async (tx: Db | Tx, agentId: string, config: TriggerConfig): Promise<boolean> => (await privateUsed(tx, agentId, config)).length > 0;

/** Whether the trigger is opened to the private account its owner has on the tool (`covers`). */
export async function openedTo(tx: Db | Tx, t: Opened, toolId: string): Promise<boolean> {
  if (!t.ownerId || t.privateOpenedBy !== t.ownerId) return false;
  const [mine] = await tx
    .select({ id: toolSignIns.id })
    .from(toolSignIns)
    .where(and(eq(toolSignIns.toolId, toolId), eq(toolSignIns.userId, t.ownerId)));
  return covers(t.privateOpenedFor, toolId, mine);
}

/** Of the private accounts the trigger uses, whether it uses `any`, whether it is opened to one (`some`), and the tools of those it isn't (`without`). */
export async function privateUse(tx: Db | Tx, t: Opened & { agentId: string; config: TriggerConfig }): Promise<Uses> {
  const used = [...new Set(await privateUsed(tx, t.agentId, t.config))];
  const without: string[] = [];
  for (const id of used) if (!(await openedTo(tx, t, id))) without.push(id);
  return { any: used.length > 0, some: without.length < used.length, without };
}
type Uses = { any: boolean; some: boolean; without: string[] };

/** The private accounts a person's page showed them as they allowed a trigger, or that a proposal's card did (`AccountShown`). */
export const AccountsShown = z.array(z.object({ tool: z.string().max(100), signIn: z.string().max(100) })).max(1000);

/** The person's accounts on these tools, connected now: what a page may show them, and all that can be allowed. */
export const connectedOn = (tx: Db | Tx, person: string, toolIds: string[]): Promise<AccountShown[]> =>
  tx
    .select({ tool: toolSignIns.toolId, signIn: toolSignIns.id })
    .from(toolSignIns)
    .where(and(inArray(toolSignIns.toolId, toolIds), eq(toolSignIns.userId, person), eq(toolSignIns.oauthStatus, "connected")))
    .orderBy(toolSignIns.id);

/** Of the accounts `shown`, those still the person's, on a tool the trigger uses now: each tool and its sign-in, what it is opened for as they open it. */
async function usedNow(tx: Tx, agentId: string, config: TriggerConfig, person: string, shown: AccountShown[]): Promise<string[]> {
  const mine = await connectedOn(tx, person, await privateUsed(tx, agentId, config));
  return mine.filter((m) => shown.some((s) => s.tool === m.tool && s.signIn === m.signIn)).flatMap((m) => [m.tool, m.signIn]);
}

/** The columns that open a trigger, on the agent and with this config, to `person`'s private accounts, in their name: those their page or card had `shown` alone. */
export const openedNow = async (tx: Tx, agentId: string, config: TriggerConfig, person: string, shown: AccountShown[]) => ({
  privateOpenedBy: person,
  privateOpenedFor: await usedNow(tx, agentId, config, person, shown),
});

/**
 * What a trigger's owner alone is told of one that uses their private account and is open to others, Workspace or Custom: that others may change
 * what it reads there. Null for anyone else, a Job included, and for any other trigger.
 */
export function sharedUse(reader: { ownerId: string; job?: unknown }, t: { access: TriggerAccess; ownerId: string | null }, uses: Uses): Message | null {
  if (!uses.some || reader.job || ownersAlone(t) || t.ownerId !== reader.ownerId) return null;
  return say("triggers.sharedUse");
}

/** The tools whose private account of its owner's it runs without, as they haven't opened that use: told to them alone, never to a Job, as only they open it (`triggers.allowAccount`). */
export const unopenedUse = (reader: { ownerId: string; job?: unknown }, t: { ownerId: string | null }, uses: Uses): string[] =>
  reader.job || t.ownerId !== reader.ownerId ? [] : uses.without;

/** A chat's Jobs are whoever writes there, each with their own account: the trigger uses none. */
export const isChat = (config: TriggerConfig) => config.kind === "manual" && config.placement === "chat";

type Use = { access: TriggerAccess; privateOpenedBy: string | null; privateOpenedFor: string[] };
type Opened = Omit<Use, "access"> & { ownerId: string | null };

/**
 * A trigger's access and private use after a save, in the save's transaction (`previous`: as stored, null for a new one). It uses a
 * private account when it polls one or its agent has a tool of them. As it starts to, by its owner's own save (`person`: the caller, or
 * who approved a Job's item), the use is opened in their name and it is private, unless they ask for the workspace; asking for either
 * access opens it too. Opened, it is for the accounts their page or card had `shown` alone, of those they still have on a tool it
 * uses now, whatever it was for before: for none when it named none. It ends here as the owner changes or as it polls another account: never as its agent changes, whose
 * calls their owner allows apart (`tools/ask-later.ts`). Only its owner
 * points it at a private account, and changes the access of one that reads it; anyone else who manages its access changes another's
 * through `access.set` (`managed`).
 */
export async function privateUseAfter(
  tx: Tx,
  previous: (Use & { ownerId: string | null; config: TriggerConfig }) | null,
  next: {
    agentId: string;
    config: TriggerConfig;
    ownerId: string | null;
    person: string | null;
    asked: TriggerAccess | undefined;
    shown: AccountShown[] | undefined;
    /** Asked through `access.set`, by someone who manages its access: its refusals are that procedure's. */
    managed?: boolean;
  },
): Promise<Use> {
  const { agentId, config, ownerId, person, asked, shown, managed = false } = next;
  const owns = person !== null && person === ownerId;
  const polled = await privatePolled(tx, config);
  const moved = previous !== null && polled !== (await privatePolled(tx, previous.config));
  if (moved && polled !== null && !owns) throw new ORPCError("FORBIDDEN", message("triggers.ownAccount"));
  const uses = await usesPrivate(tx, agentId, config);
  const starts = uses && (!previous || moved || isChat(previous.config));
  const now = previous?.access ?? (uses ? "private" : "workspace");
  // Whoever manages its access changes it, but for one that reads its owner's private account: they alone open that.
  if (asked !== undefined && asked !== now && !owns && (!managed || uses)) throw new ORPCError("FORBIDDEN", message("triggers.ownAccess"));
  // A private agent's new triggers are private, and none is opened before it (`access.set` refuses that with its ways out); one
  // of the workspace's it had before it was made private stays as it is through an edit of anything else.
  const closed = await isPrivate(tx, agentId);
  // Opened by who manages its access, to the workspace or a list (`access.set`, which refuses a list that can't open its agent).
  const opens = managed && asked !== undefined && !ownersAlone({ access: asked });
  if (closed && asked === "workspace" && !managed) throw new ORPCError("BAD_REQUEST", message("triggers.agentPrivate"));
  const access = closed && !opens && (previous === null || asked !== undefined) ? "private" : (asked ?? (starts && owns ? "private" : now));
  // A chat's trigger is never Custom: a button made one keeps its list only while it stays a button.
  if (isChat(config) && byList({ access })) throw new ORPCError("BAD_REQUEST", message("triggers.chatCustom"));
  const opening = owns && (starts || asked !== undefined);
  if (opening && uses) return { access, ...(await openedNow(tx, agentId, config, person, shown ?? [])) };
  const ended = previous && (ownerId !== previous.ownerId || moved || opening);
  if (!previous || ended) return { access, privateOpenedBy: null, privateOpenedFor: [] };
  return { access, privateOpenedBy: previous.privateOpenedBy, privateOpenedFor: previous.privateOpenedFor };
}

/**
 * The agent was just given its first tool of private accounts by `person`: their own triggers on it become private, before they use theirs.
 * It opens none, as no page named an account: each runs without until its owner allows it. Anyone else's stay as they are. Gives those it changed.
 */
export async function closeTheirs(tx: Tx, agentId: string, person: string) {
  const theirs = and(eq(triggers.agentId, agentId), eq(triggers.ownerId, person), sql`${triggers.config}->>'placement' is distinct from 'chat'`);
  // Several, so locked by id first (`lockTriggers`), after their agent, which the caller holds.
  const ids = (await lockTriggers(tx, theirs, "no key update")).map((t) => t.id);
  await dropLists(tx, ids);
  return tx.update(triggers).set({ access: "private" }).where(inArray(triggers.id, ids)).returning();
}

/** Triggers that leave Custom keep no list: one left behind would still name its teams (`listsNaming`). */
export async function dropLists(tx: Tx, ids: string[]) {
  if (ids.length) await tx.delete(accessGrants).where(and(eq(accessGrants.itemType, "trigger"), inArray(accessGrants.itemId, ids)));
}
