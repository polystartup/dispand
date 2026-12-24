import { ORPCError } from "@orpc/server";
import { and, eq, isNotNull, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { workspaces } from "../db/schema.ts";
import { inScope, refusalOf, refuses, SYSTEM, type OrganizationRefusal } from "../db/scope.ts";
import { english, isMessageKey, message, type MessageKey } from "../messages/index.ts";
import { meter, spanEvent } from "../telemetry/index.ts";

// The organization gate: an install may refuse an organization (`Tenancy.refusal`). What reaches
// into one is checked at use, once its caller is admitted there, and answers FORBIDDEN with the
// install's message and link.
//
// The workspace hold: its organization's owner may pause one workspace (`workspaces.held_at`). Its work
// waits as a refused organization's does, both decided by `workWaits`; people read it and change nothing
// (`refuseHeld`, asked by every procedure `rpc/kinds.ts` classes as a write).
//
// The automations hold: a manager may hold what starts by itself (`workspaces.automations_held_at`), for as long as they
// want. Only the scheduler's claims ask for it (`workWaits`, `unattended`): chats, people's own Jobs, consults and running
// Jobs go on, and nothing people change is refused.

/** Where a refusal was met: its metric's only attribute, never the organization, the link or words. */
export type RefusalPath = "request" | "stream" | "job_call" | "work";

const refusals = meter("workspace").counter("dispand.organization.refusals", {
  description: "Uses of an organization its install refuses, by where they were met",
});

/**
 * An error's options for an organization the install refuses: the message key it registered, else
 * `organization.refused`, with its link and the organization as data.
 */
export function refusedMessage(
  refusal: OrganizationRefusal,
  organizationId: string,
): { message: string; data: { key: MessageKey; link: string; organizationId: string } } {
  const key: MessageKey = isMessageKey(refusal.key) ? refusal.key : "organization.refused";
  return { message: english(key), data: { key, link: refusal.link, organizationId } };
}

/**
 * The install's refusal of the organization as the error to answer with, counted; undefined while
 * it may be used. Ask only once the caller is admitted there: an outsider's NOT_FOUND tells nothing.
 */
export function organizationRefusal(db: Db, organizationId: string, path: RefusalPath): ORPCError<"FORBIDDEN", unknown> | undefined {
  const refusal = refusalOf(db, organizationId);
  if (!refusal) return undefined;
  refusals.add(1, { "dispand.refusal.path": path });
  spanEvent("organization.refused", { "dispand.organization.id": organizationId, "dispand.refusal.path": path });
  return new ORPCError("FORBIDDEN", refusedMessage(refusal, organizationId));
}

/** Throws the refusal of a request into the organization, if the install refuses it. */
export function refuseOrganization(db: Db, organizationId: string): void {
  const refused = organizationRefusal(db, organizationId, "request");
  if (refused) throw refused;
}

/** What a workspace's row says of whether its work may go on, read with whatever names the workspace. */
export const workPlace = {
  workspaceId: workspaces.id,
  organizationId: workspaces.organizationId,
  heldAt: workspaces.heldAt,
  automationsHeldAt: workspaces.automationsHeldAt,
};
export type WorkPlace = { workspaceId: string; organizationId: string; heldAt: Date | null; automationsHeldAt: Date | null };

/**
 * Whether the workspace's work waits now: it is held, or the install refuses its organization. The one
 * check of the scheduler's claims, the slots and the engine, so work meets both the same way. `unattended`: new work
 * nobody starts, which waits while the workspace's automations are on hold too. Counted where `path` says it was met.
 */
export function workWaits(db: Db, place: WorkPlace, path?: RefusalPath, { unattended = false }: { unattended?: boolean } = {}): boolean {
  if (place.heldAt) {
    if (path) spanEvent("workspace.held", { "dispand.workspace.id": place.workspaceId, "dispand.refusal.path": path });
    return true;
  }
  if (unattended && place.automationsHeldAt) {
    if (path) spanEvent("workspace.automationsHeld", { "dispand.workspace.id": place.workspaceId, "dispand.refusal.path": path });
    return true;
  }
  return path ? !!organizationRefusal(db, place.organizationId, path) : !!refusalOf(db, place.organizationId);
}

/** Why a workspace `where` names can't be changed: it is held. Ask only once the caller is admitted there, in a scope that reads it. */
export async function heldRefusal(db: Db | Tx, where: SQL | undefined): Promise<ORPCError<"FORBIDDEN", unknown> | undefined> {
  const [row] = await db
    .select({ name: workspaces.name })
    .from(workspaces)
    .where(and(where, isNotNull(workspaces.heldAt)))
    .limit(1);
  return row && new ORPCError("FORBIDDEN", message("workspace.held", { workspace: row.name }));
}

/** Throws while a workspace `where` names is held (`heldRefusal`). */
export async function refuseHeld(db: Db | Tx, where: SQL | undefined): Promise<void> {
  const refused = await heldRefusal(db, where);
  if (refused) throw refused;
}

/** `organizationRefusal` of a workspace's organization, read under SYSTEM only when the install may refuse one. */
export async function workspaceRefusal(db: Db, workspaceId: string, path: RefusalPath): Promise<ORPCError<"FORBIDDEN", unknown> | undefined> {
  if (!refuses(db)) return undefined;
  const [placed] = await inScope(SYSTEM, () => db.select({ organizationId: workspaces.organizationId }).from(workspaces).where(eq(workspaces.id, workspaceId)));
  return placed && organizationRefusal(db, placed.organizationId, path);
}

/** Why nothing may be changed in the workspace `place`, read there whatever scope the caller is in: its organization's refusal, else its hold. */
export async function changeRefusal(
  db: Db,
  place: { userId?: string; organizationId: string; workspaceId: string },
  path: RefusalPath,
): Promise<ORPCError<"FORBIDDEN", unknown> | undefined> {
  const { userId, organizationId, workspaceId } = place;
  return (
    organizationRefusal(db, organizationId, path) ??
    (await inScope({ ...(userId && { userId }), organizationId, workspaceId }, () => heldRefusal(db, eq(workspaces.id, workspaceId))))
  );
}

/** For a plain HTTP route (a file, an OAuth callback): a refusal as 403 with its sentence; anything else is thrown on. */
export function answerRefusal(err: unknown): Response {
  if (err instanceof ORPCError && err.code === "FORBIDDEN")
    return new Response(err.message, { status: 403, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  throw err;
}
