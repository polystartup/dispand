import { ORPCError } from "@orpc/server";
import { message } from "../messages/index.ts";
import { and, count, eq, gte, sql } from "drizzle-orm";
import { z } from "zod";
import { acceptInvitation, invitation, invitations, invite, registerInvitation, registrationPreview, revokeInvitation } from "./invitations.ts";
import { lifecycle } from "./lifecycle.ts";
import { contacts, managed, mine, people, removePerson } from "./people.ts";
import { reviewSignals } from "../assistant/review.ts";
import { readying } from "./readying.ts";
import { recordAudit } from "../audit/record.ts";
import { strictPermissionsOf } from "../agents/tool-ask.ts";
import { agents, heldDeliveries, organizations, triggers, workspaces, workspaceSettings } from "../db/schema.ts";
import { checkpointOf, DEFAULT_CHECKPOINT } from "../engine/roots.ts";
import { filesLimitOf } from "../data/files.ts";
import { managerProcedure, memberProcedure, notJob } from "../rpc/context.ts";
import { limitsOf } from "../spending/limits.ts";
import { manages } from "./authorize.ts";

/** How many Jobs of one root cause go before a person is asked to let them go on. */
export const Checkpoint = z.number().int().min(1).max(100_000);

/** The workspace's checkpoint. */
const checkpoint = memberProcedure.handler(async ({ context }) => ({ checkpoint: await checkpointOf(context.db, context.access.workspaceId) }));

/**
 * Sets the checkpoint. Each root's next Job is counted against it as it is then: lowering it
 * pauses a root already past it at its next Job; raising it lets the roots going now go further.
 * A root already paused waits for its answer either way. A person sets it; a Job only as an item
 * whose approver (`approvedBy`) manages the workspace, read in the write's transaction, whoever else
 * stands behind the Job; with `before`, the checkpoint the item changes it from: it applies only
 * while the checkpoint still is that, compared in the write.
 */
const setCheckpoint = managerProcedure.input(z.object({ checkpoint: Checkpoint, before: Checkpoint.optional() })).handler(async ({ input, context }) => {
  const { workspaceId } = context.access;
  const { checkpoint, before } = input;
  if (context.job && before === undefined) throw new ORPCError("BAD_REQUEST", message("workspace.checkpointBefore"));
  await context.db.transaction(async (tx) => {
    const returning = { checkpoint: workspaceSettings.checkpoint };
    const [set] =
      before === undefined
        ? await tx
            .insert(workspaceSettings)
            .values({ workspaceId, checkpoint })
            .onConflictDoUpdate({ target: workspaceSettings.workspaceId, set: { checkpoint } })
            .returning(returning)
        : before === DEFAULT_CHECKPOINT
          ? // No row is the default: the row is made, or changed only while it still holds the default.
            await tx
              .insert(workspaceSettings)
              .values({ workspaceId, checkpoint })
              .onConflictDoUpdate({ target: workspaceSettings.workspaceId, set: { checkpoint }, setWhere: eq(workspaceSettings.checkpoint, before) })
              .returning(returning)
          : await tx
              .update(workspaceSettings)
              .set({ checkpoint })
              .where(and(eq(workspaceSettings.workspaceId, workspaceId), eq(workspaceSettings.checkpoint, before)))
              .returning(returning);
    // Read once the write holds its row, so a role lost while it waited refuses it; the refusal undoes the write.
    if (context.job && !(await manages(tx, workspaceId, context.approvedBy))) throw new ORPCError("FORBIDDEN", message("workspace.approverOnly"));
    if (!set) throw new ORPCError("CONFLICT", message("workspace.checkpointMoved", { checkpoint: await checkpointOf(tx, workspaceId) }));
  });
  return { checkpoint };
});

/** How many MiB of files the organization keeps (`organizations.files_quota_bytes`): 1 MiB to 1 TiB. */
export const FilesLimitMib = z.number().int().min(1).max(1_048_576);

/** The organization's limit on its files, in MiB (10 GiB until set; null: no limit). */
const filesLimit = memberProcedure.handler(async ({ context }) => ({ mib: await filesLimitOf(context.db, context.access.workspaceId) }));

/**
 * Sets the organization's limit on its files, for all its workspaces. Files already kept stay: a
 * lower limit only refuses the next files that would pass it. The organization owner's only:
 * raising it lets agents fill the disk.
 */
const setFilesLimit = managerProcedure
  .use(notJob)
  .input(z.object({ mib: FilesLimitMib }))
  .handler(async ({ input, context }) => {
    // The organization's: its owner's only, whatever their workspace role.
    if (context.access.role !== "owner") throw new ORPCError("FORBIDDEN", message("auth.ownerOnly"));
    const { organizationId } = context.access;
    await context.db
      .update(organizations)
      .set({ filesQuotaBytes: input.mib * 1024 * 1024 })
      .where(eq(organizations.id, organizationId));
    return { mib: input.mib };
  });

/** Whether strict permissions are on (off until set). */
const strictPermissions = memberProcedure.handler(async ({ context }) => ({ strict: await strictPermissionsOf(context.db, context.access.workspaceId) }));

/**
 * Turns strict permissions on or off: on, a remembered choice holds only while its tool's
 * actions, its plugin's commit, its skill's files and its agent's configuration are as they were
 * when it was given (`agents/tool-ask.ts`); off, only its tool's address and transport count.
 * The owner's only: turning it off widens what agents may run unasked, so no tool or proposal can ask for it (`NOT_TOOLS`).
 * Each switch leaves its Audit row; the same choice again, none.
 */
const setStrictPermissions = managerProcedure.input(z.object({ strict: z.boolean() })).handler(async ({ input, context }) => {
  const { workspaceId } = context.access;
  const { strict } = input;
  await context.db.transaction(async (tx) => {
    const switched = { strictPermissions: strict };
    const from = eq(workspaceSettings.strictPermissions, !strict);
    const rows = strict
      ? await tx
          .insert(workspaceSettings)
          .values({ workspaceId, ...switched })
          .onConflictDoUpdate({ target: workspaceSettings.workspaceId, set: switched, setWhere: from })
          .returning({ id: workspaceSettings.workspaceId })
      : // No row is off already: turning it off makes none.
        await tx
          .update(workspaceSettings)
          .set(switched)
          .where(and(eq(workspaceSettings.workspaceId, workspaceId), from))
          .returning({ id: workspaceSettings.workspaceId });
    if (!rows.length) return;
    await recordAudit(tx, {
      workspaceId,
      ownerId: context.actorId,
      actor: { type: "user", userId: context.actorId },
      action: "workspace.strictPermissionsSwitched",
      resource: { type: "workspace", id: workspaceId },
      details: { status: strict ? "on" : "off" },
    });
  });
  // Grants that stop holding leave the sessions already running too.
  if (strict) await context.engine.narrowWorkspaceSessions(workspaceId, context.db);
  return { strict };
});

/** Whether the workspace is held (`workspace/gate.ts`), since which export when it was exported to move, or gets ready to be held (`workspace/readying.ts`): what every page of it says at its top. `late`: how many webhook deliveries came since that export, which its file lacks. */
const held = memberProcedure.handler(async ({ context }) => {
  const [row] = await context.db
    .select({ heldAt: workspaces.heldAt, exportedAt: workspaces.exportedAt, readying: sql<boolean>`${readying(workspaces.id)}` })
    .from(workspaces)
    .where(eq(workspaces.id, context.access.workspaceId));
  const exportedAt = (row?.heldAt && row.exportedAt) ?? null;
  // Since the export was asked for: one that came as it began to be read may be in the file too, never the other way.
  const [late] = exportedAt
    ? await context.db
        .select({ n: count() })
        .from(heldDeliveries)
        .innerJoin(triggers, eq(triggers.id, heldDeliveries.triggerId))
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(and(eq(agents.workspaceId, context.access.workspaceId), gte(heldDeliveries.receivedAt, exportedAt)))
    : [];
  return { held: !!row?.heldAt, readying: !!row?.readying, exportedAt, late: late?.n ?? 0 };
});

/** What could be better in the workspace (`assistant/review.ts`), its hours read in the workspace's budget time zone. */
const review = memberProcedure.handler(async ({ context }) => {
  const { timeZone } = await limitsOf(context.db, context.access.workspaceId);
  return reviewSignals(context.db, context.access.workspaceId, { id: context.actorId, job: context.job }, (context.now ?? (() => new Date()))(), timeZone);
});

export const workspace = {
  invite,
  invitations,
  invitation,
  acceptInvitation,
  registerInvitation,
  registrationPreview,
  revokeInvitation,
  mine,
  managed,
  contacts,
  people,
  removePerson,
  checkpoint,
  setCheckpoint,
  filesLimit,
  setFilesLimit,
  strictPermissions,
  setStrictPermissions,
  review,
  held,
  ...lifecycle,
};
