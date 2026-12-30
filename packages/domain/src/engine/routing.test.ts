import { call } from "@orpc/server";
import type { QuestionPayload } from "@dispand/runner-protocol";
import { and, eq } from "drizzle-orm";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { agentEscalations, agents, audit, organizationMembers, questions, runLimits, runs, stepRuns, user, workflows, workspaceMembers } from "../db/schema.ts";
import { inScope } from "../db/scope.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";
import { JOB_STEP } from "./job-def.ts";
import { firstHop, HOP_MS, nextMove, NOBODY_TEXT, REFUSED_TEXT } from "./routing.ts";
import { escalationScopes } from "./discovery.ts";
import { NOT_LISTED } from "./consults.ts";
import { ensureAssistant } from "../agents/builtin.ts";
import { consultRights } from "../agents/consults.ts";
import { escalationRights } from "../agents/escalations.ts";

const choice = (to?: string): QuestionPayload => ({
  kind: "choice",
  questions: [{ question: "Which region?", header: "Region", options: [{ label: "EU" }], multiSelect: false }],
  ...(to ? { to } : {}),
});

/** An agent made by Bob (a member), which may ask Ann (a member with a profile); Out is in the organization, not the workspace. */
async function setup() {
  const context = await ownerContext();
  const person = async (id: string, name: string, member = true) => {
    await context.db.insert(user).values({ id, name, email: `${id}@example.com`, description: `${name} knows things.` });
    await context.db.insert(organizationMembers).values({ organizationId: context.organizationId, userId: id, role: "member" });
    if (member) await context.db.insert(workspaceMembers).values({ workspaceId: context.workspaceId, userId: id, role: "member" });
  };
  await person("user_ann", "Ann");
  await person("user_bob", "Bob");
  await person("user_out", "Out", false);
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(
    router.agents.create,
    { name: "Clerk", harnessId: harness.id, systemPrompt: "", escalateMode: "whitelist", escalations: [{ userId: "user_ann" }] },
    { context },
  );
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Find out.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  // Bob made it: the triggers' procedure still finds agents by their creator, so it is handed over after.
  await context.db.update(agents).set({ ownerId: "user_bob" }).where(eq(agents.id, agent.id));
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter);
  onTestFinished(() => engine.stop());
  let seq = 0;
  let asked = 0;
  /**
   * A Job and its session. Unattended unless `by` names who started it: started by hand here, then
   * left with no person, as a trigger's or a schedule's Job is. `by` puts that person on it.
   */
  const start = async (by: string | null = null) => {
    const runId = await engine.startJob(trigger.id, context.ownerId);
    const step = await vi.waitFor(async () => {
      const [s] = await context.db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)));
      if (!s?.sessionId) throw new Error("not started");
      return s;
    });
    await context.db.update(runs).set({ ownerId: by }).where(eq(runs.id, runId));
    return { runId, sessionId: step.sessionId!, start: adapter.starts.find((x) => x.start.sessionId === step.sessionId)!.start };
  };
  /** The session asks `payload`; returns its row. */
  const ask = async (sessionId: string, payload: QuestionPayload) => {
    const questionId = `rq${++asked}`;
    const [step] = await context.db.select({ runnerId: stepRuns.runnerId }).from(stepRuns).where(eq(stepRuns.sessionId, sessionId));
    await engine.onHarnessEvent(sessionId, { type: "question", questionId, payload }, { runnerId: step!.runnerId!, seq: ++seq });
    const [row] = await context.db.select().from(questions).where(eq(questions.runnerQuestionId, questionId));
    return row!;
  };
  const set = (values: Partial<typeof agents.$inferInsert>) => context.db.update(agents).set(values).where(eq(agents.id, agent.id));
  const row = async (id: string) => (await context.db.select().from(questions).where(eq(questions.id, id)))[0]!;
  return { context, agent, adapter, engine, start, ask, set, row };
}

describe("routing", () => {
  test("hop 1: the person the Job could ask and may still ask is asked, and to is not stored", async () => {
    const s = await setup();
    const { sessionId, start } = await s.start();
    expect(start.askTargets).toEqual([{ kind: "person", id: "user_ann", name: "Ann", description: "Ann knows things." }]);
    expect(start.escalate).toBe(true);
    const q = await s.ask(sessionId, choice("user_ann"));
    expect(q).toMatchObject({ status: "pending", addresseeId: "user_ann", ownerId: "user_ann", route: { hop: 1, reason: "picked", tried: ["user_ann"] } });
    expect(q.payload).not.toHaveProperty("to");
    const [row] = await s.context.db
      .select()
      .from(audit)
      .where(and(eq(audit.resourceId, q.id), eq(audit.action, "question.asked")));
    expect(row!.details).toMatchObject({ to: "user_ann", hop: 1, reason: "picked" });
  });

  test("whom the Job may ask opens every restricted item it used: a pick who may not goes to the creator, and one asked moves on", async () => {
    const s = await setup();
    const { runId, sessionId } = await s.start();
    const asked = await s.ask(sessionId, choice("user_ann"));
    expect(asked.addresseeId).toBe("user_ann");
    // The Job used Clerk, now Bob's private agent: Ann may not open it.
    await s.set({ access: "private" });
    await s.context.db.insert(runLimits).values({ runId, itemType: "agent", itemId: s.agent.id });
    expect(await s.ask(sessionId, choice("user_ann"))).toMatchObject({ addresseeId: "user_bob", route: { hop: 2, reason: "creator" } });
    expect(await s.engine.checkEscalation(asked.id, { type: "scheduler" })).toBe("user_bob");
  });

  test("hop 2: a to the Job may not ask goes to the creator as a refused pick; no to goes to them as nobody fitting", async () => {
    const s = await setup();
    const { sessionId } = await s.start();
    expect(await s.ask(sessionId, choice("user_out"))).toMatchObject({ addresseeId: "user_bob", route: { hop: 2, reason: "creator", tried: ["user_bob"] } });
    expect(await s.ask(sessionId, choice())).toMatchObject({ addresseeId: "user_bob", route: { hop: 2, reason: "noFit", tried: ["user_bob"] } });
    // A pick taken off the whitelist since the Job started is no longer allowed now.
    await s.context.db.delete(agentEscalations).where(eq(agentEscalations.userId, "user_ann"));
    expect(await s.ask(sessionId, choice("user_ann"))).toMatchObject({ addresseeId: "user_bob", route: { reason: "creator" } });
  });

  test("hop 3: a creator who left the workspace falls through to the organization owner", async () => {
    const s = await setup();
    await s.context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "user_bob"));
    const { sessionId } = await s.start();
    expect(await s.ask(sessionId, choice())).toMatchObject({
      addresseeId: s.context.ownerId,
      route: { hop: 3, reason: "orgOwner", tried: [s.context.ownerId] },
    });
  });

  test("a reader is asked at no hop: neither the pick the Job was given, nor the agent's creator", async () => {
    const s = await setup();
    const { sessionId } = await s.start();
    await s.context.db.update(workspaceMembers).set({ role: "reader" });
    for (const payload of [choice("user_ann"), choice()])
      expect(await s.ask(sessionId, payload)).toMatchObject({ addresseeId: s.context.ownerId, route: { hop: 3, tried: [s.context.ownerId] } });
    expect((await s.start()).start.askTargets ?? []).toEqual([]);
  });

  test("a deleted creator falls through to the organization owner", async () => {
    const s = await setup();
    // Deleting Bob leaves his agent with no creator (`agents.owner_id` set null).
    await s.context.db.delete(user).where(eq(user.id, "user_bob"));
    expect((await s.context.db.select({ ownerId: agents.ownerId }).from(agents).where(eq(agents.id, s.agent.id)))[0]).toEqual({ ownerId: null });
    const { sessionId } = await s.start();
    for (const payload of [choice(), choice("user_out")])
      expect(await s.ask(sessionId, payload)).toMatchObject({
        status: "pending",
        addresseeId: s.context.ownerId,
        route: { hop: 3, reason: "orgOwner", tried: [s.context.ownerId] },
      });
  });

  test("a creator who is the organization owner is asked once", async () => {
    const s = await setup();
    await s.set({ ownerId: s.context.ownerId });
    const { sessionId } = await s.start();
    expect(await s.ask(sessionId, choice())).toMatchObject({ addresseeId: s.context.ownerId, route: { hop: 2, reason: "noFit", tried: [s.context.ownerId] } });
  });

  test("disabled refuses an unattended ask_user and an ask to a person from a Job started before the switch", async () => {
    const s = await setup();
    const { sessionId } = await s.start();
    await s.set({ escalateMode: "disabled" });
    for (const payload of [choice("user_ann"), choice()]) {
      const q = await s.ask(sessionId, payload);
      const [now] = await s.context.db.select().from(questions).where(eq(questions.id, q.id));
      expect(now).toMatchObject({ status: "answered", route: null, answer: { kind: "choice", answers: { "Which region?": REFUSED_TEXT } } });
      const rows = await s.context.db.select().from(audit).where(eq(audit.resourceId, q.id));
      expect(rows.map((r) => [r.action, r.result, r.details])).toEqual([["question.refused", "refused", { reason: "escalation_disabled" }]]);
      await vi.waitFor(() => expect(s.adapter.answers.some(([, id]) => id === q.runnerQuestionId)).toBe(true));
    }
    // A new Job of a disabled agent is offered no person and no escalation.
    const next = await s.start();
    expect(next.start.askTargets).toBeUndefined();
    expect(next.start.escalate).toBeUndefined();
  });

  test("in a chat the person talking is asked whatever the mode and to", async () => {
    const s = await setup();
    await s.set({ escalateMode: "disabled" });
    const { sessionId } = await s.start(s.context.ownerId);
    // The session is a chat: its person is asked.
    const [step] = await s.context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId));
    await s.context.db
      .update(stepRuns)
      .set({ start: { ...step!.start!, interactive: true } })
      .where(eq(stepRuns.id, step!.id));
    expect(await s.ask(sessionId, choice("user_ann"))).toMatchObject({ status: "pending", addresseeId: s.context.ownerId, route: null });
  });

  test("the start says to prefer agents only when the agent prefers them and may ask both", async () => {
    const s = await setup();
    await s.set({ preferAgents: true });
    expect((await s.start()).start.preferAgents).toBeUndefined();
    await s.set({ consultMode: "auto" });
    expect((await s.start()).start.preferAgents).toBe(true);
    // With escalation on and nobody listed, ask is still offered: a question with nobody named reaches a person.
    await s.context.db.delete(agentEscalations);
    const { start } = await s.start();
    expect(start.askTargets ?? []).toEqual([]);
    expect(start.escalate).toBe(true);
  });

  test("a workflow run's unattended question goes to the workflow's creator, then the organization owner", async () => {
    const s = await setup();
    await s.context.db.insert(workflows).values({ id: "wf_1", workspaceId: s.context.workspaceId, ownerId: "user_bob", name: "Ship", currentVersion: 1 });
    // Started by its schedule: no person started it.
    await s.context.db.insert(runs).values({
      id: "run_wf",
      workspaceId: s.context.workspaceId,
      ownerId: "user_bob",
      workflowId: "wf_1",
      version: 1,
      status: "running",
      trigger: { type: "schedule", scheduledFor: new Date(0).toISOString() } as never,
    });
    const hop = () =>
      inScope({ organizationId: s.context.organizationId, workspaceId: s.context.workspaceId }, () =>
        s.context.db.transaction((tx) => firstHop(tx, "run_wf", "user_ann")),
      );
    expect(await hop()).toEqual({ addresseeId: "user_bob", route: { hop: 2, reason: "workflow", tried: ["user_bob"] } });
    await s.context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "user_bob"));
    expect(await hop()).toEqual({ addresseeId: s.context.ownerId, route: { hop: 3, reason: "orgOwner", tried: [s.context.ownerId] } });
  });

  describe("a Job a person started", () => {
    test("asks the person who started it first, whatever May escalate says and whatever to names", async () => {
      const s = await setup();
      await s.set({ escalateMode: "disabled" });
      const { sessionId } = await s.start("user_ann");
      expect(await s.ask(sessionId, choice("user_bob"))).toMatchObject({
        status: "pending",
        addresseeId: "user_ann",
        ownerId: "user_ann",
        route: { hop: 0, reason: "starter", tried: ["user_ann"] },
      });
      // A schedule's trial is the start of whoever pressed Try: they are asked, not the agent's creator.
      const trial = await s.start("user_ann");
      const scheduledFor = new Date(0).toISOString();
      await s.context.db
        .update(runs)
        .set({ cause: { kind: "schedule", scheduledFor, depth: 0 }, trigger: { type: "schedule", scheduledFor, trial: true } as never })
        .where(eq(runs.id, trial.runId));
      expect(await s.ask(trial.sessionId, choice("user_bob"))).toMatchObject({ status: "pending", addresseeId: "user_ann", route: { reason: "starter" } });
      // A workflow run started by hand asks its starter too; one its schedule started asks its creator.
      await s.context.db.insert(workflows).values({ id: "wf_1", workspaceId: s.context.workspaceId, ownerId: "user_bob", name: "Ship", currentVersion: 1 });
      await s.context.db.insert(runs).values({
        id: "run_wf",
        workspaceId: s.context.workspaceId,
        ownerId: "user_ann",
        workflowId: "wf_1",
        version: 1,
        status: "running",
        trigger: { type: "manual" },
      });
      await s.context.db.insert(runs).values({
        id: "run_sched",
        workspaceId: s.context.workspaceId,
        ownerId: "user_bob",
        workflowId: "wf_1",
        version: 1,
        status: "running",
        trigger: { type: "schedule", scheduledFor: new Date(0).toISOString() } as never,
      });
      const hop = (runId: string) =>
        inScope({ organizationId: s.context.organizationId, workspaceId: s.context.workspaceId }, () =>
          s.context.db.transaction((tx) => firstHop(tx, runId, undefined)),
        );
      expect(await hop("run_wf")).toEqual({ addresseeId: "user_ann", route: { hop: 0, reason: "starter", tried: ["user_ann"] } });
      expect(await hop("run_sched")).toEqual({ addresseeId: "user_bob", route: { hop: 2, reason: "workflow", tried: ["user_bob"] } });
    });

    test("a starter no longer a member is passed at their next use: escalation on, to the creator; off, the agent gets the refusal", async () => {
      const s = await setup();
      const { sessionId } = await s.start("user_ann");
      const on = await s.ask(sessionId, choice());
      const off = await s.ask(sessionId, choice());
      await s.context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "user_ann"));
      // Escalation on: normal routing takes over, Ann skipped as asked already.
      await s.engine.checkEscalation(on.id, { type: "scheduler" });
      expect(await s.row(on.id)).toMatchObject({
        status: "pending",
        addresseeId: "user_bob",
        route: { hop: 2, reason: "noFit", tried: ["user_ann", "user_bob"] },
      });
      // Escalation off: the agent gets the refusal at that point.
      await s.set({ escalateMode: "disabled" });
      await s.engine.checkEscalation(off.id, { type: "scheduler" });
      expect(await s.row(off.id)).toMatchObject({ status: "answered", answer: { kind: "choice", answers: { "Which region?": REFUSED_TEXT } } });
      // A question asked once the starter has left skips them at once, the same way.
      expect(await s.ask(sessionId, choice())).toMatchObject({ status: "answered", answer: { answers: { "Which region?": REFUSED_TEXT } } });
    });

    test("Stem's scheduled Job, which no person started, asks as any agent's: its creator, then the organization's owner, nobody else unpicked, and no one once it may not ask people", async () => {
      const s = await setup();
      const { agentId } = await inScope({ userId: "user_bob", organizationId: s.context.organizationId, workspaceId: s.context.workspaceId }, () =>
        ensureAssistant(s.context.db, "user_bob", s.agent.harnessId, s.context.workspaceId),
      );
      // Members with a profile are offered only once its person says so.
      await s.context.db.update(user).set({ description: "Knows the regions" }).where(eq(user.id, "user_ann"));
      expect(await escalationRights(s.context.db, agentId)).toEqual([]);
      // Ann made the schedule: its Job is hers, and she started nothing.
      await s.context.db.insert(runs).values({
        id: "run_stem",
        workspaceId: s.context.workspaceId,
        ownerId: "user_ann",
        agentId,
        source: "agent",
        cause: { kind: "schedule", scheduledFor: new Date(0).toISOString(), depth: 0 },
        version: 0,
        status: "running",
        trigger: { type: "schedule", scheduledFor: new Date(0).toISOString() } as never,
      });
      const hop = () =>
        inScope({ organizationId: s.context.organizationId, workspaceId: s.context.workspaceId }, () =>
          s.context.db.transaction((tx) => firstHop(tx, "run_stem", undefined)),
        );
      expect(await hop()).toEqual({ addresseeId: "user_bob", route: { hop: 2, reason: "noFit", tried: ["user_bob"] } });
      // Their hop lapsed: the organization's owner, then no one else.
      const owner = s.context.ownerId;
      const asked = { runId: "run_stem", addresseeId: "user_bob", route: { hop: 2 as const, reason: "noFit" as const, tried: ["user_bob"] } };
      expect(await s.context.db.transaction((tx) => nextMove(tx, asked))).toMatchObject({ addresseeId: owner, route: { hop: 3, tried: ["user_bob", owner] } });
      const last = { runId: "run_stem", addresseeId: owner, route: { hop: 3 as const, reason: "orgOwner" as const, tried: ["user_bob", owner] } };
      expect(await s.context.db.transaction((tx) => nextMove(tx, last))).toEqual({ settle: NOBODY_TEXT });
      await s.context.db.update(agents).set({ escalateMode: "disabled" }).where(eq(agents.id, agentId));
      expect(await hop()).toBeNull();
      await s.context.db.update(agents).set({ escalateMode: "whitelist" }).where(eq(agents.id, agentId));
      await s.context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "user_bob"));
      expect(await hop()).toEqual({ addresseeId: owner, route: { hop: 3, reason: "orgOwner", tried: [owner] } });
    });

    test("a Stem Job is offered no ask, even with both modes on auto: a consult it sends is refused, a question goes to the person who handed it the conflicts", async () => {
      const s = await setup();
      const { agentId } = await inScope({ userId: "user_bob", organizationId: s.context.organizationId, workspaceId: s.context.workspaceId }, () =>
        ensureAssistant(s.context.db, "user_bob", s.agent.harnessId, s.context.workspaceId),
      );
      await s.context.db.update(agents).set({ consultMode: "auto", escalateMode: "auto" }).where(eq(agents.id, agentId));
      // Any other Job of that Stem could consult the Clerk (with the Stem's bundles, it passes the pairing rule).
      await s.set({ bundles: ["configure"] });
      expect((await consultRights(s.context.db, agentId)).map((a) => a.id)).toContain(s.agent.id);
      // A plugin update's conflicts, handed to Bob's Stem by Ann.
      const runId = await s.context.db.transaction((tx) =>
        s.engine.createJob(tx, {
          ownerId: "user_ann",
          agentId,
          cause: { kind: "stem", pluginId: "plugin_x", depth: 0 },
          firing: { type: "stem", pluginId: "plugin_x", outputs: { conflicts: "[]" } },
        }),
      );
      await s.engine.continueRun(runId);
      const step = await vi.waitFor(async () => {
        const [row] = await s.context.db
          .select()
          .from(stepRuns)
          .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)));
        if (!row?.sessionId) throw new Error("not started");
        return row;
      });
      const { start } = s.adapter.starts.find((x) => x.start.sessionId === step.sessionId)!;
      expect(start).toMatchObject({ restricted: true });
      expect(start.askTargets).toBeUndefined();
      expect(start.escalate).toBeUndefined();
      // An ask to an agent anyway: refused, and no Job of that agent is made.
      const consult = await s.ask(step.sessionId!, { kind: "consult", agentId: s.agent.id, question: "Which one?" });
      expect(consult).toMatchObject({
        kind: "consult",
        status: "answered",
        consultRunId: null,
        answer: { kind: "consult", outcome: "failed", text: NOT_LISTED },
      });
      await vi.waitFor(() => expect(s.adapter.answers.some(([, id]) => id === consult.runnerQuestionId)).toBe(true));
      // A question to a person goes to Ann, who started it, whatever it names.
      expect(await s.ask(step.sessionId!, choice("user_bob"))).toMatchObject({
        status: "pending",
        addresseeId: "user_ann",
        route: { hop: 0, reason: "starter", tried: ["user_ann"] },
      });
    });

    test("a Job no person started keeps the escalation routing", async () => {
      const s = await setup();
      const { sessionId } = await s.start();
      expect(await s.ask(sessionId, choice())).toMatchObject({ addresseeId: "user_bob", route: { hop: 2, reason: "noFit" } });
    });
  });

  describe("a run in a conversation", () => {
    const later = () => new Date(Date.now() + HOP_MS + 1000);
    const sweep = (s: Awaited<ReturnType<typeof setup>>, now: Date) =>
      inScope({ organizationId: s.context.organizationId, workspaceId: s.context.workspaceId }, () => s.engine.sweepEscalations(now));
    /** Ann's chat with another agent consulted the Clerk: the consulted Job is in her conversation, and no person started it. */
    const consulted = async (s: Awaited<ReturnType<typeof setup>>) => {
      await s.context.db.insert(runs).values({
        id: "run_chat",
        workspaceId: s.context.workspaceId,
        ownerId: "user_ann",
        agentId: s.agent.id,
        source: "agent",
        conversationId: "run_chat",
        version: 0,
        status: "running",
      });
      const job = await s.start();
      await s.context.db
        .update(runs)
        .set({ conversationId: "run_chat", cause: { kind: "consult", questionId: "q_consult", jobId: "run_chat", depth: 1 } })
        .where(eq(runs.id, job.runId));
      return job;
    };

    test("a consulted Job asks the conversation's person, the only hop, with May ask people on and off", async () => {
      const s = await setup();
      const { sessionId } = await consulted(s);
      const toAnn = { status: "pending", addresseeId: "user_ann", ownerId: "user_ann", route: { hop: 0, reason: "starter", tried: ["user_ann"] } };
      // Neither the agent's creator nor the organization's owner, whatever it names.
      expect(await s.ask(sessionId, choice())).toMatchObject(toAnn);
      expect(await s.ask(sessionId, choice("user_bob"))).toMatchObject(toAnn);
      await s.set({ escalateMode: "disabled" });
      expect(await s.ask(sessionId, choice())).toMatchObject(toAnn);
    });

    test("its hop lapsed, the question ends unanswered rather than going on", async () => {
      const s = await setup();
      const { sessionId } = await consulted(s);
      const on = await s.ask(sessionId, choice());
      await s.set({ escalateMode: "disabled" });
      const off = await s.ask(sessionId, choice());
      expect(await sweep(s, later())).toBe(2);
      for (const q of [on, off]) {
        expect(await s.row(q.id)).toMatchObject({
          status: "answered",
          addresseeId: "user_ann",
          answeredBy: { type: "nobody" },
          answer: { kind: "choice", answers: { "Which region?": NOBODY_TEXT } },
        });
        await vi.waitFor(() => expect(s.adapter.answers.some(([, id]) => id === q.runnerQuestionId)).toBe(true));
      }
    });

    test("its person archived or removed, the question ends unanswered rather than going on", async () => {
      const s = await setup();
      const { sessionId } = await consulted(s);
      const waiting = await s.ask(sessionId, choice());
      await s.context.db.update(user).set({ archivedAt: new Date() }).where(eq(user.id, "user_ann"));
      // The sweep ends it before its deadline.
      expect(await sweep(s, new Date())).toBe(1);
      expect(await s.row(waiting.id)).toMatchObject({
        status: "answered",
        addresseeId: null,
        answeredBy: { type: "nobody" },
        answer: { answers: { "Which region?": NOBODY_TEXT } },
      });
      // Asked now, it goes to no one else.
      expect(await s.ask(sessionId, choice())).toMatchObject({ status: "answered", addresseeId: "user_ann", route: null, answeredBy: { type: "nobody" } });
      // Removed from the workspace: its next use ends it.
      await s.context.db.update(user).set({ archivedAt: null }).where(eq(user.id, "user_ann"));
      const removed = await s.ask(sessionId, choice());
      await s.context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "user_ann"));
      expect(await s.engine.checkEscalation(removed.id, { type: "scheduler" })).toBeNull();
      expect(await s.row(removed.id)).toMatchObject({ status: "answered", answer: { answers: { "Which region?": NOBODY_TEXT } } });
    });
  });

  describe("the 72 h deadline", () => {
    const later = (ms = HOP_MS + 1000) => new Date(Date.now() + ms);
    const sweep = (s: Awaited<ReturnType<typeof setup>>, now: Date) =>
      inScope({ organizationId: s.context.organizationId, workspaceId: s.context.workspaceId }, () => s.engine.sweepEscalations(now));

    test("a question of Stem's scheduled Job doesn't wait for a colleague who left: it goes to its creator at once, then to the organization's owner, as any agent's", async () => {
      const s = await setup();
      const { sessionId } = await s.start();
      await s.set({ builtIn: "assistant" });
      const q = await s.ask(sessionId, choice("user_ann"));
      expect(q).toMatchObject({ addresseeId: "user_ann", route: { hop: 1, reason: "picked" } });
      expect(await sweep(s, new Date())).toBe(0);
      await s.context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "user_ann"));
      expect(await sweep(s, new Date())).toBe(1);
      expect(await s.row(q.id)).toMatchObject({
        status: "pending",
        addresseeId: "user_bob",
        route: { hop: 2, tried: ["user_ann", "user_bob"], left: "notAllowed" },
      });
      await s.context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "user_bob"));
      expect(await sweep(s, new Date())).toBe(1);
      expect(await s.row(q.id)).toMatchObject({ status: "pending", addresseeId: s.context.ownerId, route: { hop: 3, reason: "orgOwner", left: "notAllowed" } });
    });

    test("each hop gets 72 h; a lapsed hop moves once, with a new 72 h, past someone who didn't answer", async () => {
      const s = await setup();
      const { sessionId } = await s.start();
      const q = await s.ask(sessionId, choice());
      expect(q).toMatchObject({ addresseeId: "user_bob", route: { hop: 2 } });
      expect(Math.abs(q.answerBy!.getTime() - (q.createdAt.getTime() + HOP_MS))).toBeLessThan(5000);
      // Not lapsed yet: nothing moves.
      expect(await sweep(s, later(HOP_MS - 60_000))).toBe(0);
      const now = later();
      expect(await sweep(s, now)).toBe(1);
      expect(await sweep(s, now)).toBe(0);
      const moved = await s.row(q.id);
      expect(moved).toMatchObject({
        status: "pending",
        addresseeId: s.context.ownerId,
        route: { hop: 3, reason: "orgOwner", tried: ["user_bob", s.context.ownerId], left: "timeout" },
      });
      // Its new 72 h run from the sweep that moved it.
      expect(moved.answerBy!.getTime()).toBe(now.getTime() + HOP_MS);
      const rows = await s.context.db
        .select()
        .from(audit)
        .where(and(eq(audit.resourceId, q.id), eq(audit.action, "question.rerouted")));
      expect(rows.map((r) => [r.actor, r.details])).toEqual([[{ type: "scheduler" }, { from: "user_bob", to: s.context.ownerId, hop: 2, reason: "timeout" }]]);
    });

    test("a lapsed last hop settles the question answered by nobody, with the text in each slot, and the Job goes on", async () => {
      const s = await setup();
      const { sessionId } = await s.start();
      const q = await s.ask(sessionId, choice());
      await s.context.db
        .update(questions)
        .set({ addresseeId: s.context.ownerId, ownerId: s.context.ownerId, route: { hop: 3, reason: "orgOwner", tried: ["user_bob", s.context.ownerId] } })
        .where(eq(questions.id, q.id));
      expect(await sweep(s, later())).toBe(1);
      expect(await s.row(q.id)).toMatchObject({
        status: "answered",
        answeredBy: { type: "nobody" },
        answerBy: null,
        answer: { kind: "choice", answers: { "Which region?": NOBODY_TEXT } },
      });
      await vi.waitFor(() => expect(s.adapter.answers.some(([, id]) => id === q.runnerQuestionId)).toBe(true));
    });

    test("a starter who doesn't answer in 72 h is passed: escalation on, to the creator; off, the agent gets the refusal", async () => {
      const s = await setup();
      const { sessionId } = await s.start("user_ann");
      const on = await s.ask(sessionId, choice());
      expect(await sweep(s, later())).toBe(1);
      expect(await s.row(on.id)).toMatchObject({
        status: "pending",
        addresseeId: "user_bob",
        route: { hop: 2, reason: "noFit", tried: ["user_ann", "user_bob"], left: "timeout" },
      });
      await s.set({ escalateMode: "disabled" });
      const off = await s.ask(sessionId, choice());
      expect(off).toMatchObject({ addresseeId: "user_ann", route: { hop: 0 } });
      expect(await sweep(s, later())).toBeGreaterThan(0);
      expect(await s.row(off.id)).toMatchObject({ status: "answered", answeredBy: { type: "nobody" }, answer: { answers: { "Which region?": REFUSED_TEXT } } });
    });

    test("a question no longer waiting is never swept, and discovery names only a workspace with a lapsed one", async () => {
      const s = await setup();
      const { sessionId } = await s.start();
      const q = await s.ask(sessionId, choice());
      const scopes = (now: Date) =>
        inScope({ organizationId: s.context.organizationId, workspaceId: s.context.workspaceId }, () => escalationScopes(s.context.db, now));
      expect(await scopes(new Date())).toEqual([]);
      expect((await scopes(later())).map((x) => x.workspaceId)).toEqual([s.context.workspaceId]);
      // Its step ended first: the question expired with it, and leaves the sweep and discovery alike.
      await s.context.db.update(questions).set({ status: "expired" }).where(eq(questions.id, q.id));
      expect(await scopes(later())).toEqual([]);
      expect(await sweep(s, later())).toBe(0);
      expect(await s.row(q.id)).toMatchObject({ status: "expired" });
    });
  });
});
