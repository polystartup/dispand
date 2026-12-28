import { call, ORPCError } from "@orpc/server";
import { and, asc, eq, isNull, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import { agents, harnesses } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { manages } from "../workspace/authorize.ts";
import type { ActPage, PageAct } from "./acts.ts";
import type { PageRead } from "./reads.ts";

// What a page with manager rights does with the workspace's agents (`changeAgents`, `deleteAgents`): through the app's own
// procedures and every check they make, as the manager who has the page open, on their click. Never a private agent, Stem, nor
// a plugin's agent, whose plugin says what it is.

/** The agents a page may manage: the workspace's own, open to everyone, neither built in nor a plugin's. */
export const manageable = (workspaceId: string): SQL =>
  and(eq(agents.workspaceId, workspaceId), eq(agents.access, "workspace"), isNull(agents.builtIn), isNull(agents.pluginId))!;

/** Refuses an agent out of reach, whatever it is, with one answer. */
export async function inReach(db: Db | Tx, workspaceId: string, id: string): Promise<void> {
  const [found] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, id), manageable(workspaceId)));
  if (!found) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
}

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
    return { agents: found, harnesses: runsOn };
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
    // The procedures admit a member: whoever has the page open still manages the workspace, read with the save's locks held.
    if (!(await manages(tx, context.access.workspaceId, context.actorId))) throw new ORPCError("FORBIDDEN", message("pages.managersOnly"));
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
 * Changes an agent's name, model or instructions, and nothing else. `was`: those three as the page read them (`agents_overview`).
 * The rest is sent back as it was read just before, and every field sent with the value it was read at, checked by the save
 * with the agent locked: a save made meanwhile, of what the page changes or of anything else (a tool or table taken away), is
 * refused (`agent.changedSinceRead`), never written over.
 */
const agentsChange: PageAct = {
  name: "agents_change",
  input: z
    .object({
      agentId: z.string().max(64),
      name: Name.optional(),
      model: Model.optional(),
      instructions: Instructions.optional(),
      was: z.object({ name: z.string().max(100), model: z.string().max(200).nullable(), instructions: Instructions }),
    })
    .refine((i) => i.name !== undefined || i.model !== undefined || i.instructions !== undefined, "Give a name, a model or instructions"),
  act: async (
    context,
    input: { agentId: string; name?: string; model?: string | null; instructions?: string; was: { name: string; model: string | null; instructions: string } },
    page,
  ) => {
    const { workspaceId } = context.access;
    await inReach(context.db, workspaceId, input.agentId);
    const { router } = await import("../rpc/router.ts");
    const now = (await call(router.agents.get as never, { id: input.agentId } as never, { context: context as never, path: ["agents", "get"] })) as {
      name: string;
      harnessId: string;
      systemPrompt: string;
      model: string | null;
      modelRule: unknown;
      dataTables: "all" | string[];
      skills: { packageId: string }[];
      tools: { toolId: string; explicit: boolean }[];
    };
    // Its model is matched by tags at each Job's start: a fixed one written here would change nothing.
    if (input.model !== undefined && now.modelRule) throw new ORPCError("BAD_REQUEST", message("pages.agentModelByTags"));
    const changes = {
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.instructions === undefined ? {} : { systemPrompt: input.instructions }),
    };
    const kept = {
      name: now.name,
      harnessId: now.harnessId,
      systemPrompt: now.systemPrompt,
      // As the agent's editor sends them: its packages, and only the tools chosen for it, not those its packages bring.
      skillPackageIds: now.skills.map((s) => s.packageId),
      toolIds: now.tools.filter((t) => t.explicit).map((t) => t.toolId),
      dataTables: now.dataTables,
    };
    // What the page showed, all three; every other field sent, as read above.
    // A model written only while none is matched by tags, checked under the save's lock too.
    const read = {
      ...kept,
      name: input.was.name,
      model: input.was.model,
      systemPrompt: input.was.instructions,
      ...(input.model === undefined ? {} : { modelRule: null }),
    };
    await through(context, ["agents", "update"], { id: input.agentId, ...kept, ...changes, read }, page, async (tx, id) => {
      await page.hold(tx);
      // Read with its row locked by the save: one made private or given to a plugin meanwhile is out of reach.
      await inReach(tx, workspaceId, id);
      await page.ok(tx, null, { agentId: id, fields: Object.keys(changes).length });
    });
    return { id: input.agentId };
  },
};

/** Deletes an agent, as Dispand's own delete does: refused while a workflow names it; its Jobs stay, one still going stopped first. */
const agentsDelete: PageAct = {
  name: "agents_remove",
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
