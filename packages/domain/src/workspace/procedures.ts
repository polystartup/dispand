import { ORPCError } from "@orpc/server";
import { message } from "../messages/index.ts";
import { and, count, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  acceptInvitation,
  invitation,
  invitationEmail,
  invitationProvider,
  invitationReturn,
  invitations,
  invite,
  registerInvitation,
  registrationPreview,
  revokeInvitation,
} from "./invitations.ts";
import { lifecycle } from "./lifecycle.ts";
import { automations, automationsHold } from "./automations.ts";
import { contacts, managed, mine, ownedByPerson, people, removePerson } from "./people.ts";
import { reviewSignals } from "../assistant/review.ts";
import { readying } from "./readying.ts";
import { triggerReader } from "../triggers/access.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { strictPermissionsOf } from "../agents/tool-ask.ts";
import { agents, heldDeliveries, organizations, triggers, workspaces, workspaceSettings } from "../db/schema.ts";
import { inScope } from "../db/scope.ts";
import { Checkpoint, checkpointOf, DEFAULT_CHECKPOINT } from "../engine/roots.ts";
import { filesLimitOf, MIB } from "../data/files.ts";
import { memberProcedure, notJob, permittedTo } from "../rpc/context.ts";
import { limitsOf } from "../spending/limits.ts";
import { can } from "./permissions.ts";
import { auditedEverywhere } from "./organization.ts";
import { setRole } from "./roles.ts";
import { builtinTeams, createTeam, deleteTeam, setTeamPermission, teamCandidates, teams, updateAdmins, updateTeam } from "./teams.ts";

/** The workspace's checkpoint. */
const checkpoint = memberProcedure.handler(async ({ context }) => ({ checkpoint: await checkpointOf(context.db, context.access.workspaceId) }));

/**
 * Sets the checkpoint. Each root's next Job is counted against it as it is then: lowering it
 * pauses a root already past it at its next Job; raising it lets the roots going now go further.
 * A root already paused waits for its answer either way. A person sets it; a Job only as an item
 * whose approver (`approvedBy`) sets budgets, read in the write's transaction, whoever else
 * stands behind the Job; with `before`, the checkpoint the item changes it from: it applies only
 * while the checkpoint still is that, compared in the write's transaction. A change leaves its Audit
 * row; the same checkpoint again, none.
 */
const setCheckpoint = permittedTo("budgets")
  .input(z.object({ checkpoint: Checkpoint, before: Checkpoint.optional() }))
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    const { checkpoint, before } = input;
    if (context.job && before === undefined) throw new ORPCError("BAD_REQUEST", message("workspace.checkpointBefore"));
    await context.db.transaction(async (tx) => {
      // No row is the default: the row is made first, so that its value is read, and held, before the write.
      await tx.insert(workspaceSettings).values({ workspaceId, checkpoint: DEFAULT_CHECKPOINT }).onConflictDoNothing();
      const own = eq(workspaceSettings.workspaceId, workspaceId);
      const [row] = await tx.select({ now: workspaceSettings.checkpoint }).from(workspaceSettings).where(own).for("update");
      const { now } = row!;
      // Read once the row is held, so a role lost while it waited refuses it; the refusal undoes the row made.
      if (context.job && !(await can(tx, workspaceId, context.approvedBy, "budgets"))) throw new ORPCError("FORBIDDEN", message("workspace.approverOnly"));
      if (before !== undefined && now !== before) throw new ORPCError("CONFLICT", message("workspace.checkpointMoved", { checkpoint: now }));
      if (now === checkpoint) return;
      await tx.update(workspaceSettings).set({ checkpoint }).where(own);
      await recordAudit(tx, {
        ...calledBy(context),
        action: "workspace.checkpointChanged",
        resource: { type: "workspace", id: workspaceId },
        details: { checkpointBefore: now, checkpointAfter: checkpoint },
      });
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
 * raising it lets agents fill the disk. A change leaves its Audit row in each of its workspaces; the
 * same limit again, none.
 */
const setFilesLimit = permittedTo("settings")
  .use(notJob)
  .input(z.object({ mib: FilesLimitMib }))
  .handler(async ({ input, context }) => {
    // The organization's: its owner's only, whatever their workspace role.
    if (context.access.role !== "owner") throw new ORPCError("FORBIDDEN", message("auth.ownerOnly"));
    const { organizationId } = context.access;
    const filesQuotaBytes = input.mib * MIB;
    const own = eq(organizations.id, organizationId);
    // In the organization's scope: its rows go to its other workspaces too.
    await inScope({ userId: context.actorId, organizationId }, () =>
      context.db.transaction(async (tx) => {
        const [row] = await tx.select({ bytes: organizations.filesQuotaBytes }).from(organizations).where(own).for("update");
        const bytes = row?.bytes ?? null;
        if (bytes === filesQuotaBytes) return;
        await tx.update(organizations).set({ filesQuotaBytes }).where(own);
        await auditedEverywhere(tx, { ownerId: context.actorId, access: context.access }, "workspace.filesLimitChanged", {
          filesLimitMibBefore: bytes === null ? undefined : Math.round(bytes / MIB),
          filesLimitMibAfter: input.mib,
        });
      }),
    );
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
const setStrictPermissions = permittedTo("settings")
  .input(z.object({ strict: z.boolean() }))
  .handler(async ({ input, context }) => {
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

/** Whether the workspace is held (`workspace/gate.ts`), since which export when it was exported to move, or gets ready to be held (`workspace/readying.ts`), and whether its automations are on hold, with what waits: what every page of it says at its top. `late`: how many webhook deliveries its file lacks, which came since. */
const held = memberProcedure.handler(async ({ context }) => {
  const [row] = await context.db
    .select({ heldAt: workspaces.heldAt, exportedAt: workspaces.exportedAt, readying: sql<boolean>`${readying(workspaces.id)}` })
    .from(workspaces)
    .where(eq(workspaces.id, context.access.workspaceId));
  const exportedAt = (row?.heldAt && row.exportedAt) ?? null;
  // Those the export's own read didn't find (`exports/start.ts`), whatever time each was received at.
  const [late] = exportedAt
    ? await context.db
        .select({ n: count() })
        .from(heldDeliveries)
        .innerJoin(triggers, eq(triggers.id, heldDeliveries.triggerId))
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(and(eq(agents.workspaceId, context.access.workspaceId), eq(heldDeliveries.exported, false)))
    : [];
  return {
    held: !!row?.heldAt,
    readying: !!row?.readying,
    exportedAt,
    late: late?.n ?? 0,
    ...(await automationsHold(context.db, context.access.workspaceId, triggerReader(context), context.now?.())),
  };
});

/** What could be better in the workspace (`assistant/review.ts`), its hours read in the workspace's budget time zone. */
const review = memberProcedure.handler(async ({ context }) => {
  const { timeZone } = await limitsOf(context.db, context.access.workspaceId);
  const reader = { id: context.actorId, job: context.job };
  return reviewSignals(context.db, context.access.workspaceId, reader, (context.now ?? (() => new Date()))(), timeZone, context.tools);
});

export const workspace = {
  invite,
  invitations,
  invitation,
  acceptInvitation,
  registerInvitation,
  registrationPreview,
  invitationProvider,
  invitationReturn,
  revokeInvitation,
  invitationEmail,
  mine,
  managed,
  contacts,
  people,
  removePerson,
  ownedBy: ownedByPerson,
  teams,
  createTeam,
  updateTeam,
  deleteTeam,
  builtinTeams,
  teamCandidates,
  setTeamPermission,
  updateAdmins,
  setRole,
  checkpoint,
  setCheckpoint,
  filesLimit,
  setFilesLimit,
  strictPermissions,
  setStrictPermissions,
  review,
  held,
  ...automations,
  ...lifecycle,
};
