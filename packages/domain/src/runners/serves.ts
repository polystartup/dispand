import { and, eq, isNull, or, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { harnesses, runners } from "../db/schema.ts";
import { ownWork } from "./grants.ts";

// A Private runner or harness (a model key, or a CLI on a runner) serves only its owner's own work, private to them, as their
// private account on a tool does (`ownWork`), read when used; a Workspace one serves anyone's.

/** The one person whose Private runners and harnesses may serve the run `runId`: whose own work it is, read now; else null. */
export const servedFor = async (db: Db | Tx, runId: string | undefined): Promise<string | null> => (runId ? (await ownWork(db, runId)).person : null);

/** Whether `item` may serve the work of `person` (`servedFor`). */
export const serves = (item: { access: string; ownerId: string | null }, person: string | null): boolean =>
  item.access === "workspace" || (person !== null && item.ownerId === person);

/** `serves`, as a condition on a harness's row and its runner's (left joined, none for a model key), for a statement that lists them. */
export const servesRow = (person: string | null): SQL =>
  and(
    or(eq(harnesses.access, "workspace"), person === null ? undefined : eq(harnesses.ownerId, person)),
    or(isNull(runners.id), eq(runners.access, "workspace"), person === null ? undefined : eq(runners.ownerId, person)),
  )!;
