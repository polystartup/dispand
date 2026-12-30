import { ownersAlone, restrictedAt } from "../access/kinds.ts";
import { ORPCError } from "@orpc/server";
import { and, asc, count, desc, eq, inArray, isNull, not, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import {
  accessGrants,
  type AccessLevel,
  agents,
  fields as fieldsTable,
  pagePins,
  pages as pagesTable,
  pageVersions,
  tables as tablesTable,
  triggers,
  user,
  widgets as widgetsTable,
  workflows,
  workflowVersions,
} from "../db/schema.ts";
import { accessible } from "../access/check.ts";
import { hasLevel, holders } from "../access/items.ts";
import { missingAccess } from "../access/missing.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { HIDDEN_TABLE } from "../data/fields.ts";
import { refuseNaming } from "../data/managers-only.ts";
import { hiddenTables, tableCaller } from "../data/table-access.ts";
import { queryProblem, summaryProblem } from "../data/query.ts";
import { message, type MessageKey, type MessageValues } from "../messages/index.ts";
import { newId } from "../ids.ts";
import type { ReadingRole } from "../workspace/authorize.ts";
import { type Admitted, memberProcedure, notJob, permittedTo, readerProcedure } from "../rpc/context.ts";
import { managing } from "../triggers/procedures.ts";
import { hasRole } from "../workspace/authorize.ts";
import { StorableText } from "../text.ts";
import { ChartConfig, GridConfig, NumberConfig, TableConfig, type WidgetConfig } from "./config.ts";
import { BREAKPOINTS, fits, GridPos, placeBelow } from "./layout.ts";
import { isBuilt, readerOwnsNot } from "./built.ts";
import { use } from "./use.ts";
import { closesExits, managerPage, pagePermissions, tableIdsOf } from "./powers.ts";
import { missingTable, restore, versions } from "./versions.ts";
import { openAgent, openTrigger, type TriggerReader, triggerReader } from "../triggers/access.ts";

const Title = z.string().trim().min(1).max(100);

/**
 * A widget as the client sees it: a workflow form, an agent trigger's form, or a widget over a table (Grid, Table, Number, Chart) with its config.
 * One of a table in `hidden`, which its person may no longer open, keeps its place alone: its title may be the table's name.
 * So does the form of a workflow in `hidden`, one they may not open: its title may be the workflow's name.
 */
/** Of these widgets, the workflows of forms the reader may not open, as each reader is told it now (`toWidget`). */
async function closedFlows(context: Parameters<typeof triggerReader>[0], rows: { workflowId: string | null }[]): Promise<Set<string>> {
  const flowIds = rows.flatMap((w) => w.workflowId ?? []);
  const open = flowIds.length
    ? await context.db
        .select({ id: workflows.id })
        .from(workflows)
        .where(and(inArray(workflows.id, flowIds), accessible("workflow", triggerReader(context), "view")))
    : [];
  return new Set(flowIds.filter((id) => !open.some((w) => w.id === id)));
}

function toWidget(w: typeof widgetsTable.$inferSelect, hidden: Set<string> = new Set()) {
  const { id, pageId, title, layout } = w;
  const base = { id, pageId, title, layout };
  if (w.type === "workflow-form")
    return { ...base, ...(hidden.has(w.workflowId!) ? { title: "" } : {}), type: "workflow-form" as const, workflowId: w.workflowId! };
  if (w.type === "trigger-form") return { ...base, type: "trigger-form" as const, triggerId: w.triggerId! };
  const closed = hidden.has(w.tableId!);
  const shown = { ...base, ...(closed ? { title: "", managersOnly: true as const } : {}), tableId: closed ? HIDDEN_TABLE : w.tableId! };
  // Closed, a widget keeps no field of the table: a count over no filter, grouped by when rows were made.
  const count = { filters: [], measure: { op: "count" as const } };
  if (w.type === "grid") return { ...shown, type: "grid" as const, config: (closed ? { fieldIds: [] } : w.config) as GridConfig };
  if (w.type === "number") return { ...shown, type: "number" as const, config: (closed ? count : w.config) as NumberConfig };
  if (w.type === "chart")
    return {
      ...shown,
      type: "chart" as const,
      config: (closed ? { ...count, groupBy: { createdAt: true, step: "day" }, showAs: "bars" } : w.config) as ChartConfig,
    };
  return { ...shown, type: "table" as const, config: (closed ? { fieldIds: [] } : w.config) as TableConfig };
}

/** Who calls a page procedure. */
type PageCaller = Parameters<typeof triggerReader>[0] & Admitted<ReadingRole>;

/**
 * The pages of the workspace the caller has `level` on (`accessible`): a reader views them, each widget reading with their own rights,
 * but never one they still own, a member made Read-only keeping their Private and Custom pages closed (`readerOwnsNot`).
 */
const visible = (context: PageCaller, level: AccessLevel) =>
  and(
    eq(pagesTable.workspaceId, context.access.workspaceId),
    accessible("page", triggerReader(context), level),
    context.access.role === "reader" ? readerOwnsNot(context.actorId) : undefined,
  );

/** The page, with whether an agent built it, while the caller has `level` on it. */
async function requirePage(context: PageCaller, id: string, level: AccessLevel) {
  const [row] = await context.db
    .select({ page: pagesTable, built: isBuilt })
    .from(pagesTable)
    .where(and(eq(pagesTable.id, id), visible(context, level)));
  if (!row) throw new ORPCError("NOT_FOUND", message("pages.notFound"));
  return { ...row.page, built: row.built };
}

/** A page that holds widgets, which the caller may change: one no agent built. */
async function requireWidgetPage(context: PageCaller, id: string) {
  const page = await requirePage(context, id, "edit");
  if (page.built) throw new ORPCError("NOT_FOUND", message("pages.notFound"));
  return page;
}

/** A widget, while the caller may change its page. */
async function requireWidget(context: PageCaller, id: string) {
  const [row] = await context.db
    .select({ widget: widgetsTable })
    .from(widgetsTable)
    .innerJoin(pagesTable, eq(pagesTable.id, widgetsTable.pageId))
    .where(and(eq(widgetsTable.id, id), visible(context, "edit")));
  if (!row) throw new ORPCError("NOT_FOUND", message("pages.widgetNotFound"));
  return row.widget;
}

/** The page, locked as `access.set` locks it, while the caller may still edit it: a change made in `tx` reads the access that stays. */
async function lockedPage(tx: Tx, context: PageCaller, id: string) {
  await tx.select({ id: pagesTable.id }).from(pagesTable).where(eq(pagesTable.id, id)).for("update");
  return requirePage({ ...context, db: tx }, id, "edit");
}

/** Another person's Private or Custom page of the workspace, locked, which whoever oversees private items may delete without opening it; null otherwise. */
async function overseenPage(tx: Tx, context: PageCaller & { job?: unknown }, id: string) {
  const { access } = context;
  if (access.role === "reader" || !(await managing({ db: tx, access: { ...access, role: access.role }, job: context.job }, "oversee"))) return null;
  const [row] = await tx
    .select({ id: pagesTable.id })
    .from(pagesTable)
    .where(and(eq(pagesTable.id, id), eq(pagesTable.workspaceId, context.access.workspaceId), restrictedAt(pagesTable.access)))
    .for("update");
  return row ?? null;
}

/** A widget, its page locked as `lockedPage` locks it, while the caller may still edit the page. */
async function lockedWidget(tx: Tx, context: PageCaller, id: string) {
  const [of] = await tx.select({ pageId: widgetsTable.pageId }).from(widgetsTable).where(eq(widgetsTable.id, id));
  if (of) await tx.select({ id: pagesTable.id }).from(pagesTable).where(eq(pagesTable.id, of.pageId)).for("update");
  return requireWidget({ ...context, db: tx }, id);
}

/** The most pages an owner makes, and the most built ones a workspace has. */
export const MAX_PAGES = 50;

export const PageTitle = StorableText(100).trim().min(1);

/** The agent that built a page's latest version, while it exists and `reader` may open it: its name, or its id. */
const builder = (column: typeof agents.name | typeof agents.id, reader: TriggerReader) => sql<
  string | null
>`(select ${column} from ${pageVersions} left join ${agents} on ${agents.id} = ${pageVersions.agentId} and ${openAgent(reader)}
  where ${pageVersions.pageId} = ${pagesTable.id} order by ${pageVersions.version} desc limit 1)`;

/** The pages a person sees, in the order they were made, each with who has access to it (`access`), whether they may change it (`edits`), whether an agent built it (which one, not told to a reader) and when they pinned it to their sidebar (null: not pinned). */
const list = readerProcedure.handler(({ context }) =>
  context.db
    .select({
      id: pagesTable.id,
      title: pagesTable.title,
      access: pagesTable.access,
      built: isBuilt,
      builtBy: context.access.role === "reader" ? sql<null>`null` : builder(agents.name, triggerReader(context)),
      builtById: context.access.role === "reader" ? sql<null>`null` : builder(agents.id, triggerReader(context)),
      edits: context.access.role === "reader" ? sql<boolean>`false` : sql<boolean>`${accessible("page", triggerReader(context), "edit")}`,
      pinnedAt: pagePins.createdAt,
    })
    .from(pagesTable)
    .leftJoin(pagePins, and(eq(pagePins.pageId, pagesTable.id), eq(pagePins.userId, context.actorId)))
    .where(visible(context, "view"))
    .orderBy(asc(pagesTable.createdAt), asc(pagesTable.id)),
);

/**
 * A page: whether the caller may change it (`edits`), its widgets, or the version of it that runs (`built`), with whether a table it names is gone (`tableGone`), and
 * without its code when it names one the caller may not open (`managersOnly`).
 */
const get = readerProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const { id, ownerId, title, built: isBuiltPage } = await requirePage(context, input.id, "view");
  // Whether the caller may change it (Edit): what the page offers them, a View alone showing it only.
  const edits = context.access.role !== "reader" && (await hasLevel(triggerReader(context), context.access.workspaceId, { kind: "page", id }, "edit"));
  if (isBuiltPage) {
    const [built] = await context.db
      .select({ version: pageVersions.version, code: pageVersions.code, powers: pageVersions.powers })
      .from(pageVersions)
      .where(eq(pageVersions.pageId, id))
      .orderBy(desc(pageVersions.version))
      .limit(1);
    const { powers, ...version } = built!;
    const tableGone = (await missingTable(context.db, context.access.workspaceId, powers)) !== undefined;
    if ((await hiddenTables(context.db, tableCaller(context), tableIdsOf(powers))).size > 0)
      return { id, ownerId, title, edits, built: { version: version.version, code: "", tableGone, managersOnly: true as const }, widgets: [] };
    return {
      id,
      ownerId,
      title,
      edits,
      built: {
        ...version,
        tableGone,
        ...(closesExits(powers) ? { closed: true as const } : {}),
        ...(managerPage(powers) ? { manager: true as const, permissions: pagePermissions(powers) } : {}),
      },
      widgets: [],
    };
  }
  const rows = await context.db.select().from(widgetsTable).where(eq(widgetsTable.pageId, id)).orderBy(asc(widgetsTable.createdAt), asc(widgetsTable.id));
  const hidden = await hiddenTables(
    context.db,
    tableCaller(context),
    rows.flatMap((w) => w.tableId ?? []),
  );
  for (const flowId of await closedFlows(context, rows)) hidden.add(flowId);
  return { id, ownerId, title, edits, built: null, widgets: rows.map((w) => toWidget(w, hidden)) };
});

/** A new page is pinned: it is made to be used. */
const createPage = memberProcedure.input(z.object({ title: PageTitle })).handler(async ({ input, context }) => {
  const workspaceId = context.access.workspaceId;
  // One create at a time per owner and workspace, so two can't both take the last place.
  return context.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dispand:pages:${workspaceId}:${context.actorId}`}))`);
    const [n] = await tx
      .select({ n: count() })
      .from(pagesTable)
      // Their pages of widgets: the built ones they own count with the workspace's (`buildPage`).
      .where(and(eq(pagesTable.ownerId, context.actorId), eq(pagesTable.workspaceId, workspaceId), not(isBuilt)));
    if (n!.n >= MAX_PAGES) throw new ORPCError("BAD_REQUEST", message("pages.tooMany", { max: MAX_PAGES }));
    const [page] = await tx
      .insert(pagesTable)
      .values({ id: newId("page"), ownerId: context.actorId, workspaceId, title: input.title, access: "private" })
      .returning({ id: pagesTable.id, title: pagesTable.title });
    await tx.insert(pagePins).values({ pageId: page!.id, userId: context.actorId });
    return page!;
  });
});

const renamePage = memberProcedure.input(z.object({ id: z.string(), title: PageTitle })).handler(async ({ input, context }) => {
  await context.db.transaction(async (tx) => {
    const page = await lockedPage(tx, context, input.id);
    await tx.update(pagesTable).set({ title: input.title }).where(eq(pagesTable.id, page.id));
    // A page an agent built: the Audit says who. A person's own is theirs alone.
    if (page.built) await recordAudit(tx, { ...calledBy(context), action: "page.renamed", resource: { type: "page", id: page.id } });
  });
});

/** Puts a page in the caller's own sidebar, or takes it out; pinning one again keeps its place. */
const setPinned = memberProcedure.input(z.object({ id: z.string(), pinned: z.boolean() })).handler(async ({ input, context }) => {
  // A pin is the caller's own: opening the page is enough.
  const page = await requirePage(context, input.id, "view");
  const pin = { pageId: page.id, userId: context.actorId };
  if (input.pinned) await context.db.insert(pagePins).values(pin).onConflictDoNothing();
  else await context.db.delete(pagePins).where(and(eq(pagePins.pageId, pin.pageId), eq(pagePins.userId, pin.userId)));
});

/** Deletes a page and, by cascade, its widgets, versions and pins. */
const removePage = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  await context.db.transaction(async (tx) => {
    // Its own page first; another person's Private one only to whoever oversees private items, always in the Audit, by its id.
    const own = await lockedPage(tx, context, input.id).catch(async (error: unknown) => {
      if (await overseenPage(tx, context, input.id)) return null;
      throw error;
    });
    await tx.delete(pagesTable).where(eq(pagesTable.id, input.id));
    // Its list goes with it: nothing else holds a grant to its id.
    await tx
      .delete(accessGrants)
      .where(and(eq(accessGrants.workspaceId, context.access.workspaceId), eq(accessGrants.itemType, "page"), eq(accessGrants.itemId, input.id)));
    if (!own || own.built) await recordAudit(tx, { ...calledBy(context), action: "page.deleted", resource: { type: "page", id: input.id } });
  });
});

/**
 * To whoever oversees private items, the pages they can't open, other people's Private and Custom ones: that each is there, whether an
 * agent built it, its access (Private or Custom), whose (`owner` null once they may no longer open the workspace) and when it was made. Never its title or
 * what is in it; they may delete it. Never a Job's read.
 */
const closed = permittedTo("oversee")
  .use(notJob)
  .handler(async ({ context }) => {
    const { db, access } = context;
    const rows = await db
      .select({ id: pagesTable.id, access: pagesTable.access, built: isBuilt, ownerId: pagesTable.ownerId, createdAt: pagesTable.createdAt })
      .from(pagesTable)
      .where(and(eq(pagesTable.workspaceId, access.workspaceId), restrictedAt(pagesTable.access), not(accessible("page", triggerReader(context), "view"))))
      .orderBy(asc(pagesTable.createdAt), asc(pagesTable.id));
    const ids = rows.flatMap((r) => r.ownerId ?? []);
    const owners = ids.length
      ? await db
          .select({ id: user.id, name: user.name })
          .from(user)
          .where(and(inArray(user.id, ids), hasRole(db, user.id, access.workspaceId)))
      : [];
    return rows.map(({ id, access: setting, built, ownerId, createdAt }) => {
      const owner = owners.find((o) => o.id === ownerId);
      return { id, access: setting, built, owner: owner ? { name: owner.name } : null, createdAt };
    });
  });

export const pages = { list, get, closed, create: createPage, rename: renamePage, setPinned, delete: removePage, use, versions, restore };

const createForm = z.object({ pageId: z.string(), type: z.literal("workflow-form"), workflowId: z.string(), title: Title.optional() });
const createTriggerForm = z.object({ pageId: z.string(), type: z.literal("trigger-form"), triggerId: z.string(), title: Title.optional() });
const createGrid = z.object({ pageId: z.string(), type: z.literal("grid"), tableId: z.string(), config: GridConfig, title: Title.optional() });
const createTable = z.object({ pageId: z.string(), type: z.literal("table"), tableId: z.string(), config: TableConfig, title: Title.optional() });
const createNumber = z.object({ pageId: z.string(), type: z.literal("number"), tableId: z.string(), config: NumberConfig, title: Title.optional() });
const createChart = z.object({ pageId: z.string(), type: z.literal("chart"), tableId: z.string(), config: ChartConfig, title: Title.optional() });

/** The table's name, when it is in the page's workspace and the config only uses its fields (a cover is a files field, a measure's a number field, a line's grouping a date). */
export async function checkConfig(db: Db | Tx, workspaceId: string, tableId: string, config: WidgetConfig) {
  const [table] = await db
    .select({ name: tablesTable.name })
    .from(tablesTable)
    .where(and(eq(tablesTable.id, tableId), eq(tablesTable.workspaceId, workspaceId)));
  if (!table) throw new ORPCError("NOT_FOUND", message("data.table.notFound"));
  const fields = (await db.select().from(fieldsTable).where(eq(fieldsTable.tableId, tableId))).map((f) => ({
    id: f.id,
    name: f.name,
    type: f.type,
    choices: f.choices,
  }));
  const byId = new Map(fields.map((f) => [f.id, f]));
  const bad = (key: MessageKey, values?: MessageValues) => new ORPCError("BAD_REQUEST", message(key, values));
  if ("measure" in config) {
    const groupBy = "groupBy" in config ? config.groupBy : undefined;
    const problem = summaryProblem(config.filters, config.measure, fields, groupBy);
    if (problem) throw bad(problem.key, problem.values);
    const dated = !groupBy || "createdAt" in groupBy || byId.get(groupBy.fieldId)?.type === "date";
    if ("showAs" in config && config.showAs === "line" && !dated) throw bad("pages.lineNeedsDate");
    return table;
  }
  if (new Set(config.fieldIds).size !== config.fieldIds.length) throw bad("pages.fieldTwice");
  if (config.fieldIds.some((id) => !byId.has(id))) throw bad("pages.fieldNotInTable");
  if ("coverFieldId" in config && config.coverFieldId !== undefined && byId.get(config.coverFieldId)?.type !== "attachment") {
    throw bad("pages.coverFiles");
  }
  if ("sort" in config && config.sort) {
    const problem = queryProblem({ filters: [], sort: [config.sort] }, fields);
    if (problem) throw bad(problem.key, problem.values);
  }
  return table;
}

const create = memberProcedure
  .input(z.discriminatedUnion("type", [createForm, createTriggerForm, createGrid, createTable, createNumber, createChart]))
  .handler(async ({ input, context }) => {
    const page = await requireWidgetPage(context, input.pageId);
    if (input.type === "trigger-form") {
      const [trigger] = await context.db
        .select({ name: triggers.name, config: triggers.config })
        .from(triggers)
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(and(eq(triggers.id, input.triggerId), eq(agents.workspaceId, page.workspaceId), openTrigger(triggerReader(context))));
      if (!trigger) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
      const { config } = trigger;
      if (config.kind !== "manual") throw new ORPCError("BAD_REQUEST", message("pages.manualTriggerForm"));
      // One form per trigger on a page, serialized per page like workflow forms.
      const row = await context.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dispand:widgets:${input.pageId}`}))`);
        // Read again under the lock `access.set` takes: shared meanwhile, it is checked as shared.
        await lockedPage(tx, context, input.pageId);
        const existing = await tx.select().from(widgetsTable).where(eq(widgetsTable.pageId, input.pageId));
        const already = existing.find((w) => w.triggerId === input.triggerId);
        if (already) return already;
        const [inserted] = await tx
          .insert(widgetsTable)
          .values({
            id: newId("widget"),
            ownerId: context.actorId,
            pageId: input.pageId,
            type: "trigger-form",
            title: input.title ?? trigger.name,
            triggerId: input.triggerId,
            layout: placeBelow(
              existing.map((w) => w.layout),
              config.placement,
            ),
          })
          .returning();
        // The page opens only for people who can open what its forms start, whoever its list names: as `access.set` refuses it, nothing kept.
        const item = { kind: "page" as const, id: input.pageId };
        const viewers = await holders(tx, page.workspaceId, item, "view");
        if (viewers.length && (await missingAccess(tx, page.workspaceId, item, viewers)).people.length)
          throw new ORPCError("BAD_REQUEST", message("pages.triggerFormClosed"));
        return inserted!;
      });
      return toWidget(row);
    }
    if (input.type !== "workflow-form") {
      const row = await context.db.transaction(async (tx) => {
        await lockedPage(tx, context, input.pageId);
        await refuseNaming(tx, context, [input.tableId], "data.table.managersOnlyPage");
        const table = await checkConfig(tx, page.workspaceId, input.tableId, input.config);
        const existing = await tx.select({ layout: widgetsTable.layout }).from(widgetsTable).where(eq(widgetsTable.pageId, input.pageId));
        const [inserted] = await tx
          .insert(widgetsTable)
          .values({
            id: newId("widget"),
            ownerId: context.actorId,
            pageId: input.pageId,
            type: input.type,
            title: input.title ?? table.name,
            tableId: input.tableId,
            config: input.config,
            layout: placeBelow(
              existing.map((w) => w.layout),
              input.type === "number" || input.type === "chart" ? input.type : "data",
            ),
          })
          .returning();
        return inserted!;
      });
      return toWidget(row);
    }
    const [wf] = await context.db
      .select({ name: workflows.name, def: workflowVersions.def })
      .from(workflows)
      .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
      .where(
        and(
          eq(workflows.id, input.workflowId),
          eq(workflows.workspaceId, page.workspaceId),
          accessible("workflow", triggerReader(context), "view"),
          isNull(workflows.archivedAt),
        ),
      );
    if (!wf) throw new ORPCError("NOT_FOUND", message("workflows.notFound"));
    if (wf.def.trigger.type !== "manual") throw new ORPCError("BAD_REQUEST", message("pages.manualWorkflowForm"));
    // One form per workflow on a page: asking again returns it (a double click, a second visit).
    // Serialized per page, so two concurrent creates can't both insert (older duplicates stay as they are).
    const row = await context.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dispand:widgets:${input.pageId}`}))`);
      const locked = await lockedPage(tx, context, input.pageId);
      const existing = await tx.select().from(widgetsTable).where(eq(widgetsTable.pageId, input.pageId));
      const already = existing.find((w) => w.workflowId === input.workflowId);
      if (already) return already;
      const [inserted] = await tx
        .insert(widgetsTable)
        .values({
          id: newId("widget"),
          ownerId: context.actorId,
          pageId: input.pageId,
          type: "workflow-form",
          title: input.title ?? wf.name,
          workflowId: input.workflowId,
          layout: placeBelow(
            existing.map((w) => w.layout),
            wf.def.trigger.field.type === "chat" ? "chat" : "button",
          ),
        })
        .returning();
      // Shared, the page opens only for people who can open the workflows its forms start: as `access.set` refuses it, nothing kept.
      const item = { kind: "page" as const, id: input.pageId };
      const viewers = ownersAlone(locked) ? [] : await holders(tx, page.workspaceId, item, "view");
      if (viewers.length && (await missingAccess(tx, page.workspaceId, item, viewers)).people.length)
        throw new ORPCError("BAD_REQUEST", message("pages.workflowFormClosed"));
      return inserted!;
    });
    return toWidget(row);
  });

/** An update names its filters, even none: the default a new widget starts with would erase those it has. */
const filters = NumberConfig.shape.filters.unwrap();
const UpdateConfig = z.union([GridConfig.extend({ sort: TableConfig.shape.sort }), ChartConfig.extend({ filters }), NumberConfig.extend({ filters })]);

/** The type of widget the settings are for: a Grid and a Table send the same. */
const configType = (config: z.infer<typeof UpdateConfig>) => ("groupBy" in config ? "chart" : "measure" in config ? "number" : "rows");

/** Renames a widget, or sets what a widget over a table shows (`config`, checked against its table). */
const update = memberProcedure
  .input(z.object({ id: z.string(), title: Title.optional(), config: UpdateConfig.optional() }))
  .handler(async ({ input, context }) => {
    const workspaceId = context.access.workspaceId;
    const row = await context.db.transaction(async (tx) => {
      const widget = await lockedWidget(tx, context, input.id);
      await refuseNaming(tx, context, widget.tableId ? [widget.tableId] : [], "data.table.managersOnlyPage");
      let config: WidgetConfig | undefined;
      if (input.config) {
        if (widget.type === "workflow-form" || widget.type === "trigger-form") throw new ORPCError("BAD_REQUEST", message("pages.formNoFields"));
        if (configType(input.config) !== (widget.type === "grid" || widget.type === "table" ? "rows" : widget.type))
          throw new ORPCError("BAD_REQUEST", message("pages.otherSettings"));
        if ("measure" in input.config) config = input.config;
        else {
          // Only what the widget's type keeps: a Grid has a cover, a Table a sort.
          const { fieldIds, coverFieldId, sort } = input.config;
          config = widget.type === "grid" ? { fieldIds, coverFieldId } : { fieldIds, sort };
        }
        await checkConfig(tx, workspaceId, widget.tableId!, config);
      }
      const [updated] = await tx
        .update(widgetsTable)
        .set({ ...(input.title && { title: input.title }), ...(config && { config }) })
        .where(eq(widgetsTable.id, input.id))
        .returning();
      return updated!;
    });
    return toWidget(row, await closedFlows(context, [row]));
  });

const removeWidget = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  await context.db.transaction(async (tx) => {
    await lockedWidget(tx, context, input.id);
    await tx.delete(widgetsTable).where(eq(widgetsTable.id, input.id));
  });
});

const Item = GridPos.extend({ i: z.string() });
const Layouts = z.object({ lg: z.array(Item).max(200), md: z.array(Item).max(200), sm: z.array(Item).max(200) }).partial();

/** Saves the positions of the page's widgets at each breakpoint given; items of other pages are ignored. */
const saveLayout = memberProcedure.input(z.object({ pageId: z.string(), layouts: Layouts })).handler(async ({ input, context }) => {
  await requirePage(context, input.pageId, "edit");
  for (const bp of BREAKPOINTS) {
    for (const item of input.layouts[bp] ?? []) {
      if (!fits(bp, item)) throw new ORPCError("BAD_REQUEST", message("pages.widgetTooWide", { grid: bp }));
    }
  }
  const ids = [...new Set(BREAKPOINTS.flatMap((bp) => (input.layouts[bp] ?? []).map((item) => item.i)))];
  if (ids.length === 0) return;
  await context.db.transaction(async (tx) => {
    await lockedPage(tx, context, input.pageId);
    const rows = await tx
      .select()
      .from(widgetsTable)
      .where(and(eq(widgetsTable.pageId, input.pageId), inArray(widgetsTable.id, ids)))
      .for("update");
    for (const row of rows) {
      const layout = { ...row.layout };
      for (const bp of BREAKPOINTS) {
        const item = input.layouts[bp]?.find((it) => it.i === row.id);
        if (item) layout[bp] = { x: item.x, y: item.y, w: item.w, h: item.h };
      }
      await tx.update(widgetsTable).set({ layout }).where(eq(widgetsTable.id, row.id));
    }
  });
});

export const widgets = { create, update, delete: removeWidget, saveLayout };
