import { and, eq, isNull, max, or, type SQL } from "drizzle-orm";
import { TURN_LIMIT } from "../cloud/builtins.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, audit, type Permission, PERMISSIONS, proposals, runs, stepRuns, triggers, user, workspaces } from "../db/schema.ts";
import type { QuestionRow, StoredQuestion } from "../engine/views.ts";
import { type Message, say } from "../messages/index.ts";
import { PLUGIN_UPDATE } from "../plugins/conflicts.ts";
import { type OwnershipAsk, ownerAlone } from "../runners/grants.ts";
import { openAgent, openTrigger } from "../triggers/access.ts";
import { readableRun } from "../workspace/access.ts";
import { authorize, hasRole } from "../workspace/authorize.ts";
import { holdsAll } from "../workspace/permissions.ts";
import { pagePermissions, type Powers } from "../pages/powers.ts";

// An item passed to a colleague, or taken over by a manager (`QuestionFlow.reassign`): which ones may move, and who may
// have one. `mayReceive` is the one check on the receiver: when the item moves, and at each later use of it
// (`engine/routing.ts`: listing, answering, pushing).

/** How long an item waits for the same person before a manager may take it over: a day, unless a development app shortened it for its end-to-end tests (`DISPAND_TAKE_OVER_MS`). */
export const takeOverAfter = { ms: 24 * 60 * 60 * 1000 };

/** What `mayReceive` reads of an item. */
export type Received = Pick<QuestionRow, "runId" | "proposalId"> & Pick<StoredQuestion, "payload">;

/**
 * The permissions only whoever holds them all may approve it with: a page's its powers use (`pagePermissions`), and every
 * permission for an item only a manager may make (`PlatformTool.manager`) or a plugin update (`plugins.resolveConflict`). None: anyone it may go to.
 */
export async function approvalPermissions(tx: Db | Tx, q: Pick<Received, "proposalId" | "payload">): Promise<Permission[]> {
  if (q.payload.kind === "permission" && q.payload.toolName === PLUGIN_UPDATE) return [...PERMISSIONS];
  if (!q.proposalId) return [];
  const [asked] = await tx.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, q.proposalId));
  return itemsPermissions(asked?.items ?? []);
}

/** The permissions these proposal items need of their approver, each once. */
export async function itemsPermissions(items: readonly { tool: string; input?: unknown }[]): Promise<Permission[]> {
  // Loaded here, not imported: they import the router's procedures, which import the questions'.
  const { ALL_TOOLS } = await import("../platform/call.ts");
  const needs = items.flatMap((item) => {
    if (item.tool === "pages_build") return pagePermissions(((item.input ?? {}) as { powers?: Powers }).powers ?? {});
    const tool = ALL_TOOLS.find((t) => t.name === item.tool);
    return tool?.manager ? PERMISSIONS : [];
  });
  return [...new Set(needs)];
}

/**
 * Whether `userId` may have the item passed to them, or keep it, read live: a member of its run's workspace (never one who
 * only reads), who may read that run and open its agent and its trigger as they are now, someone's private one being theirs
 * alone, and who holds every permission it needs of its approver (`approvalPermissions`).
 */
export async function mayReceive(tx: Db | Tx, userId: string, q: Received): Promise<boolean> {
  const reader = { db: tx, ownerId: userId };
  const [run] = await tx
    .select({ workspaceId: runs.workspaceId, organizationId: workspaces.organizationId })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(triggers, eq(triggers.id, runs.triggerId))
    .where(and(eq(runs.id, q.runId), readableRun(reader), or(isNull(agents.id), openAgent(reader)), or(isNull(triggers.id), openTrigger(reader))));
  if (!run || !(await authorize(tx, userId, run.organizationId, run.workspaceId))) return false;
  return holdsAll(tx, run.workspaceId, userId, await approvalPermissions(tx, q));
}

/** Whether only the person asked may approve it: a proposal putting their schedule on their own subscription (`ownerAlone`), as `runsOnShown` read it for the card. */
async function ownersOnly(tx: Tx, proposalId: string | null): Promise<boolean> {
  if (!proposalId) return false;
  const [asked] = await tx.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, proposalId));
  return !!asked?.items.some(({ input, shown }) =>
    ownerAlone(input as OwnershipAsk, (shown as { runsOn?: { owner: string | null } } | undefined)?.runsOn?.owner ?? null),
  );
}

/**
 * Why the item stays with whom it waits on, or null when it may move: a routed Question, or an Approval, of a run that is no
 * conversation, but a checkpoint's, and one a personal subscription's step asked, whose answer waits for its subscriber anyway,
 * one only its addressee may approve (`ownersOnly`), one about a person's own account on a tool, which they alone let an agent use, and
 * one at the bound of model calls, whose Stop stops the run: its person's alone.
 */
export async function staysPut(
  tx: Tx,
  q: Pick<QuestionRow, "kind" | "rootId" | "runId" | "stepRunId" | "grantId" | "route" | "proposalId" | "payload" | "remember">,
): Promise<Message | null> {
  if (q.rootId) return say("questions.move.checkpoint");
  // What a page asked stays with the people its version names (`pages/requests.ts`).
  if (!q.runId) return say("questions.move.kind");
  if (q.kind !== "approval" && (q.kind !== "question" || !q.route)) return say("questions.move.kind");
  if (q.payload.kind === "permission" && q.payload.toolName === TURN_LIMIT) return say("questions.move.kind");
  const [run] = await tx.select({ conversationId: runs.conversationId }).from(runs).where(eq(runs.id, q.runId));
  if (run?.conversationId) return say("questions.move.conversation");
  if (q.remember?.subject.kind === "tool" && q.remember.subject.signIn) return say("questions.move.account");
  const [step] = q.stepRunId ? await tx.select({ placement: stepRuns.placement }).from(stepRuns).where(eq(stepRuns.id, q.stepRunId)) : [];
  return q.grantId || step?.placement?.kind === "personal" || (await ownersOnly(tx, q.proposalId)) ? say("questions.move.personal") : null;
}

/** When the item reached the person it waits on now: its last move, as its Audit row dates it, else when it was asked. */
export async function reachedAt(tx: Tx, workspaceId: string, q: Pick<QuestionRow, "id" | "runId" | "createdAt">): Promise<Date> {
  const [last] = await tx
    .select({ at: max(audit.at) })
    .from(audit)
    .where(and(eq(audit.workspaceId, workspaceId), eq(audit.jobId, q.runId), eq(audit.action, "question.rerouted"), eq(audit.resourceId, q.id)));
  return last?.at ?? q.createdAt;
}

/** A person's name, or null once they may no longer open the workspace. */
export async function memberName(db: Db | Tx, userId: string, workspaceId: string | SQL): Promise<string | null> {
  const [person] = await db
    .select({ name: user.name })
    .from(user)
    .where(and(eq(user.id, userId), hasRole(db, userId, workspaceId)));
  return person?.name ?? null;
}
