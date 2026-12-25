import { and, desc, eq, isNull } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { pages, pageVersions } from "../db/schema.ts";
import type { Powers } from "./powers.ts";

/** What each built page of the workspace may do now: its latest version's powers. The ids they name are in JSON, which no foreign key shows. */
export async function builtPowers(db: Db | Tx, workspaceId: string): Promise<Powers[]> {
  const latest = await db
    .selectDistinctOn([pageVersions.pageId], { powers: pageVersions.powers })
    .from(pageVersions)
    .innerJoin(pages, eq(pages.id, pageVersions.pageId))
    .where(and(eq(pages.workspaceId, workspaceId), isNull(pages.ownerId)))
    .orderBy(pageVersions.pageId, desc(pageVersions.version));
  return latest.map((v) => v.powers);
}
