import { accessible, type Caller } from "../access/check.ts";
import { everyone } from "../access/kinds.ts";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { calledBy, recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, marketplaces, pages, pageVersions, tables, triggers, user } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { refuseNaming } from "../data/managers-only.ts";
import { inScope, type TableMark, tableMark } from "../data/table-access.ts";
import { itemsView } from "../platform/proposals.ts";
import { memberProcedure } from "../rpc/context.ts";
import { triggerReader } from "../triggers/access.ts";
import { JOB } from "../triggers/model.ts";
import { isBuilt } from "./built.ts";
import { declared, pagePermissions, PAGE_POWERS, type PageShown, type Powers, tableIdsOf, withoutAddresses } from "./powers.ts";
import { withdrawOpen } from "./requests.ts";
import { can, holdsAll } from "../workspace/permissions.ts";

// The versions of a page agents built: one per approval. The latest is the page, for everyone.

/** The versions of a page that are kept, its latest included. */
export const KEPT_VERSIONS = 20;

/**
 * Holds a built page until the end of the transaction, so one version is added at a time: its title and its latest version,
 * or nothing once it is gone, or `caller` may no longer change it.
 */
export async function holdPage(tx: Tx, workspaceId: string, id: string, caller?: Caller): Promise<{ title: string; version: number } | undefined> {
  const [row] = await tx
    .select({ title: pages.title })
    .from(pages)
    .where(and(eq(pages.id, id), isBuilt, eq(pages.workspaceId, workspaceId), caller ? accessible("page", caller, "edit") : undefined))
    .for("update");
  if (!row) return undefined;
  const [now] = await tx
    .select({ version: pageVersions.version })
    .from(pageVersions)
    .where(eq(pageVersions.pageId, id))
    .orderBy(desc(pageVersions.version))
    .limit(1);
  return { title: row.title, version: now!.version };
}

/**
 * Adds a page's next version, which becomes the page, and drops the oldest past those kept. The requests it asked that still
 * wait are withdrawn (`withdrawOpen`): whether any were, to tell the Inbox once it commits.
 */
export async function addVersion(tx: Tx, workspaceId: string, next: typeof pageVersions.$inferInsert & { approvedBy: string }): Promise<boolean> {
  await tx.insert(pageVersions).values(next);
  await tx.delete(pageVersions).where(and(eq(pageVersions.pageId, next.pageId), lte(pageVersions.version, next.version - KEPT_VERSIONS)));
  return withdrawOpen(tx, workspaceId, next.pageId, next.approvedBy, "new_version");
}

/** The first table these powers name that the workspace doesn't have, if any. */
export async function missingTable(db: Db, workspaceId: string, powers: Powers): Promise<string | undefined> {
  const named = tableIdsOf(powers);
  if (named.length === 0) return undefined;
  const known = await db
    .select({ id: tables.id })
    .from(tables)
    .where(and(inArray(tables.id, named), eq(tables.workspaceId, workspaceId)));
  return named.find((id) => !known.some((table) => table.id === id));
}

/**
 * The agents whose triggers, turned on now, wait for a change of rows that powers can make: what each of `given` starts (`PageShown`).
 * `reader`: a Job reading its own card, which names only triggers whose agent it reaches; the others count as private starts.
 */
export async function startedBy(db: Db, workspaceId: string, given: Powers[], reader?: Caller): Promise<PageShown[]> {
  const open = reader ? and(everyone("trigger"), accessible("agent", reader, "view"))! : everyone("trigger");
  const waiting = await db
    .select({ agentId: triggers.agentId, config: triggers.config, table: tableMark, open: sql<boolean>`coalesce(${open}, false)` })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .leftJoin(tables, eq(tables.id, sql`${triggers.config}->>'tableId'`))
    .where(and(eq(agents.workspaceId, workspaceId), eq(triggers.enabled, true), sql`${triggers.config}->>'kind' = 'primitive'`));
  return given.map((powers) => {
    const makes = (table: TableMark, operations: string[]) =>
      declared(powers).some((power) => {
        const entry = PAGE_POWERS[power];
        const on = powers[power];
        return "fires" in entry && entry.fires.some((o) => operations.includes(o)) && (typeof on === "string" || Array.isArray(on)) && inScope(on, table);
      });
    const starts = new Map<string, Set<string>>();
    let privateStarts = false;
    for (const { agentId, config, table, open } of waiting)
      if (config.kind === "primitive" && config.tableId !== JOB && table && makes(table, config.operations)) {
        if (open) starts.set(agentId, (starts.get(agentId) ?? new Set()).add(config.tableId));
        else privateStarts = true;
      }
    return { starts: [...starts].map(([agentId, on]) => ({ agentId, tableIds: [...on] })), ...(privateStarts ? { privateStarts } : {}) };
  });
}

/** A built page's kept versions, the latest first: who approved each and what it may do, as its card would say it today. */
export const versions = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const { db, access } = context;
  const found = await db
    .select({ version: pageVersions.version, createdAt: pageVersions.createdAt, powers: pageVersions.powers, approvedBy: user.name })
    .from(pageVersions)
    .innerJoin(pages, eq(pages.id, pageVersions.pageId))
    .leftJoin(user, eq(user.id, pageVersions.approvedBy))
    .where(and(eq(pages.id, input.id), eq(pages.workspaceId, access.workspaceId), accessible("page", triggerReader(context), "view")))
    .orderBy(desc(pageVersions.version));
  if (found.length === 0) throw new ORPCError("NOT_FOUND", message("pages.notFound"));
  // The addresses a page would invite are for who invites people.
  const shown = await can(db, access.workspaceId, context.actorId, "people");
  const rows = shown ? found : found.map((row) => ({ ...row, powers: withoutAddresses(row.powers) }));
  const starts = await startedBy(
    db,
    access.workspaceId,
    rows.map((row) => row.powers),
  );
  // Each plugin's marketplace as it is now; its commit is the one its token binds.
  const offered = rows.flatMap(({ powers }) => powers.installPlugins?.plugins ?? []);
  const markets = offered.length
    ? await db
        .select({ id: marketplaces.id, url: marketplaces.url })
        .from(marketplaces)
        .where(
          and(
            eq(marketplaces.workspaceId, access.workspaceId),
            inArray(
              marketplaces.id,
              offered.map((p) => p.marketplaceId),
            ),
          ),
        )
    : [];
  const withPlugins = (powers: Powers, shown: PageShown): PageShown => {
    const plugins = powers.installPlugins?.plugins.map(({ marketplaceId, entryName, skills }) => ({
      ...{ marketplaceId, entryName, skills },
      marketplace: markets.find((m) => m.id === marketplaceId)?.url ?? null,
    }));
    return plugins ? { ...shown, plugins } : shown;
  };
  const { items, names } = await itemsView(
    db,
    access.workspaceId,
    rows.map(({ powers }, i) => ({ tool: "pages_build", input: { powers }, shown: withPlugins(powers, starts[i]!) })),
    { userId: context.actorId },
  );
  return { versions: rows.map(({ version, createdAt, approvedBy }, i) => ({ version, createdAt, approvedBy, page: items[i]! })), names };
});

/**
 * Makes an earlier version of a built page the page again, for everyone: a copy of it becomes the next version, approved by
 * whoever chose it, who was told what it may do; answers its number. `latest` is the version they saw in use: refused once there is another.
 */
export const restore = memberProcedure
  .input(z.object({ id: z.string(), version: z.number().int(), latest: z.number().int() }))
  .handler(async ({ input, context }) => {
    const out = await context.db.transaction(async (tx) => {
      const { id } = input;
      const page = await holdPage(tx, context.access.workspaceId, id, triggerReader({ ...context, db: tx }));
      if (!page) throw new ORPCError("NOT_FOUND", message("pages.notFound"));
      if (page.version !== input.latest) throw new ORPCError("CONFLICT", message("pages.newVersion"));
      const [old] = await tx
        .select({ code: pageVersions.code, powers: pageVersions.powers, agentId: pageVersions.agentId })
        .from(pageVersions)
        .where(and(eq(pageVersions.pageId, id), eq(pageVersions.version, input.version)));
      if (!old) throw new ORPCError("NOT_FOUND", message("pages.notFound"));
      await refuseNaming(tx, context, tableIdsOf(old.powers), "data.table.managersOnlyPage");
      // One that uses permissions is for who holds them all to bring back, read in this transaction.
      if (!(await holdsAll(tx, context.access.workspaceId, context.actorId, pagePermissions(old.powers))))
        throw new ORPCError("FORBIDDEN", message("pages.managersOnly"));
      const version = page.version + 1;
      const withdrew = await addVersion(tx, context.access.workspaceId, { ...old, pageId: id, version, approvedBy: context.actorId });
      await recordAudit(tx, { ...calledBy(context), action: "page.restored", resource: { type: "page", id } });
      return { version, withdrew };
    });
    if (out.withdrew) context.engine.questionChanged(context.access.workspaceId);
    return { version: out.version };
  });
