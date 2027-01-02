import { and, asc, eq, isNull, notInArray, or, sql, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";
import { accessible } from "../access/check.ts";
import { agents, fields, harnesses, memories, pages, plugins, runners, skillPackages, tables, tools, user, workflows } from "../db/schema.ts";
import { hiddenTables, openTables, tableCaller } from "../data/table-access.ts";
import { allowed, notJob, readerProcedure } from "../rpc/context.ts";
import { readableMemory } from "../memory/store.ts";
import { readerOwnsNot } from "../pages/built.ts";
import { openAgent, triggerReader } from "../triggers/access.ts";
import { openAccount } from "../tools/access.ts";
import { StorableText } from "../text.ts";
import { workspacePeopleRows } from "../workspace/people.ts";

const LIMIT = 10;

/** Search display fields in the current workspace. Configuration, credentials, data rows and memory bodies never enter result payloads. */
export const searchResources = readerProcedure
  .use(notJob)
  .input(z.object({ query: StorableText(120).trim().min(1) }))
  .handler(({ context, input }) =>
    // Every catalog uses this connection in turn, including the directory's privileged read.
    context.db.transaction(
      async (db) => {
        const { access, actorId } = context;
        const { workspaceId } = access;
        // A literal substring, including SQL wildcard characters typed by the user.
        const matches = (...columns: SQLWrapper[]) => or(...columns.map((column) => sql`strpos(lower(${column}), lower(${input.query})) > 0`));
        const agentLabel = sql<string>`concat_ws('/', ${plugins.name}, ${agents.name})`;
        const catalog = (table: typeof plugins | typeof harnesses, ...extra: SQLWrapper[]) =>
          db
            .select({ id: table.id, name: table.name })
            .from(table)
            .where(and(eq(table.workspaceId, workspaceId), matches(table.name, ...extra)))
            .orderBy(asc(table.name), asc(table.id))
            .limit(LIMIT);
        const reads = access.role === "reader";
        const caller = tableCaller(context);
        const open = await openTables(db, caller);
        const opened = {
          pages: await db
            .select({ id: pages.id, name: pages.title })
            .from(pages)
            .where(
              and(
                eq(pages.workspaceId, workspaceId),
                accessible("page", { db, ownerId: actorId }, "view"),
                reads ? readerOwnsNot(actorId) : undefined,
                matches(pages.title),
              ),
            )
            .orderBy(asc(pages.title), asc(pages.id))
            .limit(LIMIT),
          tables: await db
            .select({ id: tables.id, name: tables.name })
            .from(tables)
            .where(and(eq(tables.workspaceId, workspaceId), open, matches(tables.name)))
            .orderBy(asc(tables.name), asc(tables.id))
            .limit(LIMIT),
        };
        if (reads)
          return { ...opened, agents: [], workflows: [], memories: [], plugins: [], harnesses: [], runners: [], tools: [], skills: [], people: [], fields: [] };
        const hidden = [...(await hiddenTables(db, caller))];
        return {
          ...opened,
          agents: await db
            .select({ id: agents.id, name: agentLabel })
            .from(agents)
            .leftJoin(plugins, and(eq(plugins.id, agents.pluginId), eq(plugins.workspaceId, workspaceId)))
            .where(and(eq(agents.workspaceId, workspaceId), openAgent({ ...triggerReader(context), db }), matches(agentLabel, agents.name, agents.description)))
            .orderBy(asc(agents.name), asc(agents.id))
            .limit(LIMIT),
          // Those the person may open, apart from the archived (as `workflows.get`).
          workflows: await db
            .select({ id: workflows.id, name: workflows.name })
            .from(workflows)
            .where(
              and(
                eq(workflows.workspaceId, workspaceId),
                accessible("workflow", { db, ownerId: actorId }, "view"),
                isNull(workflows.archivedAt),
                matches(workflows.name),
              ),
            )
            .orderBy(asc(workflows.name), asc(workflows.id))
            .limit(LIMIT),
          memories: await db
            .select({ id: memories.id, name: memories.name, scope: memories.scope, tableId: memories.tableId, agentId: memories.agentId })
            .from(memories)
            .where(
              and(
                eq(memories.workspaceId, workspaceId),
                isNull(memories.removedAt),
                // Another person's private memory, or their private agent's, is never found.
                readableMemory({ ...triggerReader(context), db }),
                // Nor the memory of a table they may not open.
                hidden.length ? or(isNull(memories.tableId), notInArray(memories.tableId, hidden)) : undefined,
                matches(memories.name, memories.path, memories.description, memories.body),
              ),
            )
            .orderBy(asc(memories.name), asc(memories.id))
            .limit(LIMIT),
          plugins: await catalog(plugins, plugins.description),
          harnesses: await catalog(harnesses, harnesses.kind),
          runners: await db
            .select({ id: runners.id, name: runners.name })
            .from(runners)
            .where(and(eq(runners.workspaceId, workspaceId), isNull(runners.revokedAt), matches(runners.name)))
            .orderBy(asc(runners.name), asc(runners.id))
            .limit(LIMIT),
          tools: await db
            .select({ id: tools.id, name: tools.name })
            .from(tools)
            .where(and(eq(tools.workspaceId, workspaceId), matches(tools.name), openAccount({ ...triggerReader(context), db })))
            .orderBy(asc(tools.name), asc(tools.id))
            .limit(LIMIT),
          skills: await db
            .select({ id: skillPackages.id, name: skillPackages.name })
            .from(skillPackages)
            .where(
              and(
                eq(skillPackages.workspaceId, workspaceId),
                accessible("skill", { db, ownerId: actorId }, "view"),
                matches(skillPackages.name, skillPackages.description),
              ),
            )
            .orderBy(asc(skillPackages.name), asc(skillPackages.id))
            .limit(LIMIT),
          people: (await allowed({ ...context, db }, "people"))
            ? (await workspacePeopleRows(db, access, matches(user.name, user.email)).limit(LIMIT)).map(({ userId: id, name }) => ({ id, name }))
            : [],
          fields: await db
            .select({ id: fields.id, name: fields.name, tableId: tables.id, tableName: tables.name })
            .from(fields)
            .innerJoin(tables, eq(fields.tableId, tables.id))
            .where(and(eq(tables.workspaceId, workspaceId), open, matches(fields.name)))
            .orderBy(asc(tables.name), asc(fields.name), asc(fields.id))
            .limit(LIMIT),
        };
      },
      { accessMode: "read only" },
    ),
  );
