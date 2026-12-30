import { byList, openToAll, restrictedAt } from "../access/kinds.ts";
import { opensFrom } from "../access/settings.ts";
import { and, eq, sql } from "drizzle-orm";
import { refuseChange } from "../data/managers-only.ts";
import type { Db, Tx } from "../db/client.ts";
import { triggers } from "../db/schema.ts";
import type { Engine } from "../engine/engine.ts";
import type { Out } from "../engine/views.ts";
import { errorKind } from "../log.ts";
import { forgetPast, listMemory } from "../memory/store.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";

// What changing who may open an agent does besides its setting (`access.set` writes that, the one path): private agents are
// private as they are made, or narrowed later; whatever still names one (others' triggers, workflows, plugins, consult lists)
// keeps it, and every use checks it then (`openAgent`, `createJob`). An agent opened leaves nothing of its private period a
// reader would filter.

const traces = tracer("agents");
const changes = meter("agents").counter("dispand.agent.access", { description: "Agents opened to the workspace or made private" });

type Caller = Parameters<typeof refuseChange>[1] & { engine: Pick<Engine, "endConsults"> };

/**
 * What opening the agent shows: whether it has memory, and whether `readerId`, who opens it, has private triggers on it,
 * which run whatever others then make of it, with their accounts (a chat aside: whoever writes there uses their own).
 * Information, never a condition.
 */
export async function openingOf(db: Db | Tx, workspaceId: string, agentId: string, readerId: string): Promise<{ memory: boolean; triggers: boolean }> {
  const kept = await listMemory(db, workspaceId, { scope: "agent", agentId });
  const [own] = await db
    .select({ id: triggers.id })
    .from(triggers)
    .where(
      and(
        eq(triggers.agentId, agentId),
        eq(triggers.ownerId, readerId),
        restrictedAt(triggers.access),
        sql`${triggers.config}->>'placement' is distinct from 'chat'`,
      ),
    )
    .limit(1);
  return { memory: kept.length > 0, triggers: !!own };
}

/** Whether the agent may be made private: not Stem, nor an agent of a plugin, whose updates the workspace's managers take. */
export const mayBePrivate = (agent: { builtIn: string | null; pluginId: string | null }) => agent.builtIn === null && agent.pluginId === null;

/**
 * The rest of a change of who may open an agent, in its transaction, once `access.set` wrote it (`lockConsults` taken first):
 * a saver who may not open a table it uses changes nothing; opened, its memory of its private period goes; either way the
 * consults its new setting no longer allows end now. Gives what goes once the transaction commits (`settled`).
 */
export function agentAccessChanged(tx: Tx, context: Caller, id: string, from: string, to: string): Promise<Out[]> {
  const { workspaceId } = context.access;
  return inSpan(traces, "agent.access", { "dispand.agent.id": id }, errorKind, async (span) => {
    await refuseChange(tx, context, { agentIds: [id] });
    // A list changed in place may take someone out: their consults end too.
    if (from === to && !byList({ access: to })) return [];
    // Opened to anyone else, Workspace or a list, it keeps only the live entries its owner left.
    if (openToAll({ access: to }) || opensFrom(from, to)) await forgetPast(tx, workspaceId, { scope: "agent", agentId: id });
    span.setAttribute("dispand.agent.access", to);
    return context.engine.endConsults(tx, workspaceId, [id]);
  });
}

/** Counts a change of who may open an agent, once it is committed. */
export const countAgentAccess = (to: string): void => changes.add(1, { "dispand.agent.access": to });
