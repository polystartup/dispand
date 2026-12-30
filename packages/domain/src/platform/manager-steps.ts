import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { type Permission, proposals, questions, runs, setupSteps, type ManagerStep } from "../db/schema.ts";
import { recordInteraction } from "../engine/interactions.ts";
import { heldInHost } from "../engine/steering.ts";
import { lockRun, oweSetupWake } from "../engine/step-rows.ts";
import { runBound } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { errorKind, logError } from "../log.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { type Message, say } from "../messages/index.ts";
import { roleIn } from "../workspace/authorize.ts";
import { holdsAll } from "../workspace/permissions.ts";
import { itemsPermissions } from "../questions/receive.ts";
import { ALL_TOOLS, applyProposal, type JobIdentity, type PlatformApp, type ToolResult } from "./call.ts";
import { attachProposal, createProposal, managerNames } from "./proposals.ts";
import { addSetupCard, sentState } from "./readiness.ts";
import { allowed } from "./tools.ts";
import { rightsOf } from "./rights.ts";

// A manager's step (`platform/manager-items.ts`): what a member's setup left for a manager. Its person sends it to a
// manager they pick, from the card or by asking the conversation's agent (`setup_steps`), as an Approval of those items in
// that manager's Inbox, which no session waits on. Approved (through the one answer path, `questions/answer.ts`), Dispand
// makes the items itself, in the conversation's run, each through `callPlatformTool` as the manager approved it; the step is
// then done and the conversation woken, as a ticked step does.

const traces = tracer("platform");
const counts = meter("platform");

/** The conversation's Job, as its items are proposed and made: its run, its person, its agent. */
export async function jobOf(db: PlatformApp["db"], runId: string): Promise<JobIdentity | null> {
  const [run] = await db.select({ ownerId: runs.ownerId, workspaceId: runs.workspaceId, agentId: runs.agentId }).from(runs).where(eq(runs.id, runId));
  return run?.ownerId && run.agentId ? { runId, ownerId: run.ownerId, workspaceId: run.workspaceId, agentId: run.agentId } : null;
}

/** The permissions the step needs of whoever approves it: those of what remains to make, after an apply cut short, else of all its items. */
export async function stepPermissions(db: PlatformApp["db"] | Tx, held: ManagerStep): Promise<Permission[]> {
  return itemsPermissions((await resolved(db, held)) ?? held.items);
}

/** Whether `userId` may approve these items now: someone of the workspace, never one who only reads, who holds every permission they need. */
async function mayApprove(db: PlatformApp["db"] | Tx, workspaceId: string, userId: string, needs: readonly Permission[]): Promise<boolean> {
  return (await roleIn(db, workspaceId, userId)) !== null && holdsAll(db, workspaceId, userId, needs);
}

/** Where the step stands (`sentState`), its proposal read now, with its Approval. */
async function stateOf(db: PlatformApp["db"] | Tx, held: ManagerStep, workspaceId: string) {
  const [sent] = held.proposalId
    ? await db.select({ status: proposals.status, questionId: proposals.questionId }).from(proposals).where(eq(proposals.id, held.proposalId))
    : [];
  const state = sentState(held, sent?.status);
  // Waiting on someone no longer of the workspace, or who no longer holds what its items need, who can't approve it: it may go to another.
  const stranded = state === "waiting" && !(held.to && (await mayApprove(db, workspaceId, held.to, await stepPermissions(db, held))));
  return { state: stranded ? ("free" as const) : state, questionId: sent?.questionId ?? null, stranded };
}

/**
 * Sends the manager's step `stepId` of `runId` to `to`, who manages the workspace now: its items, references to the member's
 * proposal resolved to what that made, are proposed again as Dispand's, checked against the workspace now, and asked of
 * them. Why not, or null once sent. `by`: who sends it, the conversation's person (or its Job for them). A proposal
 * Dispand refuses (an item no longer fits the workspace) comes back as its words (`text`).
 */
export function sendManagerStep(
  app: PlatformApp,
  { runId, stepId, to, by }: { runId: string; stepId: string; to: string; by: string },
): Promise<Message | { text: string } | null> {
  return inSpan(traces, "platform.manager_step_send", { "dispand.job.id": runId }, errorKind, async (span) => {
    const job = await jobOf(app.db, runId);
    if (!job || job.ownerId !== by) return say("tools.managerStep.notFound");
    const [step] = await app.db
      .select({ manager: setupSteps.manager })
      .from(setupSteps)
      .where(and(eq(setupSteps.id, stepId), eq(setupSteps.runId, runId), ne(setupSteps.state, "done"), isNotNull(setupSteps.manager)));
    const held = step?.manager;
    if (!held) return say("tools.managerStep.notFound");
    const out = await stateOf(app.db, held, job.workspaceId);
    if (out.state === "waiting") return say("tools.managerStep.sent");
    // Before an approval already given is applied: a chat that completed would refuse its items, and use it up.
    const rights = await rightsOf(app.db, job);
    if (!rights) return say((await heldInHost(app.db, runId)) ? "tools.managerStep.overInHost" : "tools.managerStep.over");
    // Approved, its items unmade (an apply cut short, or one still going): made now, through the same path.
    if (out.state === "approved" && out.questionId) {
      await applyManagerStep(app, out.questionId);
      return null;
    }
    const items = await resolved(app.db, held);
    if (!items) return say("tools.managerStep.needsSetup");
    // What remains to make, after an apply cut short: those items' permissions, of someone of the workspace now.
    const needs = await itemsPermissions(items);
    if (!(await mayApprove(app.db, job.workspaceId, to, needs))) {
      return say("tools.managerStep.notManager", { managers: (await managerNames(app.db, runId, needs)).join(", ") });
    }
    const made = await createProposal(
      app,
      job,
      { tools: ALL_TOOLS.filter((t) => allowed(t, rights)), scope: rights.tables },
      { items, ...(held.plugin ? { plugin: held.plugin } : {}) },
      { to, over: items, notes: held.notes },
    );
    if ("error" in made) return { text: made.error };
    const proposalId = made.proposalId!;
    const sent = await app.db.transaction(async (tx) => {
      await lockRun(tx, runId);
      // Read again under the run's lock: of two sends at once, the second finds the first's.
      const [now] = await tx
        .select({ manager: setupSteps.manager })
        .from(setupSteps)
        .where(and(eq(setupSteps.id, stepId), ne(setupSteps.state, "done")));
      if (!now?.manager) return false;
      const was = await stateOf(tx, now.manager, job.workspaceId);
      if (was.state !== "free") return false;
      // The Approval its earlier manager can no longer answer goes: this one replaces it.
      if (was.stranded && was.questionId) {
        const [gone] = await tx
          .update(questions)
          .set({ status: "expired" })
          .where(and(eq(questions.id, was.questionId), eq(questions.status, "pending")))
          .returning();
        if (gone) await recordInteraction(tx, runBound(gone), "expired");
        await tx
          .update(proposals)
          .set({ status: "declined" })
          .where(and(eq(proposals.id, now.manager.proposalId!), eq(proposals.status, "asked")));
      }
      const questionId = newId("q");
      const [row] = await tx
        .insert(questions)
        .values({
          id: questionId,
          ownerId: to,
          addresseeId: to,
          runId,
          placement: "notifications",
          kind: "approval",
          payload: { kind: "permission", toolName: "request_approval", input: { proposal: proposalId }, canAlwaysAllow: false },
          status: "pending",
        })
        .returning();
      await attachProposal(tx, runId, questionId, { proposal: proposalId });
      await tx.update(questions).set({ proposalId }).where(eq(questions.id, questionId));
      await recordInteraction(tx, runBound(row!), "created");
      await tx
        .update(setupSteps)
        // The items as sent, in its proposal's order: what a later send reads against that proposal.
        .set({ manager: { ...now.manager, items, proposalId, to, stopped: undefined } })
        .where(eq(setupSteps.id, stepId));
      return true;
    });
    span.setAttribute("dispand.result", sent ? "sent" : "raced");
    if (!sent) return say("tools.managerStep.sent");
    counts.counter("dispand.setup.manager_steps").add(1, { "dispand.result": "sent" });
    app.engine.questionChanged(job.workspaceId);
    app.engine.attentionChanged(job.workspaceId, job.ownerId);
    return null;
  });
}

/**
 * The step's items to propose: each `{ "$kept": n }` as what item n of the member's proposal made (null when one wasn't
 * made). Sent again after an apply stopped, the items its last approval made are left out and a reference to one is what
 * it made, so the new Approval holds only what is left.
 */
async function resolved(db: PlatformApp["db"] | Tx, held: ManagerStep): Promise<ManagerStep["items"] | null> {
  const [from] = held.from ? await db.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, held.from)) : [];
  const [last] = held.stopped && held.proposalId ? await db.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, held.proposalId)) : [];
  const made = (i: number) => {
    const item = last?.items[i];
    return item?.usedAt && !item.pending && !item.failed ? item : null;
  };
  const left = held.items.flatMap((_, i) => (made(i) ? [] : [i]));
  let missing = false;
  const resolve = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(resolve);
    if (value === null || typeof value !== "object") return value;
    if (Object.hasOwn(value, "$kept")) {
      const id = from?.items[(value as { $kept: number }).$kept]?.createdId;
      if (!id) missing = true;
      return id ?? null;
    }
    if (Object.hasOwn(value, "$item")) {
      const { $item: n, ...rest } = value as { $item: number };
      const done = made(n);
      return done ? (done.createdId ?? null) : { ...rest, $item: left.indexOf(n) };
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v)]));
  };
  const items = left.map((i) => ({ ...held.items[i]!, input: resolve(held.items[i]!.input) }));
  return missing ? null : items;
}

/**
 * Once the Approval `questionId` was approved: if it is a manager's step's, Dispand makes its items in the conversation's
 * run, and with every one made, the step is done and the conversation woken. A stop leaves the step open, the conversation
 * woken to tell its person. Never throws: the answer stands whatever happens here.
 */
export async function applyManagerStep(app: PlatformApp, questionId: string): Promise<void> {
  // A process crash between the answer and the end of this leaves the items unmade: sending the step again makes them,
  // once the one cut short was closed (`MAKING_MS`): freed to be made again, or left for the agent to settle (`closeInterruptedItems`).
  await inSpan(traces, "platform.manager_step_apply", {}, errorKind, async (span) => {
    const [found] = await app.db
      .select({ stepId: setupSteps.id, runId: setupSteps.runId, proposalId: proposals.id, status: proposals.status })
      .from(proposals)
      .innerJoin(setupSteps, sql`${setupSteps.manager} ->> 'proposalId' = ${proposals.id}`)
      .where(eq(proposals.questionId, questionId));
    if (!found || found.status !== "approved") return;
    const job = await jobOf(app.db, found.runId);
    if (!job) return;
    span.setAttribute("dispand.job.id", job.runId);
    // A throw counts as a stop: the step may then be sent again.
    const applied = await applyProposal(app, job, found.proposalId).catch((): ToolResult => ({ ok: false, error: "not applied" }));
    const outcomes = applied.ok ? (applied.output as { items: { outcome: string }[] }).items : [];
    const done = applied.ok && outcomes.every((o) => o.outcome === "made" || o.outcome === "made before");
    // Another apply of the same step is making them: it settles the step.
    if (outcomes.some((o) => o.outcome === "being made")) {
      span.setAttribute("dispand.result", "busy");
      return;
    }
    // Settled once, under the run's lock: of two applies, the one that finds the step open with this proposal.
    const settled = await app.db.transaction(async (tx) => {
      await lockRun(tx, job.runId);
      const open = and(eq(setupSteps.id, found.stepId), ne(setupSteps.state, "done"), sql`${setupSteps.manager} ->> 'proposalId' = ${found.proposalId}`);
      const [changed] = done
        ? await tx.update(setupSteps).set({ state: "done", changedAt: new Date() }).where(open).returning({ id: setupSteps.id })
        : // Sent again once its person or their agent sorted out what stopped it.
          await tx
            .update(setupSteps)
            .set({ manager: sql`${setupSteps.manager} || '{"stopped": true}'::jsonb` })
            .where(and(open, sql`(${setupSteps.manager} ->> 'stopped') IS NULL`))
            .returning({ id: setupSteps.id });
      if (!changed) return false;
      if (done)
        await recordAudit(tx, {
          workspaceId: job.workspaceId,
          ownerId: job.ownerId,
          actor: { type: "job", runId: job.runId },
          jobId: job.runId,
          action: "conversation.stepTicked",
          resource: { type: "job", id: job.runId },
          details: { setupStepId: found.stepId, elementKind: "manager" },
        });
      await oweSetupWake(tx, job.runId, new Date());
      return true;
    });
    span.setAttribute("dispand.result", settled ? (done ? "made" : "stopped") : "settled");
    if (!settled) return;
    counts.counter("dispand.setup.manager_steps").add(1, { "dispand.result": done ? "made" : "stopped" });
    await addSetupCard(app, job).catch((e: unknown) => logError("setup card not added", e, { ref: job.runId }));
    app.engine.attentionChanged(job.workspaceId, job.ownerId);
    await app.engine
      .wakeChat(job.runId, { kind: "event", event: "steps-changed" }, job.ownerId)
      .catch((error: unknown) => logError("setup wake failed", error, { ref: job.runId }));
  }).catch((error: unknown) => logError("manager step not applied", error, { ref: questionId }));
}
