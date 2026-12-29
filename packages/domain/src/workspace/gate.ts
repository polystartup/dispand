import { ORPCError } from "@orpc/server";
import { and, eq, isNotNull, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { workspaces } from "../db/schema.ts";
import { HELD, inScope, refusalOf, refuses, SYSTEM, type OrganizationRefusal } from "../db/scope.ts";
import { english, isMessageKey, message, type MessageKey } from "../messages/index.ts";
import { meter, spanEvent } from "../telemetry/index.ts";

// The organization gate: an install may refuse an organization (`Tenancy.refusal`). What reaches
// into one is checked at use, once its caller is admitted there, and answers FORBIDDEN with the
// install's message and link.
//
// The workspace hold: its organization's owner may hold one workspace (`workspace/hold.ts`). The database refuses
// every write into it (`dispand_refuse_held()`), and `heldRefusal` turns that into what a person reads. What spans
// workspaces leaves the held ones out (`notHeld`), so that one never fails the others' work.
//
// The automations hold: a manager may hold what starts by itself (`workspace/automations.ts`), for as long as they want. Only
// the scheduler's claims ask for it (`automationsHeld`, `automationsNotHeld` in `engine/discovery.ts`): chats, people's own
// Jobs, consults and running Jobs go on, and nothing people change is refused.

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

/** Why a held workspace's database refused a write (`HELD`), as the error to answer with; undefined for any other error. */
export function heldRefusal(err: unknown): ORPCError<"FORBIDDEN", unknown> | undefined {
  for (let at = err; at instanceof Error; at = at.cause) {
    const { code, detail } = at as { code?: unknown; detail?: unknown };
    if (code === HELD) return heldError(typeof detail === "string" ? detail : "");
  }
  return undefined;
}

const heldError = (workspace: string, key: "workspace.held" | "workspace.heldCancelMove" = "workspace.held") =>
  new ORPCError("FORBIDDEN", message(key, { workspace }));

/**
 * Throws while a workspace `where` names is held, where the database wouldn't say so in time: before an effect outside it
 * that no write comes before, or for a change that writes no row of the workspace. Ask only once the caller is admitted there.
 * `key`: its words, when the caller must cancel the move first.
 */
export async function refuseHeld(db: Db | Tx, where: SQL | undefined, key?: "workspace.heldCancelMove"): Promise<void> {
  const [row] = await db
    .select({ name: workspaces.name })
    .from(workspaces)
    .where(and(where, isNotNull(workspaces.heldAt)))
    .limit(1);
  if (row) throw heldError(row.name, key);
}

/** A row whose workspace (`of`) isn't held: asked by all that writes in several workspaces at once. */
export const notHeld = (of: SQLWrapper): SQL => sql`${of} not in (select h.id from ${workspaces} h where h.held_at is not null)`;

/** `work`, which only keeps note of something as it is read or used: undefined, nothing written, while its workspace is held. */
export async function unlessHeld<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (err) {
    if (heldRefusal(err)) return undefined;
    throw err;
  }
}

/** `organizationRefusal` of a workspace's organization, read under SYSTEM only when the install may refuse one. */
export async function workspaceRefusal(db: Db, workspaceId: string, path: RefusalPath): Promise<ORPCError<"FORBIDDEN", unknown> | undefined> {
  if (!refuses(db)) return undefined;
  const [placed] = await inScope(SYSTEM, () => db.select({ organizationId: workspaces.organizationId }).from(workspaces).where(eq(workspaces.id, workspaceId)));
  return placed && organizationRefusal(db, placed.organizationId, path);
}

/** For a plain HTTP route (a file, an OAuth callback): a refusal as 403 with its sentence; anything else is thrown on. */
export function answerRefusal(thrown: unknown): Response {
  const err = heldRefusal(thrown) ?? thrown;
  if (err instanceof ORPCError && err.code === "FORBIDDEN")
    return new Response(err.message, { status: 403, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  throw err;
}
