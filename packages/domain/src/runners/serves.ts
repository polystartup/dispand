import { and, eq, isNull, or, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, harnesses, runners, runs, triggers } from "../db/schema.ts";
import { ownWork, type RunFacts } from "./grants.ts";

// A Private runner or harness (a model key, or a CLI on a runner) serves only its owner's own work, private to them, as their
// private account on a tool does (`ownWork`), read when used; a Workspace one serves anyone's.

/**
 * The one person whose Private runners and harnesses may serve the run `runId`: whose own work it is, read now (`ownWork`);
 * else null. A Job of their private trigger is, whether or not they opened it for a private account on a tool; one of a
 * Workspace trigger is not, even opened so: that consent is for the tool alone. Stem's is nobody's: it works for everyone.
 */
export async function servedFor(db: Db | Tx, runId: string | undefined): Promise<string | null> {
  if (!runId) return null;
  const own = await ownWork(db, runId);
  if (own.trigger === "workspace") return null;
  const person = own.person ?? (own.trigger === "private" ? (own.unopened ?? null) : null);
  if (!person) return null;
  const [run] = await db.select({ agentId: runs.agentId }).from(runs).where(eq(runs.id, runId));
  return (await ofStem(db, run?.agentId ?? null)) ? null : person;
}

/**
 * `servedFor` of `run`, or of a Job not made yet (no `id`), such as a Take next list's next one: its trigger's owner's
 * when it is their private trigger, as `servedFor` will read the Job once made; else null.
 */
export async function servedForFacts(db: Db | Tx, run: RunFacts): Promise<string | null> {
  if (run.id) return servedFor(db, run.id);
  if (!run.triggerId || !run.ownerId) return null;
  const [t] = await db
    .select({ access: triggers.access, ownerId: triggers.ownerId, agentId: triggers.agentId })
    .from(triggers)
    .where(eq(triggers.id, run.triggerId));
  return t?.access === "private" && t.ownerId === run.ownerId && !(await ofStem(db, t.agentId)) ? run.ownerId : null;
}

/** Whether the agent `agentId` is Stem, which works for everyone: no Private runner or harness serves it. */
async function ofStem(db: Db | Tx, agentId: string | null): Promise<boolean> {
  if (!agentId) return false;
  const [agent] = await db.select({ builtIn: agents.builtIn }).from(agents).where(eq(agents.id, agentId));
  return agent?.builtIn === "assistant";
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
