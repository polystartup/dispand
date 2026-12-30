import { ownersAlone } from "../access/kinds.ts";
import { MAX_GRANT_TTL_MS, type Grant } from "@dispand/runner-protocol";
import { ORPCError } from "@orpc/server";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import type { Paused } from "../db/jsonb.ts";
import {
  type JobCause,
  personalGrants,
  runs,
  type RunTrigger,
  schedules,
  stepRuns,
  subscriptionEnrollments,
  type TriggerAccess,
  type TriggerKind,
  triggers,
  workspaces,
  type Placement,
} from "../db/schema.ts";
import { newId } from "../ids.ts";
import { emitLog, meter } from "../telemetry/index.ts";
import { message } from "../messages/index.ts";
import { authorize } from "../workspace/authorize.ts";
import { liveEnrollments } from "./enrollments.ts";

// Personal placement: which credential a step's session runs on, and the grants that let a runner
// spend its subscriber's own subscription for one action. We decided the enrolled subscriber's own
// work on that runner uses their subscription (`ownActor`), and everything else the workspace's
// credential, chosen once when the action is authorized, never switched. The action keeps its actor
// and enrollment; every use (dispatch, a resume, a message, an answer, each relayed request) checks
// both again, read live. A check that fails pauses the action; nothing falls back to another credential.

/**
 * Personal execution's server switch. Off: no step is placed personally, no grant is issued and
 * every check is denied. On: for the CLIs in `OPEN` only; the runner runs a grant only under gVisor.
 */
export const personalSwitch = { on: true };

/** The CLIs a subscription may serve. */
const OPEN: ReadonlySet<string> = new Set(["codex", "claude-code"]);

/** A grant's life between checks: well under the protocol's ceiling, so a revocation the runner missed holds at most this long. */
export const GRANT_TTL_MS = Math.min(5 * 60_000, MAX_GRANT_TTL_MS);

const WORKSPACE: Placement = { kind: "workspace" };
/** The provider whose workspace model key (`clis.modelKeys`) serves each CLI. */
export const PROVIDER = { "claude-code": "anthropic", codex: "openai" } as const;
type Kind = keyof typeof PROVIDER;
const ACTIVE = ["running", "waiting"] as const;

/** Why an action can't spend its subscription now (its values: `db/jsonb.ts`). */
export type { Paused };
export type GrantEnd = "superseded" | "paused" | "ended" | "turn-end" | "revoked" | "expired" | "denied";

const counts = meter("runners");

/** Whether a conversation is a chat (an AI host's, which has no definition, included), not a private trigger's Job. */
export const isChatRun = (run: { def: AnyPgColumn }) =>
  sql<boolean>`${run.def} -> 'trigger' -> 'field' ->> 'type' is not distinct from 'chat' or ${run.def} is null`;

/** What says whose own work a run's action is (`ownActor`). */
export type RunFacts = {
  id?: string;
  source: string;
  cause: JobCause | null;
  trigger: RunTrigger;
  ownerId: string | null;
  workspaceId: string;
  triggerId: string | null;
  workflowId: string | null;
  conversationId?: string | null;
};

const RUN_FACTS = {
  id: runs.id,
  source: runs.source,
  cause: runs.cause,
  trigger: runs.trigger,
  ownerId: runs.ownerId,
  workspaceId: runs.workspaceId,
  triggerId: runs.triggerId,
  workflowId: runs.workflowId,
  conversationId: runs.conversationId,
};

/** A failed Job someone other than its person ran again: never their own work, nor any consult it asks. */
const byOther = (run: Pick<RunFacts, "trigger">) => "byOther" in run.trigger && run.trigger.byOther === true;
/** A Job its person started by hand (a chat's included): never a schedule, a trigger, an event, a poll, a consult or a page's code. */
export const byHand = (run: Pick<RunFacts, "source" | "cause" | "trigger">) =>
  run.source === "agent" && run.cause?.kind === "user" && run.trigger.type === "manual" && !byOther(run);
/** What its person started by hand (`byHand`), or in a connected AI app: its Stem conversation. */
const started = (run: RunFacts) => byHand(run) || (run.source === "agent" && run.cause?.kind === "user" && run.trigger.type === "connector");

/** The Job this run is, or was consulted from by Jobs that are all its person's, up to the first; null when one is another's. */
async function firstOf(db: Db | Tx, run: RunFacts): Promise<RunFacts | null> {
  let at = run;
  // Each consult's asker was made before it: the walk ends.
  while (at.cause?.kind === "consult") {
    const [asker] = await db.select(RUN_FACTS).from(runs).where(eq(runs.id, at.cause.jobId));
    if (asker?.ownerId !== run.ownerId) return null;
    at = asker;
  }
  return at;
}

/**
 * The trigger while its private use holds, read now: its owner (`person`), who opened that use themselves (`triggers/private-use.ts`)
 * and is its owner still, and the tools and sign-ins they opened it for (`covers`), with those of
 * these tools its agent has no more (`lost`), read in one statement. Null for any other: its Jobs and its polls use no private account.
 */
export async function ownTrigger(db: Db | Tx, triggerId: string): Promise<OwnedTrigger | null> {
  const trigger = await ownedTrigger(db, triggerId);
  return trigger?.opened ? trigger : null;
}
type OwnedTrigger = { person: string; opened: boolean; openedFor: string[]; lost: string[]; agentId: string; access: TriggerAccess };

/** As `ownTrigger`, that use not `opened` included: only to say why no private account serves (`signInFor`). Null for one with no owner. */
export async function ownedTrigger(db: Db | Tx, triggerId: string): Promise<OwnedTrigger | null> {
  const [t] = await db
    .select({
      person: triggers.ownerId,
      openedBy: triggers.privateOpenedBy,
      openedFor: triggers.privateOpenedFor,
      // As `skillsAndTools` reads what an agent has.
      lost: sql<string[]>`(
        select coalesce(jsonb_agg(o."id"), '[]'::jsonb) from "tools" o
        where "triggers"."private_opened_for" @> to_jsonb(o."id")
        and not exists (select 1 from "agent_tools" x where x."agent_id" = "triggers"."agent_id" and x."tool_id" = o."id")
        and not exists (
          select 1 from "agent_skills" s
          inner join "skill_packages" p on p."id" = s."package_id" and p."workspace_id" = o."workspace_id"
          inner join "skill_package_tools" r on r."package_id" = p."id"
          where s."agent_id" = "triggers"."agent_id" and r."tool_id" = o."id"
        )
      )`,
      agentId: triggers.agentId,
      access: triggers.access,
    })
    .from(triggers)
    .where(eq(triggers.id, triggerId));
  if (!t?.person) return null;
  const { person, openedBy, ...of } = t;
  return { person, opened: person === openedBy, ...of };
}

/**
 * Whether a trigger opened for `openedFor` (`triggers.privateOpenedFor`) uses its owner's sign-in on this tool: only one it names, with
 * its tool. On a tool its agent was given later, or made since, the first there included, it is used only once they open the trigger again.
 */
export const covers = (openedFor: string[], toolId: string, signIn: { id: string } | null | undefined): boolean =>
  !!signIn && openedFor.includes(toolId) && openedFor.includes(signIn.id);

/** What fires a trigger: itself, or its person by hand, never a page's code. */
const FIRED: ReadonlySet<string | undefined> = new Set(["schedule", "poll", "webhook", "event", "user"]);

/** Whether a Job came from a trigger that is there still: a chat's too. */
const ofTrigger = (run: RunFacts) => run.source === "agent" && !!run.triggerId && FIRED.has(run.cause?.kind);

/**
 * What the trigger of the Job `first` was opened for, while its private use holds (`ownTrigger`), empty while it doesn't (`opened`), when it was started by itself or
 * by hand by its owner; else null. One everyone here reads, made before its trigger was private, is not: only a trigger its owner opened to the workspace has such
 * Jobs. It is for the tools its agent still has alone, the Jobs it consults with their own agent's included.
 */
async function ofOwnTrigger(db: Db | Tx, first: RunFacts): Promise<Pick<OwnedTrigger, "person" | "opened" | "openedFor" | "access"> | null> {
  if (!ofTrigger(first) || byOther(first)) return null;
  const trigger = await ownedTrigger(db, first.triggerId!);
  if (trigger?.person !== first.ownerId || (ownersAlone(trigger) && first.conversationId !== first.id)) return null;
  return {
    person: trigger.person,
    access: trigger.access,
    opened: trigger.opened,
    openedFor: trigger.opened ? trigger.openedFor.filter((id) => !trigger.lost.includes(id)) : [],
  };
}

/**
 * Whose own work the run is, private to them, read now: that of a conversation of theirs they haven't shared, held in Dispand or
 * in a connected AI app, or of a Job of their trigger whose private use holds (`ofOwnTrigger`), or of a consult whose every Job up
 * its chain is theirs, from one of these. Else null, with `shared` when only the sharing made it so. It alone may use their private account on a tool (`tools/sign-in-for.ts`).
 * `openedFor`: it is by their trigger (of access `trigger`, given with `unopened` too), which uses only the tools and sign-ins it was opened for (`covers`). `fired`: it comes from a trigger's Job, a button's that they pressed included, which waits for nobody to allow that account, whether that use holds or not.
 * `unopened`: whose trigger it is by, while they haven't opened that use: nobody's own work, but they may be told that they have no account.
 */
export async function ownWork(
  db: Db | Tx,
  runId: string,
): Promise<{ person: string | null; shared: boolean; openedFor?: string[]; trigger?: TriggerAccess; fired?: true; unopened?: string }> {
  const conversation = alias(runs, "conversation");
  const [found] = await db
    .select({ run: RUN_FACTS, sharedAt: conversation.sharedAt, chat: isChatRun(conversation) })
    .from(runs)
    .leftJoin(conversation, eq(conversation.id, runs.conversationId))
    .where(eq(runs.id, runId));
  const first = found && (await firstOf(db, found.run));
  // A Job in no conversation is the workspace's to read, whoever started it: its person's own only by their trigger.
  // One pressed on their private trigger is no chat: theirs as a trigger's.
  const own = !!first && found.chat && started(first) && first.id === found.run.conversationId;
  const fired = !!first && !own && ofTrigger(first) ? { fired: true as const } : {};
  const by = first && !own ? await ofOwnTrigger(db, first) : null;
  if (!first || !(own || by?.opened))
    return { person: null, shared: false, ...fired, ...(by && !found?.sharedAt ? { unopened: by.person, trigger: by.access } : {}) };
  if (found.sharedAt) return { person: null, shared: true };
  return { person: found.run.ownerId, shared: false, ...(by ? { openedFor: by.openedFor, trigger: by.access } : {}), ...fired };
}

/**
 * The trigger kinds whose Jobs, and the consults and runs they start, run on their owner's subscription whoever or
 * whatever sets them off: a colleague's table change, another Job's write, a webhook, a poll item, the clock. We decided
 * this (2026-12-27); a trigger kept on the workspace's model key (`workspaceKey`) never does.
 */
const FOLLOW_OWNER: Readonly<Record<string, TriggerKind>> = { schedule: "schedule", event: "primitive", poll: "poll", webhook: "webhook" };

/** How far a run started by a Job is followed back to the Job that started it. */
const MAX_FOLLOW = 8;

/** The person whose own work this run's action on CLI `kind` (one of `OPEN`) is, read now (`ownSpendOf`); none while personal execution is off. */
export async function ownActor(db: Db | Tx, run: RunFacts, kind: string): Promise<string | null> {
  return personalSwitch.on && OPEN.has(kind) ? ownSpendOf(db, run) : null;
}

/**
 * The person whose own work this run is, for their own money (their subscription, `ownActor`, or their Private model key,
 * `runners/serves.ts`), read now; null for anyone else's and for no one's. `run`: a run made, by its id, or its facts. Their own: a Job they started by hand or from a page they had open, a workflow run they started
 * themselves or from a page, the Jobs and runs of a trigger or schedule they own (`FOLLOW_OWNER`) while it isn't kept on
 * the workspace's model key, a trial they started (`jobs.try`: steered from its start, so every change waits for them),
 * a workflow run one of these Jobs started, and a consult whose every Job up its chain is theirs, from one of these.
 * Never a saved case's run (only a model's API runs one, `cases.runner`: a rule never picks a runner for it), a Job
 * someone else ran again, Stem's own work, nor a connected AI app's conversation or what it consults.
 */
export async function ownSpendOf(db: Db | Tx, facts: string | RunFacts, depth = 0): Promise<string | null> {
  const [run] = typeof facts === "string" ? await db.select(RUN_FACTS).from(runs).where(eq(runs.id, facts)) : [facts];
  const person = run?.ownerId;
  if (!run || !person || depth > MAX_FOLLOW) return null;
  const first = await firstOf(db, run);
  if (!first || [run, first].some(byOther) || "case" in first.trigger) return null;
  if (first.source === "workflow") {
    if (first.trigger.type === "schedule") return (await onSubscription(db, first, "schedule")) ? person : null;
    if (first.trigger.type !== "manual") return null;
    if (first.trigger.own) return person;
    // A run a Job started follows that Job: its person's own work only when that Job is theirs and their own work.
    const [job] = first.trigger.job ? await db.select(RUN_FACTS).from(runs).where(eq(runs.id, first.trigger.job)) : [];
    return job?.ownerId === person && (await ownSpendOf(db, job, depth + 1)) === person ? person : null;
  }
  if (first.source !== "agent") return null;
  // A trial is its presser's start (its cause is its trigger's): only ever started by hand, never by its trigger.
  if (byHand(first) || (first.cause?.kind === "page" && first.trigger.type === "manual") || ("trial" in first.trigger && first.trigger.trial)) return person;
  const of = FOLLOW_OWNER[first.trigger.type];
  return of && (await onSubscription(db, first, of)) ? person : null;
}

/** Whether the trigger (of kind `kind`) or schedule that made this run, read now, is still there, still its person's and not kept on the workspace's model key. */
async function onSubscription(db: Db | Tx, run: RunFacts, kind: TriggerKind): Promise<boolean> {
  const [s] =
    run.source === "workflow"
      ? await db
          .select({ workspaceKey: schedules.workspaceKey, ownerId: schedules.ownerId })
          .from(schedules)
          .where(eq(schedules.workflowId, run.workflowId ?? ""))
      : await db
          .select({ workspaceKey: triggers.workspaceKey, ownerId: triggers.ownerId })
          .from(triggers)
          .where(and(eq(triggers.id, run.triggerId ?? ""), eq(triggers.kind, kind)));
  // Its owner still: once someone takes it over, even its Jobs already made stop spending the former owner's subscription.
  return !!s && !s.workspaceKey && s.ownerId === run.ownerId;
}

/** What a save changed of its owner and key, for its Audit row: kinds only. */
export const ownershipChanges = (before: Ownership, after: Ownership) => ({
  ...(before.ownerId === after.ownerId ? {} : { owner: "changed" as const }),
  ...(before.workspaceKey === after.workspaceKey ? {} : { workspaceKey: after.workspaceKey ? ("on" as const) : ("off" as const) }),
});

/** The person a call acts as for the explicit acts below: their own call's, or a Job's approved item's approver; a Job's own call, nobody. */
export const personOfCall = (context: { job?: unknown; approvedBy?: string; actorId: string }): string | null =>
  context.job ? (context.approvedBy ?? null) : context.actorId;

/** A trigger's or a workflow schedule's owner, whose Jobs they are and whose subscription they use, unless kept on the workspace's model key. */
export type Ownership = { ownerId: string | null; workspaceKey: boolean };
/** What a save asks of it: `takeOver` makes it the caller's; `workspaceKey` keeps it on the workspace's key, or takes it off. */
export type OwnershipAsk = { takeOver?: boolean; workspaceKey?: boolean };

/** Whether only a schedule's `owner` (null once they left) may approve this: taking it off the workspace's key, onto their own subscription. */
export const ownerAlone = (ask: OwnershipAsk, owner: string | null): boolean => ask.workspaceKey === false && !ask.takeOver && !!owner;

/**
 * Its owner and key after a save, in the save's transaction (`now`: as stored, null for a new one). We decided whoever
 * edits it leaves both alone: only these explicit acts change them, each refused here, from every door, when its person
 * isn't the caller themselves (a Job's: the person who approved its item, read in this transaction; a Job's own call has
 * none). Taking over makes it the caller's. Anyone who may edit it may keep it on the key; only its owner (after a take
 * over: the caller) takes it off. A new one is its maker's, on the key when no person approved it; an owner gone, or no
 * longer in the workspace, is replaced by whoever saves it, as their Jobs' questions fall back (`addresseeOf`).
 */
export async function ownershipAfter(
  tx: Tx,
  context: {
    job?: { runId: string; ownerId: string; workspaceId: string; agentId: string };
    approvedBy?: string;
    actorId: string;
    access: { organizationId: string; workspaceId: string };
  },
  now: Ownership | null,
  ask: OwnershipAsk,
): Promise<Ownership> {
  const { organizationId, workspaceId } = context.access;
  let person = personOfCall(context);
  // A Job's item's approver, read in the write's transaction: one who left approves nothing more.
  if (context.job && person && !(await authorize(tx, person, organizationId, workspaceId))) person = null;
  const refuse = () => {
    throw new ORPCError("FORBIDDEN", message("triggers.ownOnly"));
  };
  if ((ask.takeOver || ask.workspaceKey !== undefined) && !person) refuse();
  let ownerId = now?.ownerId ?? null;
  if (!now || ask.takeOver) ownerId = person ?? context.actorId;
  else if (!ownerId || !(await authorize(tx, ownerId, organizationId, workspaceId))) ownerId = person ?? ownerId;
  const workspaceKey = ask.workspaceKey ?? now?.workspaceKey ?? !person;
  if (!workspaceKey && (now ? now.workspaceKey : ask.workspaceKey === false) && ownerId !== person) refuse();
  return { ownerId, workspaceKey };
}

async function placeOf(db: Db | Tx, workspaceId: string) {
  const [w] = await db.select({ organizationId: workspaces.organizationId }).from(workspaces).where(eq(workspaces.id, workspaceId));
  return w ? { organizationId: w.organizationId, workspaceId } : null;
}

/** The credential a run's action on this CLI harness gets when it is authorized (decision above). */
export async function placementFor(db: Db | Tx, run: RunFacts, harness: { kind: string; runnerId: string }): Promise<Placement> {
  const actorId = await ownActor(db, run, harness.kind);
  const place = actorId ? await placeOf(db, run.workspaceId) : null;
  if (!place || !actorId) return WORKSPACE;
  const [held] = await liveEnrollments(
    db,
    place,
    and(
      eq(subscriptionEnrollments.runnerId, harness.runnerId),
      eq(subscriptionEnrollments.harness, harness.kind as Kind),
      eq(subscriptionEnrollments.userId, actorId),
    ),
  );
  return held ? { kind: "personal", enrollmentId: held.id, actorId } : WORKSPACE;
}

/**
 * Whether this runner's CLI may serve only its subscriber's own actions: personal execution is on,
 * the CLI's login there is someone's enrolled subscription, and the runner has no workspace model
 * key for that CLI. A workspace-credential action then has nothing to run on.
 */
export async function personalOnly(db: Db | Tx, runner: { id: string; clis: { modelKeys?: string[] } }, kind: string): Promise<boolean> {
  if (!personalSwitch.on || !OPEN.has(kind) || !(kind in PROVIDER) || runner.clis.modelKeys?.includes(PROVIDER[kind as Kind])) return false;
  const [enrolled] = await db
    .select({ id: subscriptionEnrollments.id })
    .from(subscriptionEnrollments)
    .where(and(eq(subscriptionEnrollments.runnerId, runner.id), eq(subscriptionEnrollments.harness, kind as Kind)))
    .limit(1);
  return enrolled !== undefined;
}

type Checked =
  | { kind: "workspace" }
  /** `enrolledAs`: the id its runner keeps the sign-in by, its enrollment's own unless an import brought it here. */
  | { kind: "personal"; enrollmentId: string; enrolledAs: string; actorId: string; runnerId: string; workspaceId: string }
  | { kind: "paused"; reason: Paused };

/**
 * A step's placement as it may be used now: the workspace's, or its personal one with the same
 * actor and enrollment still holding (the run's person, the enrollment on the step's runner and
 * harness, the person's workspace access, all read now). Anything else pauses it.
 */
export async function checkPlacement(db: Db | Tx, stepRunId: string): Promise<Checked> {
  const [row] = await db
    .select({
      placement: stepRuns.placement,
      status: stepRuns.status,
      runnerId: stepRuns.runnerId,
      harness: stepRuns.harness,
      run: RUN_FACTS,
    })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(eq(stepRuns.id, stepRunId));
  if (row?.placement?.kind !== "personal") return { kind: "workspace" };
  const { enrollmentId, actorId } = row.placement;
  if (!personalSwitch.on || !OPEN.has(row.harness?.kind ?? "")) return { kind: "paused", reason: "off" };
  if (!(ACTIVE as readonly string[]).includes(row.status)) return { kind: "paused", reason: "ended" };
  if ((await ownActor(db, row.run, row.harness!.kind)) !== actorId) return { kind: "paused", reason: "actor" };
  const [enrollment] = await db
    .select({
      runnerId: subscriptionEnrollments.runnerId,
      harness: subscriptionEnrollments.harness,
      userId: subscriptionEnrollments.userId,
      signInNeeded: subscriptionEnrollments.signInNeeded,
      enrolledAs: subscriptionEnrollments.enrolledAs,
    })
    .from(subscriptionEnrollments)
    .where(eq(subscriptionEnrollments.id, enrollmentId));
  if (!enrollment || enrollment.userId !== actorId || enrollment.runnerId !== row.runnerId || enrollment.harness !== row.harness?.kind)
    return { kind: "paused", reason: "enrollment" };
  // Its runner said the login must be signed in again: nothing would serve it, so nothing is granted until it serves again.
  if (enrollment.signInNeeded) return { kind: "paused", reason: "signin" };
  const place = await placeOf(db, row.run.workspaceId);
  const live = place ? await liveEnrollments(db, place, eq(subscriptionEnrollments.id, enrollmentId)) : [];
  if (!live.length) return { kind: "paused", reason: "access" };
  const { runnerId, enrolledAs } = enrollment;
  return { kind: "personal", enrollmentId, enrolledAs: enrolledAs ?? enrollmentId, actorId, runnerId, workspaceId: row.run.workspaceId };
}

const ends = new Set<(runnerId: string, grantId: string) => void>();

/** Called with each grant that ends, to tell its runner (`grant.end`); returns the unsubscribe. */
export function onGrantEnd(listener: (runnerId: string, grantId: string) => void): () => void {
  ends.add(listener);
  return () => ends.delete(listener);
}

/**
 * Ends the grants `where` matches: deleted, so no check renews them, and their runners told. Told
 * from inside the caller's transaction: a rollback leaves a grant its runner already dropped, which
 * only stops its action (fail closed).
 */
export async function endGrants(db: Db | Tx, where: SQL | undefined, reason: GrantEnd) {
  const ended = await db.delete(personalGrants).where(where).returning({ id: personalGrants.id, runnerId: personalGrants.runnerId });
  for (const g of ended) for (const tell of ends) tell(g.runnerId, g.id);
  if (ended.length) {
    counts.counter("dispand.personal.grants_ended").add(ended.length, { "dispand.grant.end": reason });
    emitLog("runners", "info", "personal grants ended", { "dispand.grant.end": reason, "dispand.count": ended.length });
  }
  return ended;
}

/** Ends the grants of these enrollments (the enrollments ended). */
export const endEnrollmentGrants = (tx: Tx, enrollmentIds: string[]) =>
  enrollmentIds.length ? endGrants(tx, inArray(personalGrants.enrollmentId, enrollmentIds), "revoked") : Promise.resolve([]);

/** The step's grant now, if any: each new one ends the earlier, so there is at most one. */
export async function stepGrant(db: Db | Tx, stepRunId: string): Promise<string | null> {
  const [grant] = await db.select({ id: personalGrants.id }).from(personalGrants).where(eq(personalGrants.stepRunId, stepRunId));
  return grant?.id ?? null;
}

/** Ends a step's grants: its action paused, ended, or its turn did. */
export const endStepGrants = (db: Db | Tx, stepRunId: string, reason: GrantEnd) => endGrants(db, eq(personalGrants.stepRunId, stepRunId), reason);

/**
 * A grant for the step's next start (a first start, a resume), after the checks of `checkPlacement`:
 * a new one each time, ending the step's earlier ones. Null for a workspace-credential step; the
 * reason when it pauses instead. `audit` writes its Audit row in the same transaction.
 */
export async function issueGrant(
  db: Db,
  stepRunId: string,
  audit: (tx: Tx, grant: Grant) => Promise<void>,
): Promise<{ grant: Grant } | { paused: Paused } | null> {
  const result = await db.transaction(async (tx) => {
    // The step's row first: concurrent starts of one step issue one after the other.
    await tx.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.id, stepRunId)).for("update");
    const checked = await checkPlacement(tx, stepRunId);
    if (checked.kind === "workspace") return null;
    await endStepGrants(tx, stepRunId, checked.kind === "paused" ? "paused" : "superseded");
    if (checked.kind === "paused") return { paused: checked.reason };
    const id = newId("grant");
    await tx.insert(personalGrants).values({
      id,
      workspaceId: checked.workspaceId,
      stepRunId,
      runnerId: checked.runnerId,
      enrollmentId: checked.enrollmentId,
      actorId: checked.actorId,
      expiresAt: new Date(Date.now() + GRANT_TTL_MS),
    });
    const grant = { id, enrollmentId: checked.enrollmentId, ttlMs: GRANT_TTL_MS };
    await audit(tx, grant);
    // Its runner refuses a grant of any id but the one it enrolled under.
    return { grant: { ...grant, enrollmentId: checked.enrolledAs } };
  });
  if (result) counts.counter("dispand.personal.grants").add(1, { "dispand.result": "grant" in result ? "issued" : "paused" });
  return result;
}

/**
 * The relay's check of a grant from runner `runnerId`, before a model request or to extend a stream:
 * the same checks as at issue, then a fresh ttl. A grant of another runner, unknown, ended or expired
 * is denied, and an expired or failing one ends: it can't be renewed or reopened.
 */
export async function checkGrant(db: Db, runnerId: string, grantId: string): Promise<number | null> {
  const ttl = await db.transaction(async (tx) => {
    const [grant] = await tx
      .select()
      .from(personalGrants)
      .where(and(eq(personalGrants.id, grantId), eq(personalGrants.runnerId, runnerId)))
      .for("update");
    if (!grant) return null;
    if (grant.expiresAt.getTime() <= Date.now()) {
      await endGrants(tx, eq(personalGrants.id, grant.id), "expired");
      return null;
    }
    const checked = await checkPlacement(tx, grant.stepRunId);
    if (checked.kind !== "personal" || checked.enrollmentId !== grant.enrollmentId || checked.actorId !== grant.actorId || checked.runnerId !== runnerId) {
      await endGrants(tx, eq(personalGrants.id, grant.id), "denied");
      return null;
    }
    await tx
      .update(personalGrants)
      .set({ expiresAt: new Date(Date.now() + GRANT_TTL_MS) })
      .where(eq(personalGrants.id, grant.id));
    return GRANT_TTL_MS;
  });
  counts.counter("dispand.personal.grant_checks").add(1, { "dispand.result": ttl ? "ok" : "denied" });
  return ttl;
}
