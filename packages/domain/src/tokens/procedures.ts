import { randomBytes } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../audit/record.ts";
import { accessTokens, organizationMembers, user, workspaceMembers } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { message } from "../messages/index.ts";
import { allowed, memberProcedure, notJob, readerProcedure } from "../rpc/context.ts";
import { authorize } from "../workspace/authorize.ts";
import { TOKEN_DAYS, TOKEN_GROUPS } from "./model.ts";
import { digestOf, endTokens, heldGroups, TOKEN_PREFIX } from "./tokens.ts";

// A person's access tokens in the workspace the request names: theirs to make, list and revoke, and
// for a manager the workspace's others to list and revoke. A reader makes none, and lists and revokes
// those they have left from before.

const DAY = 24 * 3600_000;

/** A token as it is listed: its first characters, never the rest. */
const shown = {
  id: accessTokens.id,
  name: accessTokens.name,
  groups: accessTokens.groups,
  prefix: accessTokens.prefix,
  createdAt: accessTokens.createdAt,
  endsAt: accessTokens.endsAt,
  lastUsedAt: accessTokens.lastUsedAt,
};

/** Makes a token and returns it: the only time it is ever shown, as only its digest is stored. */
const create = memberProcedure
  .use(notJob)
  .input(z.object({ name: z.string().trim().min(1).max(100), days: z.literal(TOKEN_DAYS), groups: z.array(z.enum(TOKEN_GROUPS)).min(1) }))
  .handler(({ input, context }) =>
    context.db.transaction(async (tx) => {
      const { organizationId, workspaceId } = context.access;
      const userId = context.actorId;
      // Their memberships held until this commits: a removal under way then sees this token and ends it, or this finds no role.
      await tx
        .select({ userId: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
        .for("share");
      await tx
        .select({ userId: organizationMembers.userId })
        .from(organizationMembers)
        .where(and(eq(organizationMembers.organizationId, organizationId), eq(organizationMembers.userId, userId)))
        .for("share");
      const role = await authorize(tx, userId, organizationId, workspaceId);
      if (!role) throw new ORPCError("NOT_FOUND", message("workspace.membershipNotFound"));
      if ((await heldGroups(tx, workspaceId, userId, role, input.groups)).length !== input.groups.length)
        throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
      const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
      const createdAt = new Date();
      const [made] = await tx
        .insert(accessTokens)
        .values({
          id: newId("tok"),
          userId,
          workspaceId,
          name: input.name,
          // Each once, in the list's order.
          groups: TOKEN_GROUPS.filter((g) => input.groups.includes(g)),
          tokenHash: digestOf(token),
          prefix: token.slice(0, 8),
          createdAt,
          endsAt: new Date(createdAt.getTime() + input.days * DAY),
        })
        .returning(shown);
      await recordAudit(tx, {
        workspaceId,
        ownerId: userId,
        actor: { type: "user", userId },
        action: "token.created",
        resource: { type: "token", id: made!.id },
        details: { tokenName: made!.name, groups: made!.groups.join(",") },
      });
      return { ...made!, token };
    }),
  );

const list = readerProcedure.use(notJob).handler(async ({ context }) => {
  const { workspaceId } = context.access;
  const here = eq(accessTokens.workspaceId, workspaceId);
  const mine = await context.db
    .select(shown)
    .from(accessTokens)
    .where(and(here, eq(accessTokens.userId, context.actorId)))
    .orderBy(desc(accessTokens.createdAt), desc(accessTokens.id));
  // Null but to who invites and removes people: the workspace's other tokens are theirs to see.
  const others = (await allowed(context, "people"))
    ? await context.db
        .select({ ...shown, person: user.name })
        .from(accessTokens)
        .innerJoin(user, eq(user.id, accessTokens.userId))
        .where(and(here, ne(accessTokens.userId, context.actorId)))
        .orderBy(desc(accessTokens.createdAt), desc(accessTokens.id))
    : null;
  return { mine, others };
});

/** Ends a token of this workspace at once: the person's own or, for who invites and removes people, another person's. */
const revoke = readerProcedure
  .use(notJob)
  .input(z.object({ tokenId: z.string().min(1).max(100) }))
  .handler(({ input, context }) =>
    context.db.transaction(async (tx) => {
      const { workspaceId } = context.access;
      const token = and(eq(accessTokens.id, input.tokenId), eq(accessTokens.workspaceId, workspaceId));
      const own = and(token, eq(accessTokens.userId, context.actorId));
      const revoked =
        (await endTokens(tx, own, { action: "token.revoked", details: { by: "self" } }, context.actorId)) ||
        ((await allowed({ ...context, db: tx }, "people")) &&
          (await endTokens(tx, token, { action: "token.revoked", details: { by: "manager" } }, context.actorId)));
      if (!revoked) throw new ORPCError("NOT_FOUND", message("tokens.notFound"));
      return { revoked: true };
    }),
  );

export const accessTokenProcedures = { create, list, revoke };
