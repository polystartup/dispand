import { ORPCError } from "@orpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { calledBy, recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { teamMembers, teams, WORKSPACE_ROLES, workspaceMembers } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { memberProcedure, notJob } from "../rpc/context.ts";
import { endPersonSubscriptions } from "../runners/subscriptions.ts";
import { type EndedSignIn, revokeEnded } from "../tools/grants.ts";
import type { Out } from "../engine/views.ts";
import { authorize } from "./authorize.ts";
import { HandOver, handOver, handOverPeople, leftOf } from "./hand-over.ts";
import { endPersonSignIns } from "./people.ts";
import { ensureBuiltinTeams, isAdmin } from "./permissions.ts";
import { adminOnly, builtinRow, holdPeople, ownerOf } from "./teams.ts";

type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

/**
 * What a new workspace role changes besides its row, for the owner's `organization.assign` and an Admin's `setRole` alike.
 * Someone left to read only starts nothing: their personal subscriptions and tool sign-ins there end, as with a removal (the
 * owner stays one). A Read-only person is no Admin: made a member again, they aren't one either. `by`: who changed it. The
 * caller holds the person (`holdPeople`) before it writes their row.
 */
export async function roleChanged(
  tx: Tx,
  set: { organizationId: string; workspaceId: string; userId: string; role: WorkspaceRole },
  by: string,
): Promise<EndedSignIn[]> {
  const { organizationId, workspaceId, userId, role } = set;
  const ended: EndedSignIn[] = [];
  if (!(await authorize(tx, userId, organizationId, workspaceId))) {
    await endPersonSubscriptions(tx, [workspaceId], userId, by);
    ended.push(...(await endPersonSignIns(tx, [workspaceId], userId)));
  }
  if (role === "reader") {
    const admins = tx
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.workspaceId, workspaceId), eq(teams.builtin, "admins")));
    await tx.delete(teamMembers).where(and(eq(teamMembers.userId, userId), inArray(teamMembers.teamId, admins)));
  }
  return ended;
}

const missing = () => new ORPCError("NOT_FOUND", message("workspace.membershipNotFound"));

/**
 * An Admin changes the role of someone already in the workspace, themself included: an Admin's own act, never a Job's, an
 * approved item's or a page's (no tool names it). Never the organization's owner, whose role is the organization's, and
 * never an insert: putting someone in a workspace stays the owner's (`organization.assign`). Every role change and Admins
 * change of the workspace holds the Admins row first, so two Admins changing each other go one after the other, and the
 * second is read as the first left them. The row is replaced rather than updated, which the person's row lock serializes
 * as an update would. The same role again changes nothing and leaves no Audit row. Someone made Read-only hands over what they
 * own as chosen (`items`), as with a removal.
 */
export const setRole = memberProcedure
  .use(notJob)
  .input(z.object({ userId: z.string().min(1), role: z.enum(WORKSPACE_ROLES), items: HandOver.optional() }))
  .handler(async ({ input, context }) => {
    const { organizationId, workspaceId } = context.access;
    const ended: EndedSignIn[] = [];
    const out: Out[] = [];
    const done = await context.db.transaction(async (tx) => {
      await ensureBuiltinTeams(tx, workspaceId);
      const [admins] = await builtinRow(tx, workspaceId, "admins");
      // A lock that holds nothing refuses: what follows is read under it.
      if (!admins || !(await isAdmin(tx, workspaceId, context.actorId))) throw adminOnly();
      const [owner] = await ownerOf(tx, workspaceId);
      if (!owner || owner.userId === input.userId) throw missing();
      await holdPeople(tx, handOverPeople(input.userId, input.items, context.actorId), "alone");
      const here = and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, input.userId));
      const [was] = await tx.select({ role: workspaceMembers.role }).from(workspaceMembers).where(here);
      if (!was) throw missing();
      if (was.role === input.role) return { changed: false };
      // What they own is handed over while both still have their role, as a removal does: an Admin making themself Read-only
      // still oversees their private items.
      const handed =
        input.items && input.role === "reader"
          ? (
              await handOver(
                tx,
                { engine: context.engine, actorId: context.actorId },
                { organizationId, workspaceIds: [workspaceId], from: input.userId, choice: input.items },
                out,
              )
            ).get(workspaceId)
          : undefined;
      await tx.delete(workspaceMembers).where(here);
      await tx.insert(workspaceMembers).values({ workspaceId, userId: input.userId, role: input.role });
      ended.push(...(await roleChanged(tx, { organizationId, workspaceId, userId: input.userId, role: input.role }, context.actorId)));
      await recordAudit(tx, {
        ...calledBy(context),
        action: "workspace.memberAssigned",
        resource: { type: "workspace", id: workspaceId },
        details: { userId: input.userId, role: input.role, ...handed },
      });
      return { changed: true, ...(handed && leftOf([handed])) };
    });
    // Their tool accounts' tokens are revoked at the provider once the change is committed, as with a removal.
    context.engine.settled(out);
    await revokeEnded(context, ended);
    if (done.changed) context.engine.questionChanged(workspaceId);
    return done;
  });
