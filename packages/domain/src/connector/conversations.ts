import { and, desc, eq, exists, gt, isNull, lt, max, not, or, sql } from "drizzle-orm";
import { findAssistant } from "../agents/builtin.ts";
import type { Db } from "../db/client.ts";
import { inRunScope, inScope, SYSTEM } from "../db/scope.ts";
import { audit, connectorGrants, questions, runs } from "../db/schema.ts";
import { activeRun } from "../engine/discovery.ts";
import type { Engine } from "../engine/engine.ts";
import { steerByCommunity } from "../engine/tooling.ts";
import { errorKind, logError } from "../log.ts";
import { message } from "../messages/index.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { changeRefusal } from "../workspace/gate.ts";
import type { ConnectorGrant } from "./grants.ts";

// A connector conversation: one of the person's Stem conversations, held in an AI host. It is a Job of the workspace's
// Stem from its chat trigger, made without steps (`Engine.createJob`): the host's model thinks, so no session ever starts
// for it. Its handle is its run's id, checked against the grant and its person at every call, so another grant's handle
// is a missing one. It ends through `Engine.endConnectorConversation`, as a stop does, with what waits in it.

/** A call without a handle stays in the grant's latest conversation while it had a call this recently. */
export const JOIN_WITHIN_MS = 60 * 60_000;
/** A conversation with no call that long, and no Approval waiting in it, ends. */
export const IDLE_END_MS = 30 * 24 * 60 * 60_000;

/** What a conversation needs of the app: its database and the engine that makes and ends its Job. */
export type ConversationsApp = { db: Db; engine: Engine };

const traces = tracer("connector");
const opened = meter("connector").counter("dispand.connector.conversations", { description: "Connector conversations opened, joined and ended, by outcome" });

/** The connector conversations of one grant. */
const ofGrant = (grantId: string) => and(sql`${runs.trigger}->>'type' = 'connector'`, sql`${runs.trigger}->>'grantId' = ${grantId}`);

/** When the conversation last acted: its newest Audit row (a tool call, a proposal), or its start. */
const lastCallAt = sql<Date>`greatest(${runs.createdAt}, (select ${max(audit.at)} from ${audit} where ${audit.workspaceId} = ${runs.workspaceId} and ${audit.jobId} = ${runs.id}))`;

/** Thrown when the workspace has no Stem to hold the conversation: the host is told, as a tool error. */
export class NoStem extends Error {}

/**
 * The conversation a call of `grant` acts in. A handle naming an open conversation of this grant and person is that one.
 * Without one (or with another's): `start` (`stem_start`) opens a new one; any other call joins the grant's latest open one
 * if it is steered, whatever its age, or had a call within the hour, and opens a new one otherwise.
 */
export function conversationFor(app: ConversationsApp, grant: ConnectorGrant, handle: string | undefined, start: boolean): Promise<string> {
  return inSpan(traces, "connector.conversation", {}, errorKind, async (span) => {
    const mine = and(ofGrant(grant.grantId), eq(runs.ownerId, grant.userId), eq(runs.workspaceId, grant.workspaceId), activeRun);
    if (handle) {
      const [held] = await app.db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.id, handle), mine));
      if (held) return outcome(span, "held", held.id);
    }
    if (!start) {
      const [latest] = await app.db
        .select({ id: runs.id, steeredAt: runs.steeredAt, lastCallAt })
        .from(runs)
        .where(mine)
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(1);
      if (latest && (latest.steeredAt || new Date(latest.lastCallAt).getTime() > Date.now() - JOIN_WITHIN_MS)) return outcome(span, "joined", latest.id);
    }
    return outcome(span, "opened", await open(app, grant));
  });
}

function outcome(span: { setAttribute(key: string, value: string): void }, result: "held" | "joined" | "opened", id: string): string {
  span.setAttribute("dispand.result", result);
  opened.add(1, { "dispand.result": result });
  return id;
}

/** A new conversation: a Job of the workspace's Stem for the grant's person, steered at once when Stem carries community content. */
async function open(app: ConversationsApp, grant: ConnectorGrant): Promise<string> {
  // A tool that only reads answers in a held workspace, but starts no conversation there.
  const refused = await changeRefusal(app.db, grant, "request");
  if (refused) throw refused;
  const stem = await findAssistant(app.db, grant.workspaceId);
  if (!stem?.triggerId) throw new NoStem(message("connector.noStem").message);
  const runId = await app.db.transaction((tx) =>
    app.engine.createJob(tx, {
      ownerId: grant.userId,
      agentId: stem.agentId,
      triggerId: stem.triggerId!,
      cause: { kind: "user", depth: 0 },
      firing: { type: "connector", grantId: grant.grantId },
    }),
  );
  await steerByCommunity(app.db, runId);
  return runId;
}

/**
 * The hourly pass: ends every open connector conversation whose grant ended, or with no call for 30 days and no
 * Approval waiting in it. One whose person lost the workspace ends with the others they leave (`Engine.endLeft`).
 * Under SYSTEM it reads the grants' ids only: a run's trigger holds what started it, so each grant's conversations are
 * read in its person's scope.
 */
export async function sweepConversations(app: ConversationsApp, now: Date): Promise<void> {
  const since = new Date(now.getTime() - IDLE_END_MS);
  // An ended grant's conversations end at the next pass; one ended longer ago than that has none left.
  const grants = await inScope(SYSTEM, () =>
    app.db
      .select({
        id: connectorGrants.id,
        userId: connectorGrants.userId,
        organizationId: connectorGrants.organizationId,
        workspaceId: connectorGrants.workspaceId,
        endedAt: connectorGrants.endedAt,
      })
      .from(connectorGrants)
      .where(or(isNull(connectorGrants.endedAt), gt(connectorGrants.endedAt, since))),
  );
  for (const grant of grants) {
    const idle = and(
      lt(lastCallAt, since),
      not(
        exists(
          app.db
            .select({ id: questions.id })
            .from(questions)
            .where(and(eq(questions.runId, runs.id), eq(questions.status, "pending"))),
        ),
      ),
    );
    const due = await inScope({ userId: grant.userId, organizationId: grant.organizationId, workspaceId: grant.workspaceId }, () =>
      app.db
        .select({ id: runs.id })
        .from(runs)
        .where(and(ofGrant(grant.id), eq(runs.ownerId, grant.userId), activeRun, grant.endedAt ? undefined : idle)),
    ).catch((err: unknown) => {
      logError("connector.conversation sweep failed", err, { ref: grant.id });
      return [];
    });
    for (const { id } of due) {
      await inRunScope(app.db, id, () => app.engine.endConnectorConversation(id)).catch((err: unknown) =>
        logError("connector.conversation end failed", err, { ref: id }),
      );
      opened.add(1, { "dispand.result": "ended" });
    }
  }
}
