import { and, eq, isNull, or, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { harnesses, runners, triggers } from "../db/schema.ts";
import { ownWork, type RunFacts } from "./grants.ts";

// A Private runner or harness (a model key, or a CLI on a runner) serves only its owner's own work, private to them, as their
// private account on a tool does (`ownWork`), read when used; a Workspace one serves anyone's.

/** The one person whose Private runners and harnesses may serve the run `runId`: whose own work it is, read now; else null. */
export const servedFor = async (db: Db | Tx, runId: string | undefined): Promise<string | null> => (runId ? (await ownWork(db, runId)).person : null);

/**
 * `servedFor` of `run`, or of a Job not made yet (no `id`), such as a Take next list's next one: its trigger's owner's
 * when it is their private trigger whose private use holds, as `ownWork` will read the Job once made; else null.
 */
export async function servedForFacts(db: Db | Tx, run: RunFacts): Promise<string | null> {
  if (run.id) return servedFor(db, run.id);
  if (!run.triggerId || !run.ownerId) return null;
  const [t] = await db
    .select({ access: triggers.access, ownerId: triggers.ownerId, openedBy: triggers.privateOpenedBy })
    .from(triggers)
    .where(eq(triggers.id, run.triggerId));
  return t?.access === "private" && t.ownerId === run.ownerId && t.openedBy === run.ownerId ? run.ownerId : null;
}

/** Whether `item` may serve the work of `person` (`servedFor`). */
export const serves = (item: { access: string; ownerId: string | null }, person: string | null): boolean =>
  item.access === "workspace" || (person !== null && item.ownerId === person);

/**
 * Whether the harness a session runs on, and its runner, serve the run `runId` now: read at each use of the session (a
 * start, a resume, a message, an answer), as a conversation shared since is no longer its person's own work. One since
 * deleted is no harness's to refuse here.
 */
export async function servesNow(db: Db | Tx, runId: string, harness: { id: string; runnerId?: string } | null): Promise<boolean> {
  if (!harness) return true;
  const of = { access: harnesses.access, ownerId: harnesses.ownerId };
  const items = [
    ...(await db.select(of).from(harnesses).where(eq(harnesses.id, harness.id))),
    ...(harness.runnerId ? await db.select({ access: runners.access, ownerId: runners.ownerId }).from(runners).where(eq(runners.id, harness.runnerId)) : []),
  ].filter((item) => item.access !== "workspace");
  if (!items.length) return true;
  const person = await servedFor(db, runId);
  return items.every((item) => serves(item, person));
}

/** `serves`, as a condition on a harness's row and its runner's (left joined, none for a model key), for a statement that lists them. */
export const servesRow = (person: string | null): SQL =>
  and(
    or(eq(harnesses.access, "workspace"), person === null ? undefined : eq(harnesses.ownerId, person)),
    or(isNull(runners.id), eq(runners.access, "workspace"), person === null ? undefined : eq(runners.ownerId, person)),
  )!;
