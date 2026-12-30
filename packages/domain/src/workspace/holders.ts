import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { organizationMembers, PERMISSIONS, type Permission, user, workspaceMembers } from "../db/schema.ts";
import { workspacePeopleRows } from "./people.ts";
import { permissionsOfEach } from "./permissions.ts";

/**
 * The people of a workspace who hold every one of `needs` now (every permission when left out: today's managers and owner):
 * whom to ask for what only they may do. Their permissions read in one query, whatever their number.
 */
export async function holdersIn(
  db: Db | Tx,
  place: { organizationId: string; workspaceId: string },
  needs: readonly Permission[] = PERMISSIONS,
): Promise<{ userId: string; name: string }[]> {
  const people = await workspacePeopleRows(
    db as Db,
    place,
    and(isNull(user.archivedAt), or(eq(organizationMembers.role, "owner"), inArray(workspaceMembers.role, ["manager", "member"]))),
  );
  const held = await permissionsOfEach(
    db,
    place.workspaceId,
    people.map((p) => ({ userId: p.userId, role: p.organizationRole === "owner" ? ("owner" as const) : p.workspaceRole })),
  );
  return people.filter((p) => needs.every((n) => held.get(p.userId)!.includes(n))).map((p) => ({ userId: p.userId, name: p.name }));
}
