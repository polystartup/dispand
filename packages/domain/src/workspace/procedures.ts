import { ORPCError } from "@orpc/server";
import { message } from "../messages/index.ts";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { acceptInvitation, invitation, invitations, invite, registerInvitation, registrationPreview, revokeInvitation } from "./invitations.ts";
import { lifecycle } from "./lifecycle.ts";
import { contacts, managed, mine, people, removePerson } from "./people.ts";
import { reviewSignals } from "../assistant/review.ts";
import { strictPermissionsOf } from "../agents/tool-ask.ts";
import { agents, organizations, triggers, workspaceSettings } from "../db/schema.ts";
import { checkpointOf, DEFAULT_CHECKPOINT } from "../engine/roots.ts";
import { filesLimitOf } from "../data/files.ts";
import { managerProcedure, memberProcedure, notJob, personOrTheirStem } from "../rpc/context.ts";
import { DEFAULT_TIMEZONE } from "../workflows/schedule.ts";
import { privateViewer } from "./access.ts";

/** How many Jobs of one root cause go before a person is asked to let them go on. */
export const Checkpoint = z.number().int().min(1).max(100_000);

/** The workspace's checkpoint. */
const checkpoint = memberProcedure.handler(async ({ context }) => ({ checkpoint: await checkpointOf(context.db, context.access.workspaceId) }));

/**
 * Sets the checkpoint. Each root's next Job is counted against it as it is then: lowering it
 * pauses a root already past it at its next Job; raising it lets the roots going now go further.
 * A root already paused waits for its answer either way. A person sets it; a Job only as their own
 * Stem making an item they approved (`personOrTheirStem`), with `before`, the checkpoint the item
 * changes it from: it applies only while the checkpoint still is that, compared in the write.
 */
const setCheckpoint = managerProcedure
  .use(personOrTheirStem)
  .input(z.object({ checkpoint: Checkpoint, before: Checkpoint.optional() }))
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    const { checkpoint, before } = input;
    if (context.job && before === undefined) throw new ORPCError("BAD_REQUEST", message("workspace.checkpointBefore"));
    const returning = { checkpoint: workspaceSettings.checkpoint };
    const [set] =
      before === undefined
        ? await context.db
            .insert(workspaceSettings)
            .values({ workspaceId, checkpoint })
            .onConflictDoUpdate({ target: workspaceSettings.workspaceId, set: { checkpoint } })
            .returning(returning)
        : before === DEFAULT_CHECKPOINT
          ? // No row is the default: the row is made, or changed only while it still holds the default.
            await context.db
              .insert(workspaceSettings)
              .values({ workspaceId, checkpoint })
              .onConflictDoUpdate({ target: workspaceSettings.workspaceId, set: { checkpoint }, setWhere: eq(workspaceSettings.checkpoint, before) })
              .returning(returning)
          : await context.db
              .update(workspaceSettings)
              .set({ checkpoint })
              .where(and(eq(workspaceSettings.workspaceId, workspaceId), eq(workspaceSettings.checkpoint, before)))
              .returning(returning);
    if (!set) throw new ORPCError("CONFLICT", message("workspace.checkpointMoved", { checkpoint: await checkpointOf(context.db, workspaceId) }));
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
 */
const setStrictPermissions = managerProcedure.input(z.object({ strict: z.boolean() })).handler(async ({ input, context }) => {
  await context.db
    .insert(workspaceSettings)
    .values({ workspaceId: context.access.workspaceId, strictPermissions: input.strict })
    .onConflictDoUpdate({ target: workspaceSettings.workspaceId, set: { strictPermissions: input.strict } });
  // Grants that stop holding leave the sessions already running too.
  if (input.strict) await context.engine.narrowWorkspaceSessions(context.access.workspaceId, context.db);
  return { strict: input.strict };
});

/**
 * What could be better in the workspace (`assistant/review.ts`). Hours are read in the time zone
 * of the Assistant's review, which is the owner's once they turned it on.
 */
const review = memberProcedure.handler(async ({ context }) => {
  // Whose Assistant the reader sees: a shared Job reads neither its review's time zone nor its signals.
  const sees = await privateViewer({ db: context.db, job: context.job, ownerId: context.actorId });
  const [assistantReview] = await context.db
    .select({ config: triggers.config })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(eq(agents.ownerId, sees), eq(agents.workspaceId, context.access.workspaceId), eq(triggers.builtIn, "review"), eq(agents.builtIn, "assistant")));
  const timezone = assistantReview?.config.kind === "schedule" ? assistantReview.config.timezone : DEFAULT_TIMEZONE;
  return reviewSignals(context.db, context.access.workspaceId, { id: context.actorId, sees }, (context.now ?? (() => new Date()))(), timezone);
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
  ...lifecycle,
};
