import { everyone } from "../access/kinds.ts";
import { call, ORPCError } from "@orpc/server";
import { and, asc, eq, isNull, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import { agents, harnesses } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { canonicalHash } from "../platform/canonical.ts";
import { agentsWithTables } from "../platform/rights.ts";
import { agentValues } from "../plugins/update.ts";
import type { SecretBox } from "../secrets.ts";
import { can } from "../workspace/permissions.ts";
import type { ActPage, PageAct } from "./acts.ts";
import type { PageRead } from "./reads.ts";
import { asShown, shownToken } from "./shown.ts";

// What a page with manager rights does with the workspace's agents (`changeAgents`, `deleteAgents`): through the app's own
// procedures and every check they make, as the manager who has the page open, on their click. Never a private agent, Stem, nor
// a plugin's agent, whose plugin says what it is.

/** The agents a page may manage: the workspace's own, open to everyone, neither built in nor a plugin's. */
export const manageable = (workspaceId: string): SQL =>
  and(eq(agents.workspaceId, workspaceId), everyone("agent"), isNull(agents.builtIn), isNull(agents.pluginId))!;

/** Refuses an agent out of reach, whatever it is, with one answer. */
export async function inReach(db: Db | Tx, workspaceId: string, id: string): Promise<void> {
  const [found] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, id), manageable(workspaceId)));
  if (!found) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
}

/**
 * An agent's whole settings as `agents.update` takes them, read now, and their hash, which the update holds to under its lock
 * (`expectState`): its tools, tables and skill packages included, though a page is shown only some of it.
 */
async function stateOf(db: Db | Tx, id: string) {
  const [row] = await agentsWithTables(db).where(eq(agents.id, id));
  if (!row) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
  const values = await agentValues(db, row);
  return { row, values, hash: canonicalHash({ id, ...values }) };
}

/** What `agents_overview` shows of an agent. */
type Shown = { id: string; name: string; description: string; instructions: string; model: string | null; matchesTags: boolean; harnessId: string };

/**
 * What a page read of an agent, as a token (`shown.ts`): what it was shown and all of its settings, read apart: a save between
 * the two reads leaves a token no agent matches, refused at its change.
 */
const seenOf = async (secrets: SecretBox, db: Db | Tx, shown: Shown) => {
  const { row, hash } = await stateOf(db, shown.id);
  return shownToken(secrets, "agent", shown.id, { hash, picks: picksOf(row), shown: shownOf(shown) });
};

/** How it picks its model, beyond its settings' hash: a page changing its model was shown how. */
const picksOf = (row: { modelRule: unknown; effort: unknown }) => ({ modelRule: row.modelRule ?? null, effort: row.effort ?? null });

/** The fields the page was shown, by their names there. */
const shownOf = (a: Shown) => ({
  name: a.name,
  description: a.description,
  instructions: a.instructions,
  model: a.model,
  matchesTags: a.matchesTags,
  harnessId: a.harnessId,
});

/** The agents a page may manage and the harnesses a new one may run on, by name: what an agent is told, its model, never its tools' accounts. */
export const agentsOverview: PageRead = {
  name: "agents_overview",
  input: z.object({}),
  output: z.object({
    agents: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        description: z.string(),
        instructions: z.string(),
        model: z.string().nullable().describe("Null: its harness's"),
        matchesTags: z.boolean().describe("It picks its model by tags for each Job: its model is changed in Dispand, never from a page"),
        harnessId: z.string(),
        harnessName: z.string(),
        seen: z.string().describe("What the page read of the agent, all of it, opaque: give it back to agents_change"),
      }),
    ),
    harnesses: z.array(z.object({ id: z.string(), name: z.string(), model: z.string().nullable() })),
  }),
  read: async (context) => {
    const { workspaceId } = context.access;
    const [found, runsOn] = await Promise.all([
      context.db
        .select({
          id: agents.id,
          name: agents.name,
          description: agents.description,
          instructions: agents.systemPrompt,
          model: agents.model,
          matchesTags: sql<boolean>`${agents.modelRule} is not null`,
          harnessId: agents.harnessId,
          harnessName: harnesses.name,
        })
        .from(agents)
        .innerJoin(harnesses, eq(harnesses.id, agents.harnessId))
        .where(manageable(workspaceId))
        .orderBy(asc(agents.name), asc(agents.id)),
      context.db
        .select({ id: harnesses.id, name: harnesses.name, model: harnesses.model })
        .from(harnesses)
        .where(eq(harnesses.workspaceId, workspaceId))
        .orderBy(asc(harnesses.name), asc(harnesses.id)),
    ]);
    // shortcut: one set of reads per agent, as tool_permissions makes them; one statement once a workspace has hundreds of agents.
    const seen = await Promise.all(found.map((a) => seenOf(context.secrets, context.db, a)));
    return { agents: found.map((a, i) => ({ ...a, seen: seen[i]! })), harnesses: runsOn };
  },
};

const Name = z.string().trim().min(1).max(100);
const Instructions = z.string().max(100_000);
const Model = z.string().trim().min(1).max(200).nullable();

/**
 * Its procedure's call, as the person who has the page open, with the page's check and Audit row in the procedure's transaction,
 * its last statement; then the act is told committed. The agent's id, as the save wrote it.
 */
async function through(
  context: Parameters<PageAct["act"]>[0],
  path: ["agents", "create" | "update" | "delete"],
  input: object,
  page: Pick<ActPage, "committed">,
  pageAct: (tx: Tx, id: string) => Promise<void>,
): Promise<{ id: string }> {
  // Loaded here: the router holds `pages.use`, which loads this.
  const { router } = await import("../rpc/router.ts");
  let saved: string | undefined;
  const act = async (tx: Tx, id: string) => {
    await pageAct(tx, id);
    // The procedures admit a member: whoever has the page open still holds the power's permission, read with the save's locks held.
    const needs = path[1] === "delete" ? "oversee" : "settings";
    if (!(await can(tx, context.access.workspaceId, context.actorId, needs))) throw new ORPCError("FORBIDDEN", message("pages.managersOnly"));
    saved = id;
  };
  // shortcut: told committed once the procedure returns, as a trigger's switch is; a failure of what it does after its commit
  // (narrowing sessions, reading the agent back) adds a failed row after the ok one; mark it once those fail in use.
  await call(router.agents[path[1]] as never, input as never, { context: { ...context, pageAct: act } as never, path });
  page.committed();
  return { id: saved! };
}

/** Makes an agent on one of the workspace's harnesses, open to everyone, with no table, tool, skill or right but its instructions. */
const agentsCreate: PageAct = {
  name: "agents_add",
  applies: "names",
  input: z.object({ name: Name, harnessId: z.string().max(64), instructions: Instructions, model: Model.optional() }),
  act: async (context, input: { name: string; harnessId: string; instructions: string; model?: string | null }, page) => {
    const made = await through(
      context,
      ["agents", "create"],
      {
        name: input.name,
        harnessId: input.harnessId,
        systemPrompt: input.instructions,
        model: input.model ?? null,
        access: "workspace",
        skillPackageIds: [],
        toolIds: [],
        dataTables: [],
      },
      page,
      async (tx, id) => {
        await page.hold(tx);
        await page.ok(tx, null, { agentId: id, agentName: input.name });
      },
    );
    return { id: made.id };
  },
};

/**
 * Changes an agent's name, model or instructions, and nothing else. `seen`: the agent as the page read it (`agents_overview`),
 * all of it: one changed since, in what the page changes or in anything else (a tool, table or skill package taken away), is
 * refused, never written over nor brought back. The rest is sent back as it is, and the save holds to it under its lock.
 */
const agentsChange: PageAct = {
  name: "agents_change",
  applies: "token",
  input: z
    .object({
      agentId: z.string().max(64),
      name: Name.optional(),
      model: Model.optional(),
      instructions: Instructions.optional(),
      seen: z.string().max(128).optional(),
      // A version built before `seen` sends what it showed of three fields: refused, with how to get one that holds.
      was: z.unknown().optional(),
    })
    .refine((i) => i.name !== undefined || i.model !== undefined || i.instructions !== undefined, "Give a name, a model or instructions"),
  act: async (context, input: { agentId: string; name?: string; model?: string | null; instructions?: string; seen?: string }, page) => {
    if (!input.seen) throw new ORPCError("BAD_REQUEST", message("pages.agentRebuild"));
    const { workspaceId } = context.access;
    await inReach(context.db, workspaceId, input.agentId);
    const { row, values, hash } = await stateOf(context.db, input.agentId);
    const shown = shownOf({ ...row, instructions: row.systemPrompt, matchesTags: row.modelRule !== null });
    asShown(context.secrets, { kind: "agent", id: input.agentId, value: { hash, picks: picksOf(row), shown } }, input.seen, "pages.agentMoved");
    // Its model is matched by tags at each Job's start: a fixed one written here would change nothing.
    if (input.model !== undefined && row.modelRule) throw new ORPCError("BAD_REQUEST", message("pages.agentModelByTags"));
    const changes = {
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.instructions === undefined ? {} : { systemPrompt: input.instructions }),
    };
    // As the agent's editor sends them, from the same read as the token: its packages, and only the tools chosen for it.
    const kept = {
      name: values.name,
      harnessId: values.harnessId,
      systemPrompt: values.systemPrompt,
      skillPackageIds: values.skillPackageIds,
      toolIds: values.toolIds,
      dataTables: values.dataTables,
    };
    await through(
      // The whole agent as read above, checked by the save with the agent locked: a save meanwhile is never undone.
      { ...context, expectState: hash },
      ["agents", "update"],
      // How it picks its model as the token says, checked under the save's lock too: a model written only while none is matched by tags.
      { id: input.agentId, ...kept, ...changes, read: { modelRule: row.modelRule ?? null } },
      page,
      async (tx, id) => {
        await page.hold(tx);
        // Read with its row locked by the save: one made private or given to a plugin meanwhile is out of reach.
        await inReach(tx, workspaceId, id);
        await page.ok(tx, null, { agentId: id, fields: Object.keys(changes).length });
      },
    );
    return { id: input.agentId };
  },
};

/** Deletes an agent, as Dispand's own delete does: refused while a workflow names it; its Jobs stay, one still going stopped first. */
const agentsDelete: PageAct = {
  name: "agents_remove",
  applies: "names",
  input: z.object({ agentId: z.string().max(64) }),
  act: async (context, { agentId }: { agentId: string }, page) => {
    const { workspaceId } = context.access;
    await inReach(context.db, workspaceId, agentId);
    await through(context, ["agents", "delete"], { id: agentId }, page, async (tx, id) => {
      await page.hold(tx);
      await page.ok(tx, null, { agentId: id });
    });
    return { id: agentId };
  },
};

export const AGENT_ACTS: PageAct[] = [agentsCreate, agentsChange, agentsDelete];
