import { and, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import { agents, type AnsweredBy, type JobCause, organizationMembers, type Route, runs, workflows, workspaces } from "../db/schema.ts";
import { escalationRights } from "../agents/escalations.ts";
import { mayReceive, type Received } from "../questions/receive.ts";
import { mayOpenLimits } from "../access/limits.ts";
import { authorize, manages } from "../workspace/authorize.ts";
import { movedBy } from "./views.ts";

// Routing: a question a run asks a person outside a chat goes to one person, hop by hop. A run a
// person started asks them first (0), whatever its agent's "May escalate" says: asking the starter
// isn't escalation, as in a chat. A run in a conversation asks its person only: no hop follows.
// Past them, or for a run no person started, it is an escalation:
// the member the agent picked (1), else the agent's creator (2), else the organization's owner
// (3), and only while escalation is on. A workflow run has no agent: its creator, then the owner.
// Each hop's rule is read live, here only: when the question is recorded, and at each later use
// (check at use). An item a person moved (passed on, or taken over by a manager) has a rule of its own
// instead, whatever the agent's mode: whom it went to, while they may receive it (`mayReceive`).

/** What an unattended question gets at once when its agent may not ask a person. */
export const REFUSED_TEXT = "Your agent may not ask a person: decide, or end with what you have";

/** Where a run is, and who its hops may reach, read live. */
type Place = {
  runId: string;
  workspaceId: string;
  organizationId: string;
  /** The asking agent; null for a workflow run. */
  agentId: string | null;
  /** The agent's live escalation mode (a workflow run has none). */
  mode: string | null;
  /** The agent's creator, or the workflow's. */
  creator: string | null;
  /** The people the Job could ask at its start (its snapshot). */
  snapshot: string[];
  /** The person the run is for (`starterOf`); null for an unattended one. */
  starter: string | null;
  /** In a conversation, its person is the only hop. */
  inConversation: boolean;
  /** Whether it used a table only managers open: then a hop reaches who manages the workspace alone. */
  managersOnly: boolean;
};

async function placeOf(tx: Tx, runId: string): Promise<Place> {
  const conversation = alias(runs, "conversation");
  const [run] = await tx
    .select({
      workspaceId: runs.workspaceId,
      organizationId: workspaces.organizationId,
      agentId: runs.agentId,
      mode: agents.escalateMode,
      agentCreator: agents.ownerId,
      workflowCreator: workflows.ownerId,
      snapshot: runs.snapshot,
      person: runs.ownerId,
      cause: runs.cause,
      trigger: runs.trigger,
      conversationId: runs.conversationId,
      conversationPerson: conversation.ownerId,
      managersOnly: runs.managersOnly,
    })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(workflows, eq(workflows.id, runs.workflowId))
    .leftJoin(conversation, eq(conversation.id, runs.conversationId))
    .where(eq(runs.id, runId));
  if (!run) throw new Error("no such run");
  return {
    runId,
    workspaceId: run.workspaceId,
    organizationId: run.organizationId,
    agentId: run.agentId,
    mode: run.agentId ? (run.mode ?? "disabled") : null,
    creator: run.agentId ? run.agentCreator : run.workflowCreator,
    snapshot: (run.snapshot?.escalations ?? []).map((e) => e.userId),
    starter: starterOf(run),
    inConversation: run.conversationId !== null,
    managersOnly: run.managersOnly,
  };
}

/**
 * Whether a person started this Job themselves: by hand, from a chat, or by handing a plugin
 * update's conflicts to Stem. Only then does it act for them. A Job records a person in other cases
 * too (its schedule's or its poll's creator, a consult's, who had the page open that started it): it has none of their rights.
 */
export const startedByHand = (cause: JobCause | null): boolean => cause?.kind === "user" || cause?.kind === "stem";

/**
 * Who a run is for, asked first outside a chat: a run in a conversation (a chat, what it consulted) is its
 * conversation's person's; any other, the person who started it themselves or had open the page that did, if one did.
 */
function starterOf(run: {
  conversationId: string | null;
  conversationPerson: string | null;
  agentId: string | null;
  person: string | null;
  cause: JobCause | null;
  trigger: { type: string; trial?: unknown };
}): string | null {
  if (run.conversationId) return run.conversationPerson;
  // A trial is the start of whoever pressed Try: their question goes to them, as its Approvals do.
  if (run.trigger.trial) return run.person;
  return (run.agentId ? startedByHand(run.cause) || run.cause?.kind === "page" : run.trigger.type === "manual") ? run.person : null;
}

/** The organization's owner: whom an item goes to when nobody nearer may answer it. */
export async function orgOwner(tx: Db | Tx, organizationId: string): Promise<string | null> {
  const [owner] = await tx
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.organizationId, organizationId), eq(organizationMembers.role, "owner")));
  return owner?.userId ?? null;
}

/** Whether escalation is on for the run: always for a workflow run, which has no agent to set it. */
const enabled = (place: Place) => place.agentId === null || place.mode !== "disabled";

/**
 * Whether `userId` may be asked what the run asks a person, whatever put them there: in its workspace, managing it for a managers'
 * record, and, outside a conversation (private by its own rules), opening every restricted item the run used (`run_limits`).
 */
const admitted = async (tx: Tx, place: Place, userId: string): Promise<boolean> =>
  (place.managersOnly ? await manages(tx, place.workspaceId, userId) : (await authorize(tx, userId, place.organizationId, place.workspaceId)) !== null) &&
  (place.inConversation || (await mayOpenLimits(tx, userId, place.runId)));

/** Whether `userId` may be asked on `hop` now: the same rule that put them there, read live. */
async function allowed(tx: Tx, place: Place, hop: Route["hop"], userId: string): Promise<boolean> {
  if (!(await admitted(tx, place, userId))) return false;
  // The starter is asked whatever the mode: they started the run.
  if (hop === 0) return userId === place.starter;
  if (!enabled(place)) return false;
  if (hop === 1) return place.agentId !== null && (await escalationRights(tx, place.agentId, userId)).length > 0;
  return userId === (hop === 2 ? place.creator : await orgOwner(tx, place.organizationId));
}

/** The first hop from `from` on whose person may be asked and wasn't yet, or null when none is left. */
async function hopFrom(tx: Tx, place: Place, from: 2 | 3, reason: Route["reason"], tried: string[]): Promise<{ addresseeId: string; route: Route } | null> {
  for (const hop of from === 2 ? ([2, 3] as const) : ([3] as const)) {
    const userId = hop === 2 ? place.creator : await orgOwner(tx, place.organizationId);
    if (!userId || tried.includes(userId) || !(await allowed(tx, place, hop, userId))) continue;
    const why: Route["reason"] = hop === 3 ? "orgOwner" : place.agentId === null ? "workflow" : reason;
    return { addresseeId: userId, route: { hop, reason: why, tried: [...tried, userId] } };
  }
  return null;
}

/**
 * Where a question of `runId` outside a chat goes first: the person who started the run while they
 * are a member (hop 0), whatever the mode and whatever `to` names. In a conversation, nobody else:
 * null when its person may no longer be asked. Else, as an escalation: the
 * person `to` names when the Job could ask them at its start and may still now (hop 1), else the
 * creator (hop 2, `noFit` with no `to`, `creator` for a refused one, which is never stored), else
 * the organization's owner (hop 3). Null when it would escalate and the run's agent may not ask a
 * person (escalation disabled, read live), whichever tool asked.
 */
export async function firstHop(tx: Tx, runId: string, to: string | undefined): Promise<{ addresseeId: string; route: Route } | null> {
  const place = await placeOf(tx, runId);
  if (place.starter && (await allowed(tx, place, 0, place.starter)))
    return { addresseeId: place.starter, route: { hop: 0, reason: "starter", tried: [place.starter] } };
  if (place.inConversation || !enabled(place)) return null;
  if (to !== undefined && place.snapshot.includes(to) && (await allowed(tx, place, 1, to))) {
    return { addresseeId: to, route: { hop: 1, reason: "picked", tried: [to] } };
  }
  return hopFrom(tx, place, 2, to === undefined ? "noFit" : "creator", []);
}

/** How long each hop has to answer before the sweep moves the question on. */
export const HOP_MS = 72 * 60 * 60 * 1000;
/**
 * How long the person who started the run (hop 0) has: `HOP_MS`, unless a development app shortened
 * it for its end-to-end tests (`DISPAND_STARTER_HOP_MS`), so a question reaches its next hop at once.
 */
export const starterHop = { ms: HOP_MS };
/** The deadline of hop `hop` starting now. */
export const answerBy = (hop: Route["hop"], now = new Date()) => new Date(now.getTime() + (hop === 0 ? starterHop.ms : HOP_MS));

/** What a question that no hop can take any more is answered, in each of its questions' slot. */
export const NOBODY_TEXT = "Nobody answered this question: decide, or end with what you have";

type Escalation = { runId: string; addresseeId: string | null; route: Route | null };
/** What `qualifies` reads of an item: whether it is a checkpoint's (`rootId`) or asked apart too. */
type Asked = Escalation & Received & { rootId: string | null; apart: boolean };

/** `allowed`, for the item's addressee as its route put them there: on its hop, or by a person's move. */
const holds = async (tx: Tx, q: Escalation & Received & { route: Route }, userId: string): Promise<boolean> =>
  movedBy(q.route) ? mayReceive(tx, userId, q) : allowed(tx, await placeOf(tx, q.runId), q.route.hop, userId);

/**
 * Whether a routed question's addressee may still be asked, read live: the rule that put them on
 * their hop (for an escalation, with escalation still enabled). Any other question (no route) is its addressee's, but outside a
 * conversation (but for a checkpoint's Approval) only while they may open every restricted item its run used, and a managers' record's
 * while they manage the workspace.
 */
export async function qualifies(tx: Tx, q: Asked): Promise<boolean> {
  if (!q.addresseeId) return true;
  if (!q.route) {
    const place = await placeOf(tx, q.runId);
    if (place.managersOnly && !place.inConversation && !(await admitted(tx, place, q.addresseeId))) return false;
    // A conversation's own questions are its person's by its own rules, but a checkpoint's Approval; one asked apart about a person's
    // own account stays theirs (it is never shown to them while they may not open the limits, `isFor`).
    return (place.inConversation && !q.rootId) || q.apart || mayOpenLimits(tx, q.addresseeId, place.runId);
  }
  return holds(tx, { ...q, route: q.route }, q.addresseeId);
}

/**
 * Whether the person who answered `q` may still answer it, read live (a personal action uses another
 * person's answer only then): still its addressee, still in its workspace, and, for an escalation,
 * still allowed at its hop.
 */
export async function answererHolds(tx: Tx, q: Asked & { answeredBy: AnsweredBy | null }): Promise<boolean> {
  const by = q.answeredBy;
  if (by?.type !== "user" || by.userId !== q.addresseeId) return false;
  if (q.route) return holds(tx, { ...q, route: q.route }, by.userId);
  const place = await placeOf(tx, q.runId);
  return (await authorize(tx, by.userId, place.organizationId, place.workspaceId)) !== null && qualifies(tx, q);
}

/**
 * Where a routed question that failed its check goes: the next hop whose person may be asked and
 * wasn't (`route.tried` skipped, so no one is asked twice), or a text to settle it with when
 * escalation is now disabled or no hop is left. Past the starter (hop 0), it escalates as a
 * question with nobody named would: the creator, then the organization's owner, only while
 * escalation is on, else the agent gets the refusal. In a conversation, no hop follows its person.
 */
export async function nextMove(tx: Tx, q: Escalation & { route: Route }): Promise<{ addresseeId: string; route: Route } | { settle: string }> {
  const place = await placeOf(tx, q.runId);
  if (place.inConversation) return { settle: NOBODY_TEXT };
  if (!enabled(place)) return { settle: REFUSED_TEXT };
  const next = q.route.hop === 3 ? null : await hopFrom(tx, place, q.route.hop === 2 ? 3 : 2, q.route.hop === 0 ? "noFit" : "creator", q.route.tried);
  return next ?? { settle: NOBODY_TEXT };
}
