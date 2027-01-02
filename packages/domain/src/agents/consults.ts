import { everyone, isRestricted, ownersAlone } from "../access/kinds.ts";
import { and, asc, eq, inArray, ne, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agentConsults, agents, type RoutingMode } from "../db/schema.ts";
import { type Message, say } from "../messages/index.ts";

// Consults: an agent asks another agent one question mid-Job. Who may consult whom is listed on
// the asking agent (`agent_consults`), each entry a grant. A question steers the agent that
// answers it, so an agent without `configure` never consults one that has it. An answer steers the
// one that asked: an agent with `configure` consults both sides, and an answer from the other side
// makes its Job steered (`engine/steering.ts`).

export { ROUTING_MODES, type RoutingMode } from "../db/schema.ts";

export type ConsultEntry = { agentId: string };

/** The consult mode a definition sets: its own, else whitelist when it lists agents to consult, as consults worked before modes. */
export function definedConsultMode(d: { consultMode?: RoutingMode; consults: unknown[] }): RoutingMode {
  return d.consultMode ?? (d.consults.length ? "whitelist" : "disabled");
}

/** At most this many agents in a Job's ask tool, as a whitelist holds. */
export const MAX_CONSULTS = 50;

/**
 * Why `askerId` may not consult `consultedId`, or null when the pair is allowed: never itself,
 * both in this workspace, and never one with `configure` by one without, as the agents are now.
 * Checked when an entry is made, and again at each consult. `listed`: as an entry of its list, which names a private agent only on a private
 * one of the same owner's, so that who opens a list may open what it names.
 */
export async function pairProblem(db: Db | Tx, workspaceId: string, askerId: string, consultedId: string, listed = false): Promise<Message | null> {
  if (askerId === consultedId) return say("agent.consult.self");
  const rows = await db
    .select({ id: agents.id, name: agents.name, bundles: agents.bundles, access: agents.access, ownerId: agents.ownerId })
    .from(agents)
    .where(and(inArray(agents.id, [askerId, consultedId]), eq(agents.workspaceId, workspaceId)));
  const asker = rows.find((r) => r.id === askerId);
  const consulted = rows.find((r) => r.id === consultedId);
  const hidden = listed && !!consulted && isRestricted(consulted) && !(asker && ownersAlone(asker) && asker.ownerId === consulted.ownerId);
  if (!asker || !consulted || hidden) return say("agent.notFound");
  const configures = (a: { bundles: string[] }) => a.bundles.includes("configure");
  return configures(consulted) && !configures(asker) ? say("agent.consult.sides", { changes: consulted.name, keeps: asker.name }) : null;
}

/** The agents `agentId` lists (its whitelist, kept whatever its mode), in a stable order. */
export async function consultsOf(db: Db | Tx, agentId: string): Promise<ConsultEntry[]> {
  return db
    .select({ agentId: agentConsults.consultedId })
    .from(agentConsults)
    .where(eq(agentConsults.agentId, agentId))
    .orderBy(asc(agentConsults.consultedId));
}

/**
 * Replaces the agents `agentId` may consult. An entry it didn't have must pass `pairProblem`
 * (refused with the reason); one it keeps stays even if a bundle change broke the pair since:
 * it is shown inactive and refused at the call.
 */
export async function setConsults(tx: Tx, workspaceId: string, agentId: string, entries: ConsultEntry[]): Promise<Message | null> {
  const kept = new Set((await consultsOf(tx, agentId)).map((e) => e.agentId));
  for (const entry of entries) {
    if (kept.has(entry.agentId)) continue;
    const problem = await pairProblem(tx, workspaceId, agentId, entry.agentId, true);
    if (problem) return problem;
  }
  await tx.delete(agentConsults).where(eq(agentConsults.agentId, agentId));
  if (entries.length) await tx.insert(agentConsults).values(entries.map((e) => ({ agentId, consultedId: e.agentId })));
  return null;
}

/**
 * The agents `agentId` may consult now, as its mode says: those listed (whitelist), every agent everyone may open that
 * `pairProblem` allows it (auto; Stem's, every one `open` lets through), or none (disabled). By name, at most `MAX_CONSULTS`; with `only`, that agent if it may.
 * `sameSide`: on its own side of `configure` only (a Job whose session can't run steered: `takesSteering`).
 * `open`: which of them its Job may see, its person's private ones in their own conversation alone (`openAgent`).
 * `shortcut: name order is arbitrary above 50; rank by use when a workspace hits it.`
 */
export async function consultRights(
  db: Db | Tx,
  agentId: string,
  only?: string,
  sameSide = false,
  open: SQL = everyone("agent"),
): Promise<{ id: string; name: string; description: string }[]> {
  const [asker] = await db.select().from(agents).where(eq(agents.id, agentId));
  if (!asker || asker.consultMode === "disabled") return [];
  const target = { id: agents.id, name: agents.name, description: agents.description };
  const configures = asker.bundles.includes("configure");
  // pairProblem's rules as a query: in the workspace, with `configure` only if the asker has it, never itself.
  const allowed = and(
    eq(agents.workspaceId, asker.workspaceId),
    ne(agents.id, asker.id),
    open,
    configures && !sameSide ? undefined : sql`(${agents.bundles} ? 'configure') = ${configures}`,
    // One agent's right is checked whatever the cap: an agent created or renamed elsewhere never takes it back.
    only === undefined ? undefined : eq(agents.id, only),
  );
  // Named on its list; else, on Auto, one everyone may open: an agent gets a restricted one only by name, but Stem in its person's own chat.
  const stem = asker.builtIn === "assistant";
  const listed =
    asker.consultMode === "whitelist"
      ? inArray(agents.id, db.select({ id: agentConsults.consultedId }).from(agentConsults).where(eq(agentConsults.agentId, agentId)))
      : stem
        ? undefined
        : everyone("agent");
  return db.select(target).from(agents).where(and(allowed, listed)).orderBy(asc(agents.name), asc(agents.id)).limit(MAX_CONSULTS);
}
