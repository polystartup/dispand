import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { hiddenTables, tableCaller } from "../data/table-access.ts";
import { agents, memories } from "../db/schema.ts";
import { ID as MAX_ID } from "@dispand/runner-protocol";
import { type InitialContext, memberProcedure, notJob } from "../rpc/context.ts";
import { agentNameFor, triggerReader } from "../triggers/access.ts";
import { readableIds } from "../workspace/access.ts";
import { type MemoryAuthor, MemoryEntryShape, type MemoryScope } from "./model.ts";
import {
  acceptMemory,
  inScope,
  type MemoryEntry,
  memoryIndex,
  moveMemory,
  NOT_FOUND,
  type Refusal,
  removeMemoryById,
  restoreMemory,
  revertMemory,
  scopeExists,
  writeMemory,
} from "./store.ts";
import { external, message } from "../messages/index.ts";

// The owner's memory pages: every scope's entries, shown and written by a person, who alone reaches their own private
// memory with each agent.
// Not tools: agents get their own (`memory_read`, `memory_add`...), gated by their targets.

const ID = z.string().min(1).max(MAX_ID);

const SHARED = [
  z.object({ scope: z.literal("workspace") }),
  z.object({ scope: z.literal("table"), tableId: ID }),
  z.object({ scope: z.literal("agent"), agentId: ID }),
] as const;

const Scope = z.discriminatedUnion("scope", [
  ...SHARED,
  // The caller's own with the agent: nobody names another person's.
  z.object({ scope: z.literal("person"), agentId: ID }),
]);

const Entry = z.object(MemoryEntryShape);

const PERSON: MemoryAuthor = { type: "user" };

function done<T extends { id: string }>(result: T | Refusal): T {
  if (!("error" in result)) return result;
  if (result.error === NOT_FOUND) throw new ORPCError("NOT_FOUND", message("memory.notFound"));
  if (result.say) throw new ORPCError("BAD_REQUEST", message(result.say.key, result.say.values));
  throw new ORPCError("BAD_REQUEST", external(result.error));
}

/** Each agent author's name, for the page (an agent deleted since has none). */
async function authorNames(context: Caller, authors: MemoryAuthor[]) {
  const ids = [...new Set(authors.flatMap((a) => (a.type === "agent" ? [a.agentId] : [])))];
  if (ids.length === 0) return new Map<string, string>();
  const rows = await context.db
    .select({ id: agents.id, name: agentNameFor(triggerReader(context)) })
    .from(agents)
    .where(and(eq(agents.workspaceId, context.access.workspaceId), inArray(agents.id, ids)));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** `readable`: the author runs the reader can open; another's id isn't given. */
const authorView = (a: MemoryAuthor, names: Map<string, string>, readable: Set<string>) =>
  a.type === "user"
    ? { type: "user" as const }
    : {
        type: "agent" as const,
        agentId: a.agentId,
        runId: readable.has(a.runId) ? a.runId : null,
        configure: a.configure,
        name: names.get(a.agentId) ?? null,
      };

type Caller = Pick<InitialContext, "job"> & { db: Db; actorId: string; access: { workspaceId: string } };

const notFound = () => new ORPCError("NOT_FOUND", message("memory.notFound"));

/**
 * Whose memory a caller names. A person's private memory is as if it weren't there to their own Jobs, which have
 * `memory_read` for what they may read of it.
 */
function scopeOf(context: Caller, where: z.infer<typeof Scope>): MemoryScope {
  if (where.scope === "person" && context.job) throw notFound();
  return where.scope === "person" ? { ...where, personId: context.actorId } : where;
}

/** Refuses the memory of a table the caller may not open, as if it weren't there. */
async function refuseHidden(context: Caller, where: { scope: string; tableId?: string | null }) {
  if (where.scope === "table" && where.tableId && (await hiddenTables(context.db, tableCaller(context), [where.tableId])).size > 0) throw notFound();
}

/** Both for an entry named by its id; another person's private one, the store doesn't find (`store.ts`, `reachable`). */
async function refuseEntry(context: Caller, id: string) {
  const [entry] = await context.db
    .select({ scope: memories.scope, tableId: memories.tableId })
    .from(memories)
    .where(and(eq(memories.id, id), eq(memories.workspaceId, context.access.workspaceId)));
  if (!entry) return;
  if (context.job && entry.scope === "person") throw notFound();
  await refuseHidden(context, entry);
}

/** A scope's index, its live entries and its removed ones. */
async function shown(context: Caller, rows: MemoryEntry[]) {
  const names = await authorNames(
    context,
    rows.map((r) => r.author),
  );
  const readable = await readableIds(
    { db: context.db, job: context.job, ownerId: context.actorId },
    rows.map((r) => (r.author.type === "agent" ? r.author.runId : null)),
  );
  const view = rows.map((r) => ({
    id: r.id,
    path: r.path,
    name: r.name,
    description: r.description,
    type: r.type,
    body: r.body,
    revision: r.revision,
    author: authorView(r.author, names, readable),
    acceptedAt: r.acceptedAt,
    removedAt: r.removedAt,
    updatedAt: r.updatedAt,
  }));
  const entries = view.filter((e) => !e.removedAt);
  return { index: memoryIndex(entries), entries, removed: view.filter((e) => e.removedAt) };
}

const list = memberProcedure.input(Scope).handler(async ({ input, context }) => {
  const where = scopeOf(context, input);
  const workspaceId = context.access.workspaceId;
  if (!(await scopeExists(context.db, workspaceId, where, triggerReader(context)))) throw notFound();
  await refuseHidden(context, where);
  return shown(context, await context.db.select().from(memories).where(inScope(workspaceId, where)).orderBy(asc(memories.path)));
});

/** The agents the caller has private memory with, live or removed; one someone made private since, without its name. */
const mine = memberProcedure.use(notJob).handler(async ({ context }) => {
  const rows = await context.db
    .selectDistinct({ id: agents.id, name: agentNameFor(triggerReader(context)) })
    .from(memories)
    .innerJoin(agents, eq(agents.id, memories.agentId))
    .where(and(eq(memories.workspaceId, context.access.workspaceId), eq(memories.scope, "person"), eq(memories.personId, context.actorId)));
  return rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
});

/** Adds an entry at a free path, or changes the one there as they read it (`revision`): the person becomes its author. */
const write = memberProcedure.input(z.object({ where: Scope, entry: Entry, revision: z.int().positive().optional() })).handler(async ({ input, context }) => {
  await refuseHidden(context, input.where);
  return done(
    await writeMemory(context.db, {
      ownerId: context.actorId,
      workspaceId: context.access.workspaceId,
      where: scopeOf(context, input.where),
      entry: input.entry,
      author: PERSON,
      mode: input.revision === undefined ? "add" : "update",
      revision: input.revision,
    }),
  );
});

const remove = memberProcedure
  .input(z.object({ id: ID }))
  .handler(
    async ({ input, context }) => (
      await refuseEntry(context, input.id),
      done(await removeMemoryById(context.db, context.actorId, context.access.workspaceId, input.id, PERSON))
    ),
  );

/** The caller's own private entry, as they read it (`revision`), to a memory the workspace reads. */
const move = memberProcedure
  .use(notJob)
  .input(z.object({ id: ID, revision: z.int().positive(), to: z.discriminatedUnion("scope", [...SHARED]) }))
  .handler(async ({ input, context }) => {
    await refuseHidden(context, input.to);
    return done(await moveMemory(context.db, context.actorId, context.access.workspaceId, input));
  });

/** An agent's entry, as the caller read it (`revision`). */
const accept = memberProcedure
  .input(z.object({ id: ID, revision: z.int().positive() }))
  .handler(
    async ({ input, context }) => (
      await refuseEntry(context, input.id),
      done(await acceptMemory(context.db, context.actorId, context.access.workspaceId, input.id, input.revision))
    ),
  );

const revert = memberProcedure
  .input(z.object({ id: ID }))
  .handler(
    async ({ input, context }) => (
      await refuseEntry(context, input.id),
      done(await revertMemory(context.db, context.actorId, context.access.workspaceId, input.id))
    ),
  );

const restore = memberProcedure
  .input(z.object({ id: ID }))
  .handler(
    async ({ input, context }) => (
      await refuseEntry(context, input.id),
      done(await restoreMemory(context.db, context.actorId, context.access.workspaceId, input.id))
    ),
  );

export const memoriesRouter = { list, mine, write, move, remove, accept, revert, restore };
