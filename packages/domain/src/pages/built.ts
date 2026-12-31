import { desc, eq, type SQLWrapper, sql } from "drizzle-orm";
import { everyone } from "../access/kinds.ts";
import type { Db, Tx } from "../db/client.ts";
import { pages, pageVersions } from "../db/schema.ts";
import type { Powers } from "./powers.ts";

/** Whether the page is one an agent built: it has versions. A person's own page of widgets has none. */
export const isBuilt = sql<boolean>`exists (select 1 from ${pageVersions} where ${pageVersions.pageId} = ${pages.id})`;

/** What each built page of the workspace may do now: its latest version's powers. The ids they name are in JSON, which no foreign key shows. */
export async function builtPowers(db: Db | Tx, workspaceId: string): Promise<Powers[]> {
  const latest = await db
    .selectDistinctOn([pageVersions.pageId], { powers: pageVersions.powers })
    .from(pageVersions)
    .innerJoin(pages, eq(pages.id, pageVersions.pageId))
    .where(eq(pages.workspaceId, workspaceId))
    .orderBy(pageVersions.pageId, desc(pageVersions.version));
  return latest.map((v) => v.powers);
}

/**
 * For a Read-only person: a page they don't own, or one open to everyone. A member made Read-only keeps the Private and Custom pages
 * no one took (`workspace/hand-over.ts`), closed to them as to everyone else.
 */
export const readerOwnsNot = (userId: string | SQLWrapper) => sql`(${pages.ownerId} is distinct from ${userId} or ${everyone("page")})`;
