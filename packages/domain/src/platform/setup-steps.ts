import { and, count, eq, inArray, isNull, ne, notExists, notInArray, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { z } from "zod";
import { recordAudit, type calledBy } from "../audit/record.ts";
import { proposals, setupSteps } from "../db/schema.ts";
import { lockRun, oweSetupWake } from "../engine/step-rows.ts";
import { newId } from "../ids.ts";
import { errorKind, logError } from "../log.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "./call.ts";
import { addSetupCard, type AskedStep, holdsBack, type Readiness, setupReadiness } from "./readiness.ts";
import { setupAsksAgain } from "./setup-inbox.ts";
import { isConversation } from "./manager-items.ts";
import { managerNames, managersOf, settleInterrupted } from "./proposals.ts";
import { english } from "../messages/index.ts";
import { itemsPermissions } from "../questions/receive.ts";

// What a conversation's agent needs its person to do themselves, outside Dispand (turn a setting on in
// another service): the agent lists it (`setup_steps`), the setup card shows it, the person ticks it. It
// grants nothing, so it needs no proposal, and a tick is the person's word: nothing checks it.

const traces = tracer("platform");
const counts = meter("platform");

/** Steps one conversation may hold, done or not. */
export const MAX_STEPS = 20;

export const AskStepsInput = z.object({
  add: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(120).describe("What to do, as an action: Add sales@acme.com as a sender"),
        note: z.string().trim().min(1).max(200).optional().describe("One short line under the title: why it matters, or what happens without it"),
        instructions: z
          .array(z.string().trim().min(1).max(500))
          .max(10)
          .default([])
          .describe("How to do it, one action per entry, in order; Markdown links work. Shown numbered, so don't number them"),
        otherwise: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("What you do instead when the person can't do it, as a sentence they read: I'll reply from your own address instead. Only when that works"),
        required: z.boolean().default(true).describe("false when the setup works without it"),
      }),
    )
    .max(MAX_STEPS)
    .default([]),
  remove: z.array(z.string().min(1).max(100)).max(MAX_STEPS).default([]).describe("Ids of steps no longer needed; a done one stays"),
  send: z
    .object({
      stepId: z.string().min(1).max(100).describe("A manager's step's id, as your proposal's result or this tool's answer gives it"),
      to: z.string().trim().min(1).max(200).describe("The name of the person who manages the workspace your person picked"),
    })
    .optional()
    .describe("Sends a manager's step to a manager your person picked: it reaches their Inbox as an Approval of its items"),
  settle: z
    .object({
      proposalId: z.string().min(1).max(100).describe("The interrupted item's proposalId, as setup_readiness gives it"),
      item: z.number().int().min(0).describe("Its item, as setup_readiness gives it"),
      made: z.boolean().describe("Whether you found it made. false lets it be made again, so only once you looked and it isn't there"),
      id: z.string().min(1).max(100).optional().describe("The id of the agent, trigger, tool or page you found, when it was made and makes one"),
    })
    .optional()
    .describe("Says whether an item a restart of Dispand cut short (interrupted) was made, once you checked the workspace"),
});
type AskSteps = z.infer<typeof AskStepsInput>;

export const SETUP_STEPS_DESCRIPTION =
  "Lists on the chat's setup card what only the person can do, outside Dispand, before the setup works: each step with a title, a short line and instructions they can open. List them all in one call, once the proposal is approved and applied (with no proposal, at once): while one waits for approval the call is refused, as its person would see the list before the setup exists. Only what Dispand can't see: a tool's sign-in or settings, a model, a runner and a draft are on the card by themselves. Never ask for a key, a token or a password in a step, nor to send one in the chat. The person ticks each step: that is their word, you can't check it. A manager's step holds what your person's proposal left out because only a manager may approve it: they send it to a manager they pick, from the card, or you send it (send) once they named one; the manager's approval makes its items and wakes you. Once the last required step is done, you are woken to carry on; an optional one (required false) holds nothing back. They may say they can't do one (cant): with an otherwise, you go on that way, as if it were done; without one, you are woken to find another way, and the setup waits until you remove it. To change a step that isn't done, remove it and add it again in the same call. An item of a proposal that a restart of Dispand cut short (interrupted) may have been made: look for what it would have made, then settle it, as made (with its id) or as not made, before you propose it or send its step again; as not made, proposal_apply makes it under the same approval, and Dispand makes a manager's step's item itself. Answers the steps with their ids and what the setup still needs.";

/** Its Audit row's details: how many steps it added, never their words, or the item it settled. */
export const askStepsDetails = (input: unknown) => {
  const { add, settle } = input as AskSteps;
  return { items: add.length, ...(settle ? { proposalId: settle.proposalId, item: settle.item, outcome: settle.made ? "made" : "not-made" } : {}) };
};

/** The setup as its agent reads it: what was done until now is told, so no turn is owed for it any more. */
export function readSetup(app: PlatformApp, job: JobIdentity): Promise<Readiness> {
  return app.db.transaction(async (tx) => {
    // Before the read: a step done after it owes a turn again. A read that fails leaves the turn owed.
    await oweSetupWake(tx, job.runId, null);
    return setupReadiness({ ...app, db: tx }, job.workspaceId, job.runId);
  });
}

/** `setup_steps`: adds steps to the conversation's list, and takes back those not done. */
/** The proposals of the run's manager's steps sent: a manager decides them in their Inbox, and the conversation goes on. */
const sentToManagers = (tx: Tx | PlatformApp["db"], runId: string) =>
  tx
    .select({ id: sql<string>`${setupSteps.manager} ->> 'proposalId'` })
    .from(setupSteps)
    .where(and(eq(setupSteps.runId, runId), sql`${setupSteps.manager} ->> 'proposalId' IS NOT NULL`));

export function askSteps(app: PlatformApp, job: JobIdentity, input: AskSteps): Promise<ToolResult> {
  return inSpan(traces, "platform.setup_steps", { "dispand.job.id": job.runId }, errorKind, async (span): Promise<ToolResult> => {
    const remove = [...new Set(input.remove)];
    if (input.settle) {
      if (input.add.length || remove.length || input.send) return { ok: false, error: "Settle an item in a call of its own" };
      const refused = await settleInterrupted(app.db, job, input.settle);
      if (refused) return { ok: false, error: refused };
      span.setAttribute("dispand.result", input.settle.made ? "made" : "not-made");
      // A manager's step's: what its approval still leaves to make is made, and the step completed.
      const [held] = await app.db
        .select({ questionId: proposals.questionId })
        .from(proposals)
        .where(and(eq(proposals.id, input.settle.proposalId), inArray(proposals.id, sentToManagers(app.db, job.runId))));
      if (held?.questionId) await (await import("./manager-steps.ts")).applyManagerStep(app, held.questionId);
      await addSetupCard(app, job);
      app.engine.attentionChanged(job.workspaceId, job.ownerId);
      return { ok: true, output: await readSetup(app, job) };
    }
    if (!input.add.length && !remove.length && !input.send)
      return { ok: false, error: "Give steps to add, ids of open steps to remove, a step to send, or an item to settle" };
    if (input.send && (input.add.length || remove.length))
      return { ok: false, error: "Send a manager's step in a call of its own, without steps to add or remove" };
    if (input.send) {
      const send = input.send;
      // Offered to whoever holds every permission the step's items need; its send checks them again.
      const [step] = await app.db
        .select({ manager: setupSteps.manager })
        .from(setupSteps)
        .where(and(eq(setupSteps.id, send.stepId), eq(setupSteps.runId, job.runId)));
      // No such manager's step of this conversation: refused as its send would, naming nobody.
      if (!step?.manager) return { ok: false, error: english("tools.managerStep.notFound") };
      const needs = await itemsPermissions(step.manager.items);
      const to = (await managersOf(app.db, job.runId, needs)).filter((p) => p.name.toLowerCase() === send.to.toLowerCase());
      if (to.length !== 1)
        return {
          ok: false,
          error: `${to.length ? "Several people" : "Nobody"} who manage the workspace ${to.length ? "are" : "is"} called ${send.to}: ask your person which of ${(await managerNames(app.db, job.runId, needs)).join(", ")}`,
        };
      // Loaded here: the platform's tools read this module.
      const { sendManagerStep } = await import("./manager-steps.ts");
      const refused = await sendManagerStep(app, { runId: job.runId, stepId: send.stepId, to: to[0]!.userId, by: job.ownerId });
      if (refused) return { ok: false, error: "text" in refused ? refused.text : english(refused.key, refused.values) };
      return { ok: true, output: await readSetup(app, job) };
    }
    const refused = await app.db.transaction(async (tx) => {
      await lockRun(tx, job.runId);
      if (!(await isConversation(tx, job.runId))) return "Only a conversation lists steps for its person: this Job has no chat";
      const [waiting] = await tx
        .select({ id: proposals.id })
        .from(proposals)
        .where(and(eq(proposals.runId, job.runId), eq(proposals.status, "asked"), notInArray(proposals.id, sentToManagers(tx, job.runId))))
        .limit(1);
      if (waiting) return "A proposal of this conversation waits for approval: list the steps once it is approved and applied";
      // A manager's step whose Approval waits stays: its manager may still approve it.
      const waitingOn = tx
        .select({ id: proposals.id })
        .from(proposals)
        .where(and(sql`${proposals.id} = ${setupSteps.manager} ->> 'proposalId'`, eq(proposals.status, "asked")));
      const open = and(eq(setupSteps.runId, job.runId), ne(setupSteps.state, "done"), inArray(setupSteps.id, remove), notExists(waitingOn));
      const reworded = sql<number>`count(*) filter (where ${setupSteps.required} and ${setupSteps.state} = 'open')`.mapWith(Number);
      const [found] = remove.length ? await tx.select({ n: count(), reworded }).from(setupSteps).where(open) : [{ n: 0, reworded: 0 }];
      if (found!.n !== remove.length) return "Not found: remove names a step that is done or isn't one of this conversation's. Nothing was changed";
      const [held] = await tx.select({ n: count() }).from(setupSteps).where(eq(setupSteps.runId, job.runId));
      if (held!.n - remove.length + input.add.length > MAX_STEPS) return `A conversation holds at most ${MAX_STEPS} steps. Nothing was changed`;
      if (remove.length) await tx.delete(setupSteps).where(open);
      if (input.add.length)
        await tx
          .insert(setupSteps)
          .values(input.add.map((s) => ({ ...s, id: newId("sts"), runId: job.runId, note: s.note ?? null, otherwise: s.otherwise ?? null })));
      // A step is reworded by taking it back and adding it again, in one call: only what comes on top of those is new to its
      // person. One they said they can't do is replaced by another way, which is.
      if (input.add.filter((s) => s.required).length > found!.reworded) await setupAsksAgain(tx, job.runId);
      return null;
    });
    if (refused) return { ok: false, error: refused };
    span.setAttribute("dispand.setup.steps", input.add.length);
    counts.counter("dispand.setup.steps").add(input.add.length);
    await addSetupCard(app, job);
    app.engine.attentionChanged(job.workspaceId, job.ownerId);
    return { ok: true, output: await readSetup(app, job) };
  });
}

const ACTIONS = { done: "conversation.stepTicked", open: "conversation.stepUnticked", cant: "conversation.stepDeclined" } as const;

/**
 * Ticks (`done`) or unticks (`open`) a step of `runId` for its person, `caller`, or says they can't do it (`cant`). With no
 * required step left to them, or one they can't do and no other way known (`otherwise`), the agent is owed a turn in the same transaction (`oweSetupWake`), given now or once its chat can take it (`Engine.wakeOwed`): a tick made
 * while a turn runs isn't lost. Unticked before that turn, it is owed no more. False when the step isn't there.
 */
export async function tickStep(
  app: Pick<PlatformApp, "db" | "hub" | "engine" | "tools">,
  caller: ReturnType<typeof calledBy>,
  { runId, stepId, state }: { runId: string; stepId: string; state: AskedStep["state"] },
): Promise<boolean> {
  return inSpan(traces, "platform.setup_tick", { "dispand.job.id": runId }, errorKind, async () => {
    const ticked = await app.db.transaction(async (tx) => {
      // Two last steps ticked at once: the second sees the first done.
      await lockRun(tx, runId);
      // A manager's step is done once a manager's approval made its items (`platform/manager-steps.ts`), never by a tick.
      const mine = and(eq(setupSteps.id, stepId), eq(setupSteps.runId, runId), isNull(setupSteps.manager));
      const [changed] = await tx
        .update(setupSteps)
        .set({ state, changedAt: new Date() })
        .where(and(mine, ne(setupSteps.state, state)))
        .returning({ required: setupSteps.required, otherwise: setupSteps.otherwise });
      // Ticked already, from another window.
      if (!changed) return (await tx.select({ id: setupSteps.id }).from(setupSteps).where(mine)).length ? { changed: false, wakes: false } : null;
      await recordAudit(tx, {
        ...caller,
        jobId: runId,
        action: ACTIONS[state],
        resource: { type: "job", id: runId },
        details: { setupStepId: stepId, elementKind: changed.required ? "required" : "optional" },
      });
      if (!changed.required) return { changed: true, wakes: false };
      const setup = await setupReadiness({ ...app, db: tx }, caller.workspaceId, runId);
      const wakes = state !== "open" && ((state === "cant" && changed.otherwise === null) || !leftToPerson(setup));
      // To do again, so the agent has nothing to go on with, but for another step it must still find a way around.
      const stuck = setup.asked.some((s) => s.state === "cant" && holdsBack(s));
      if (wakes || (state === "open" && !stuck)) await oweSetupWake(tx, runId, wakes ? new Date() : null);
      return { changed: true, wakes };
    });
    if (!ticked) return false;
    if (ticked.changed) {
      counts.counter("dispand.setup.ticks").add(1, { "dispand.result": state });
      app.engine.attentionChanged(caller.workspaceId, caller.ownerId);
    }
    // A wake that fails never fails the tick: the turn stays owed.
    if (ticked.wakes)
      await app.engine
        .wakeChat(runId, { kind: "event", event: "steps-changed" }, caller.ownerId)
        .catch((error: unknown) => logError("setup wake failed", error, { ref: runId }));
    return true;
  });
}

/** Whether a required step is still the person's to do. An item of a proposal that wasn't made is the agent's to propose again. */
const leftToPerson = ({ steps, asked }: Readiness) => steps.some((s) => !("tool" in s)) || asked.some(holdsBack);
