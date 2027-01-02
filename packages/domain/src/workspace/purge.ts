import { and, eq, isNotNull, notExists, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import type { Engine } from "../engine/engine.ts";
import { organizationMembers, organizations, user } from "../db/schema.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { errorCode, errorKind, logError } from "../log.ts";
import { heldRefusal } from "./gate.ts";
import { shareHoldsOf } from "./hold.ts";
import { currentTraceId, inSpan, meter, tracer } from "../telemetry/index.ts";

const traces = tracer("people");

/** A person who belongs to no organization: only they are purged (an archive may race an acceptance elsewhere). */
const notInOrganization = notExists(sql`(select 1 from ${organizationMembers} where ${organizationMembers.userId} = ${user.id})`);
const counts = meter("people");

/** The retention of a person whose archiving organization is gone (as an organization's default). */
export const DEFAULT_PERSON_RETENTION_DAYS = 90;

/**
 * Permanently deletes the people archived longer than their archiving organization's retention
 * (`organizations.person_retention_days`, read now). Deleting a person deletes their identity,
 * memberships, push devices, pages and private conversations (`dispand_person_deleted()`), once their conversations
 * ended, and their open Approvals with them (`Engine.endPerson`), in the same transaction;
 * everything else they made stays with no author. Each deletion is recorded in the archiving
 * organization's workspaces. Runs once a night, for every organization, one the install refuses
 * (`Tenancy.refusal`) included: retention isn't work done for the organization.
 */
export async function purgeArchivedPeople(dbs: { db: Db; engine: Engine }, now: Date): Promise<{ purged: number }> {
  return inSpan(traces, "people.purge", {}, errorKind, async (span) => {
    const days = sql`coalesce(${organizations.personRetentionDays}, ${DEFAULT_PERSON_RETENTION_DAYS})`;
    const pastRetention = and(isNotNull(user.archivedAt), sql`${user.archivedAt} < ${now.toISOString()}::timestamptz - make_interval(days => ${days})`);
    const due = await inScope(SYSTEM, () =>
      dbs.db
        .select({ id: user.id, organizationId: user.archivedBy })
        .from(user)
        .leftJoin(organizations, eq(organizations.id, user.archivedBy))
        .where(and(notInOrganization, pastRetention)),
    );
    let purged = 0;
    for (const person of due) {
      try {
        // The definer function deletes and records, re-checking that the person may be purged (`dispand_purge_person`).
        const result = await inScope(SYSTEM, () =>
          dbs.db.transaction(async (tx) => {
            // The workspaces it records them in first, in the order every transaction takes several.
            if (person.organizationId) await shareHoldsOf(tx, person.organizationId);
            // Deleting a person ends their conversations, and their open Approvals with them: before anything is erased.
            const out = await dbs.engine.endPerson(tx, person.id);
            return { out, purged: await tx.execute(sql`select dispand_purge_person(${person.id}, ${currentTraceId() ?? null}) as purged`) };
          }),
        );
        dbs.engine.settled(result.out);
        if ((result.purged as { rows: { purged: boolean }[] }).rows[0]?.purged) purged++;
      } catch (err) {
        // Deleting the person rewrites the rows they own, after their own: a tick's claim holding some
        // of them while it writes rows they own deadlocks with it. Or some of them are a held workspace's.
        // Rolled back, they wait for the next night.
        if (errorCode(err) !== "40P01" && !heldRefusal(err)) throw err;
        logError("people.purge deferred", err);
      }
    }
    span.setAttribute("dispand.people.purged", purged);
    if (purged > 0) counts.counter("dispand.people.purged").add(purged);
    return { purged };
  });
}
