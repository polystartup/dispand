import { call } from "@orpc/server";
import type { QuestionPayload } from "@dispand/runner-protocol";
import { and, eq } from "drizzle-orm";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import {
  agents,
  audit,
  proposals,
  pushSubscriptions,
  questions,
  roots,
  runs,
  schedules,
  setupSteps,
  spending,
  stepRuns,
  triggers,
  user,
  workspaceMembers,
} from "../db/schema.ts";
import { addresseeOf } from "../engine/addressee.ts";
import { firstHop, HOP_MS, NOBODY_TEXT } from "../engine/routing.ts";
import type { Bundle } from "../platform/bundles.ts";
import { callPlatformTool } from "../platform/call.ts";
import { PLUGIN_UPDATE } from "../plugins/conflicts.ts";
import { subscriptionKeysAad } from "../push/keys.ts";
import { PushSender, type Send } from "../push/sender.ts";
import { router } from "../rpc/router.ts";
import { asCli, launchedStep, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";

// The person an item waits on passes it to a colleague, or a manager takes over one that has waited a day.

const DAY = 24 * 60 * 60 * 1000;
const choice: QuestionPayload = {
  kind: "choice",
  questions: [{ question: "Which region?", header: "Region", options: [{ label: "EU" }], multiSelect: false }],
};
const permission = { kind: "permission" as const, toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false };
const EU = { kind: "choice" as const, answers: { "Which region?": "EU" } };
const ALLOW = { kind: "permission" as const, decision: "allow" as const };

/**
 * A Job of the owner's, started by a button, of an agent Max (a member) made. In the workspace: Lea and Max, members, Noor, a
 * manager, and Rio, who only reads. `ask` adds what the Job asks the owner: a routed Question, or with `approval`, an Approval.
 */
async function setup(bundles: Bundle[] = []) {
  const context = await ownerContext();
  const { db, workspaceId, ownerId } = context;
  const lea = await personContext(context, "lea", "member");
  const max = await personContext(context, "max", "member");
  const noor = await personContext(context, "noor", "manager");
  const rio = await personContext(context, "rio", "reader");
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", escalateMode: "auto", bundles }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const step = await launchedStep(db, runId);
  await db.update(agents).set({ ownerId: "max" }).where(eq(agents.id, agent.id));
  let n = 0;
  const ask = async (kind: "question" | "approval", over: Partial<typeof questions.$inferInsert> = {}) => {
    // PGlite's clock ticks in milliseconds: an item asked in a subscription's millisecond would tie with it.
    await new Promise((resolve) => setTimeout(resolve, 3));
    const id = `q_${++n}`;
    await db.insert(questions).values({
      id,
      ownerId,
      addresseeId: ownerId,
      runId,
      stepRunId: step.id,
      sessionId: step.sessionId,
      runnerQuestionId: `rq_${n}`,
      placement: "notifications",
      kind,
      status: "pending",
      ...(kind === "question"
        ? { payload: choice, route: { hop: 0 as const, reason: "starter" as const, tried: [ownerId] }, answerBy: new Date(Date.now() + 1000) }
        : { payload: permission }),
      ...over,
    });
    return id;
  };
  /** An Approval of a proposal of one item, which only a manager may make when `tool` is such a one. */
  const propose = async (tool: string, over: Partial<typeof questions.$inferInsert> = {}) => {
    const proposalId = `prop_${++n}`;
    await db.insert(proposals).values({ id: proposalId, runId, agentId: agent.id, status: "asked", items: [{ tool, input: {} }] });
    const id = await ask("approval", { proposalId, payload: { ...permission, toolName: "request_approval" }, ...over });
    await db.update(proposals).set({ questionId: id }).where(eq(proposals.id, proposalId));
    return id;
  };
  const row = async (id: string) => (await db.select().from(questions).where(eq(questions.id, id)))[0]!;
  const moves = async (id: string) =>
    (
      await db
        .select()
        .from(audit)
        .where(and(eq(audit.resourceId, id), eq(audit.action, "question.rerouted")))
        .orderBy(audit.at, audit.id)
    ).map((r) => ({ actor: r.actor, details: r.details }));
  const listed = async (as: typeof context, status: "pending" | "all" = "pending") =>
    (await call(router.questions.list, { status }, { context: as })).map((q) => q.id);
  const pass = (questionId: string, to: string, as: typeof context = context) => call(router.questions.pass, { questionId, to }, { context: as });
  const take = (questionId: string, as: typeof context = noor) => call(router.questions.takeOver, { questionId }, { context: as });
  const waited = (id: string, ms = DAY) =>
    db
      .update(questions)
      .set({ createdAt: new Date(Date.now() - ms) })
      .where(eq(questions.id, id));
  /** Its last move dates from a day ago. */
  const reached = (id: string) =>
    db
      .update(audit)
      .set({ at: new Date(Date.now() - DAY) })
      .where(and(eq(audit.resourceId, id), eq(audit.action, "question.rerouted")));
  const role = (userId: string, to: "manager" | "member" | "reader") =>
    db
      .update(workspaceMembers)
      .set({ role: to })
      .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.workspaceId, workspaceId)));
  return { context, db, ownerId, lea, max, noor, rio, agentId: agent.id, runId, step, ask, propose, row, moves, listed, pass, take, waited, reached, role };
}

const refusal = (key: string, code = "BAD_REQUEST") => ({ code, data: { key } });

describe("passing an item", () => {
  test("a Question passed to a colleague is theirs to answer, with a fresh 72 hours, and no longer the passer's", async () => {
    const s = await setup();
    const id = await s.ask("question");
    const before = Date.now();
    await s.pass(id, "lea");
    const q = await s.row(id);
    expect(q).toMatchObject({
      status: "pending",
      ownerId: "lea",
      addresseeId: "lea",
      route: { hop: 0, reason: "passed", by: s.ownerId, tried: [s.ownerId, "lea"] },
    });
    expect(q.answerBy!.getTime()).toBeGreaterThanOrEqual(before + HOP_MS);
    expect(await s.moves(id)).toEqual([{ actor: { type: "user", userId: s.ownerId }, details: { from: s.ownerId, to: "lea", hop: 0, reason: "passed" } }]);
    expect(await s.listed(s.context, "all")).toEqual([]);
    expect(await s.listed(s.lea)).toEqual([id]);
    await expect(call(router.questions.answer, { questionId: id, answer: EU }, { context: s.context })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await call(router.questions.answer, { questionId: id, answer: EU }, { context: s.lea });
    expect(await s.row(id)).toMatchObject({ status: "answered", answer: EU, answeredBy: { type: "user", userId: "lea" } });
    expect(await s.listed(s.lea, "all")).toEqual([id]);
  });

  test("an Approval passed to a colleague is theirs to answer, with no deadline", async () => {
    const s = await setup();
    const id = await s.ask("approval");
    await s.pass(id, "lea");
    expect(await s.row(id)).toMatchObject({ ownerId: "lea", addresseeId: "lea", answerBy: null, route: { reason: "passed", by: s.ownerId } });
    expect(await s.moves(id)).toMatchObject([{ details: { from: s.ownerId, to: "lea", reason: "passed" } }]);
    await s.context.engine.sweepEscalations(new Date(Date.now() + 100 * DAY));
    expect(await s.row(id)).toMatchObject({ status: "pending", addresseeId: "lea" });
    await expect(call(router.questions.answer, { questionId: id, answer: ALLOW }, { context: s.context })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await call(router.questions.answer, { questionId: id, answer: ALLOW }, { context: s.lea });
    expect(await s.row(id)).toMatchObject({ status: "answered", answeredBy: { type: "user", userId: "lea" } });
  });

  test("passing is a person's act, whatever the agent's May escalate says", async () => {
    const s = await setup();
    await s.db.update(agents).set({ escalateMode: "disabled" }).where(eq(agents.id, s.agentId));
    const id = await s.ask("question");
    await s.pass(id, "lea");
    expect(await s.listed(s.lea)).toEqual([id]);
    await call(router.questions.answer, { questionId: id, answer: EU }, { context: s.lea });
    expect(await s.row(id)).toMatchObject({ status: "answered", answeredBy: { type: "user", userId: "lea" } });
  });

  test("nobody but its addressee passes an item, and an unknown one reads the same", async () => {
    const s = await setup();
    const id = await s.ask("question");
    for (const as of [s.lea, s.noor]) await expect(s.pass(id, "max", as)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(s.pass(id, "max", s.rio)).rejects.toMatchObject(refusal("workspace.readOnly", "FORBIDDEN"));
    await expect(s.pass("q_none", "max")).rejects.toMatchObject(refusal("questions.notFound", "NOT_FOUND"));
    await s.pass(id, "lea");
    await expect(s.pass(id, "max")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await s.pass(id, "max", s.lea);
    expect(await s.row(id)).toMatchObject({ addresseeId: "max", route: { by: "lea", tried: [s.ownerId, "lea", "max"] } });
  });

  test("an answered item, or one passed to whoever has it, is refused", async () => {
    const s = await setup();
    const id = await s.ask("approval");
    await expect(s.pass(id, s.ownerId)).rejects.toMatchObject(refusal("questions.move.already"));
    await call(router.questions.answer, { questionId: id, answer: ALLOW }, { context: s.context });
    await expect(s.pass(id, "lea")).rejects.toMatchObject(refusal("questions.answer.notPending", "CONFLICT"));
  });

  test("a reader, an archived person, an agent and anyone outside the workspace can't receive", async () => {
    const s = await setup();
    await s.db.insert(user).values({ id: "out", name: "Out", email: "out@example.com" });
    await s.db.update(user).set({ archivedAt: new Date() }).where(eq(user.id, "max"));
    for (const kind of ["question", "approval"] as const) {
      const id = await s.ask(kind);
      for (const to of ["rio", "out", "max", "nobody", s.agentId]) await expect(s.pass(id, to), to).rejects.toMatchObject(refusal("questions.move.receiver"));
      expect(await s.row(id)).toMatchObject({ addresseeId: s.ownerId });
      expect(await s.moves(id)).toEqual([]);
    }
  });

  test("a proposal with an item only a manager may make, and a plugin update, go only to one", async () => {
    const s = await setup();
    const ids = [
      await s.propose("workspace_set_checkpoint"),
      await s.ask("approval", { stepRunId: null, sessionId: null, payload: { ...permission, toolName: PLUGIN_UPDATE } }),
    ];
    for (const id of ids) {
      await expect(s.pass(id, "lea")).rejects.toMatchObject(refusal("questions.move.receiver"));
      expect((await call(router.questions.receivers, { questionId: id }, { context: s.context })).map((p) => p.id)).toEqual(["noor"]);
      await s.pass(id, "noor");
      expect(await s.row(id)).toMatchObject({ addresseeId: "noor" });
      // No longer a manager: it goes back to whom the Job's items go, at their next listing.
      await s.role("noor", "member");
      expect(await s.listed(s.noor)).toEqual([]);
      expect(await s.row(id)).toMatchObject({ status: "pending", ownerId: s.ownerId, addresseeId: s.ownerId, route: null });
      await s.role("noor", "manager");
    }
    const open = await s.propose("tables_create");
    await s.pass(open, "lea");
    expect(await s.row(open)).toMatchObject({ addresseeId: "lea" });
  });

  test("a receiver who may only read by now is moved on at their next use, a Question to the next in its chain, an Approval to whom the Job asks", async () => {
    const s = await setup();
    const question = await s.ask("question");
    const approval = await s.ask("approval");
    for (const id of [question, approval]) await s.pass(id, "lea");
    await s.role("lea", "reader");
    await s.context.engine.sweepEscalations(new Date());
    expect(await s.row(question)).toMatchObject({ addresseeId: "max", route: { hop: 2, tried: [s.ownerId, "lea", "max"], left: "notAllowed" } });
    expect(await s.row(approval)).toMatchObject({ status: "pending", addresseeId: s.ownerId, route: null });
    expect((await s.moves(approval)).at(-1)).toMatchObject({ actor: { type: "scheduler" }, details: { to: s.ownerId, reason: "not_allowed" } });
  });

  test("an answer read while the receiver still could is refused once they can't", async () => {
    const s = await setup();
    const id = await s.propose("workspace_set_checkpoint");
    await s.pass(id, "noor");
    await s.role("noor", "member");
    await expect(s.context.engine.answer(id, ALLOW, { type: "user", userId: "noor" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await s.row(id)).toMatchObject({ status: "pending", addresseeId: s.ownerId });
  });

  test("a passed Question that times out goes on along its chain, past the passer and the receiver", async () => {
    const s = await setup();
    const id = await s.ask("question");
    // Max made the agent, so he was next: passed to, he isn't asked again, nor is the owner who passed it.
    await s.pass(id, "max");
    await s.context.engine.sweepEscalations(new Date(Date.now() + HOP_MS + 1000));
    expect(await s.row(id)).toMatchObject({ status: "answered", answeredBy: { type: "nobody" }, answer: { answers: { "Which region?": NOBODY_TEXT } } });
    const other = await s.ask("question");
    await s.pass(other, "lea");
    await s.context.engine.sweepEscalations(new Date(Date.now() + HOP_MS + 1000));
    expect(await s.row(other)).toMatchObject({ addresseeId: "max", route: { hop: 2, tried: [s.ownerId, "lea", "max"], left: "timeout" } });
    const [item] = await call(router.questions.list, { status: "pending" }, { context: s.max });
    expect(item!.escalation).toMatchObject({ previous: "lea", left: "timeout" });
  });

  test("the receiver is offered no remembered decision, and can't have one applied", async () => {
    const s = await setup();
    const remember = {
      scopes: ["run" as const, "always" as const],
      subject: { kind: "cli" as const, agentId: s.agentId, cli: "claude-code" as const, rule: "Bash(ls)" },
    };
    const id = await s.ask("approval", { remember });
    const seen = async (as: typeof s.context) => (await call(router.questions.list, { status: "pending" }, { context: as })).find((q) => q.id === id)!;
    expect(await seen(s.context)).toMatchObject({ remember: { scopes: ["run", "always"] } });
    expect(await seen(s.context)).not.toHaveProperty("cannotRemember");
    await s.pass(id, "lea");
    expect(await seen(s.lea)).toMatchObject({ cannotRemember: true });
    expect(await seen(s.lea)).not.toHaveProperty("remember");
    await expect(call(router.questions.answer, { questionId: id, answer: { ...ALLOW, remember: "always" } }, { context: s.lea })).rejects.toMatchObject(
      refusal("questions.answer.cannotRemember"),
    );
    // Passed back to the run's person: a passed item still.
    await s.pass(id, s.ownerId, s.lea);
    expect(await seen(s.context)).toMatchObject({ cannotRemember: true });
    expect((await s.db.select().from(agents).where(eq(agents.id, s.agentId)))[0]!.cliRules).toEqual([]);
  });

  test("the Inbox and the Job's page say who passed it, by name while they are in the workspace", async () => {
    const s = await setup();
    const id = await s.ask("question");
    await s.pass(id, "lea");
    await s.pass(id, "max", s.lea);
    const inbox = async () => (await call(router.questions.list, { status: "pending" }, { context: s.max }))[0]!.escalation;
    const job = async (as: typeof s.context) =>
      (await call(router.runs.get, { runId: s.runId }, { context: as })).questions.find((q) => q.id === id)!.escalation;
    expect(await inbox()).toEqual({ addresseeId: "max", hop: 0, reason: "passed", by: "lea", previous: null, left: null });
    expect(await job(s.noor)).toEqual({ addresseeId: "max", hop: 0, reason: "passed", by: "lea" });
    await s.role("lea", "reader");
    expect(await inbox()).toMatchObject({ reason: "passed", by: null });
    expect(await job(s.noor)).toMatchObject({ reason: "passed", by: null });
  });

  test("the receiver gets the usual push, again when an item comes back to them", async () => {
    const s = await setup();
    const sent: { to: string; text: string }[] = [];
    const send = vi.fn<Send>(
      async (subscription, payload) => void sent.push({ to: subscription.endpoint, text: (JSON.parse(payload) as { text: string }).text }),
    );
    const sender = new PushSender(s.db, s.context.engine, s.context.secrets, { subject: "mailto:push@example.com", send, windowMs: 10_000, retryMs: 60_000 });
    onTestFinished(() => sender.stop());
    for (const person of [s.ownerId, "lea"]) {
      const endpoint = `https://push.example.com/${person === "lea" ? "lea" : "owner"}`;
      await s.db.insert(pushSubscriptions).values({
        id: `push_${person}`,
        ownerId: person,
        endpoint,
        keys: s.context.secrets.seal(JSON.stringify({ p256dh: "k", auth: "a" }), subscriptionKeysAad(endpoint)),
        label: "Phone",
        language: "en",
      });
    }
    const id = await s.ask("approval");
    await sender.flush();
    await s.pass(id, "lea");
    await sender.flush();
    await sender.flush();
    await s.pass(id, s.ownerId, s.lea);
    await sender.flush();
    expect(sent.map((x) => x.to.split("/").at(-1))).toEqual(["owner", "lea", "owner"]);
    expect(new Set(sent.map((x) => x.text)).size).toBe(1);
  });
});

describe("who may receive an item", () => {
  test("its addressee reads the names and roles of the people who may, themselves left out; nobody else does", async () => {
    const s = await setup();
    const id = await s.ask("question");
    const receivers = (as: typeof s.context) => call(router.questions.receivers, { questionId: id }, { context: as });
    expect(await receivers(s.context)).toEqual([
      { id: "lea", name: "lea", role: "member" },
      { id: "max", name: "max", role: "member" },
      { id: "noor", name: "noor", role: "manager" },
    ]);
    for (const as of [s.lea, s.noor]) await expect(receivers(as)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(receivers(s.rio)).rejects.toMatchObject(refusal("workspace.readOnly", "FORBIDDEN"));
    await s.pass(id, "lea");
    expect((await receivers(s.lea)).map((p) => p.role)).toEqual(expect.arrayContaining(["owner", "manager", "member"]));
    await expect(receivers(s.context)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("taking over an item", () => {
  test("a manager takes over a Question or an Approval that waited a day; the one it left can no longer answer", async () => {
    const s = await setup();
    for (const kind of ["question", "approval"] as const) {
      const id = await s.ask(kind);
      await s.waited(id, DAY - 60_000);
      await expect(s.take(id)).rejects.toMatchObject(refusal("questions.move.tooSoon"));
      await s.waited(id);
      await s.take(id);
      expect(await s.row(id)).toMatchObject({
        status: "pending",
        ownerId: "noor",
        addresseeId: "noor",
        route: { hop: 0, reason: "taken", by: "noor", tried: [s.ownerId, "noor"] },
      });
      expect(await s.moves(id)).toMatchObject([{ actor: { type: "user", userId: "noor" }, details: { from: s.ownerId, to: "noor", reason: "taken" } }]);
      const answer = kind === "question" ? EU : ALLOW;
      await expect(call(router.questions.answer, { questionId: id, answer }, { context: s.context })).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect((await call(router.questions.list, { status: "pending" }, { context: s.noor }))[0]!.escalation).toMatchObject({ reason: "taken", by: "noor" });
      await call(router.questions.answer, { questionId: id, answer }, { context: s.noor });
      expect(await s.row(id)).toMatchObject({ status: "answered", answeredBy: { type: "user", userId: "noor" } });
    }
  });

  test("the Job's page tells a manager since when an item waits on someone else, and whether they may take it over now", async () => {
    const s = await setup();
    const id = await s.ask("approval");
    const seen = async (as: typeof s.context) => (await call(router.runs.get, { runId: s.runId }, { context: as })).questions.find((q) => q.id === id)!;
    expect(await seen(s.noor)).toMatchObject({ waitsFor: s.ownerId, takeOver: false });
    await s.waited(id);
    const day = await seen(s.noor);
    expect(day.takeOver).toBe(true);
    expect(Date.now() - day.waitingSince!.getTime()).toBeGreaterThanOrEqual(DAY);
    // Its addressee has it already; the day counts from the last move.
    expect(await seen(s.context)).not.toHaveProperty("takeOver");
    await s.pass(id, "lea");
    expect(await seen(s.noor)).toMatchObject({ takeOver: false });
    // That move's time is the Audit's: a person who doesn't manage the workspace is told neither.
    expect(await seen(s.max)).toMatchObject({ waitsFor: "lea" });
    await s.role("noor", "member");
    for (const as of [s.max, s.noor]) for (const told of ["waitingSince", "takeOver"]) expect(await seen(as), told).not.toHaveProperty(told);
  });

  test("an item whose addressee may no longer be asked is offered and taken over, and a refused take over leaves it as it was", async () => {
    const s = await setup();
    const offered = async (id: string) => (await call(router.runs.get, { runId: s.runId }, { context: s.noor })).questions.find((q) => q.id === id)!.takeOver;
    // A Question at its agent's creator, and an Approval passed to Lea.
    const question = await s.ask("question", { ownerId: "max", addresseeId: "max", route: { hop: 2, reason: "noFit", tried: [s.ownerId, "max"] } });
    const approval = await s.ask("approval");
    await s.pass(approval, "lea");
    // Escalation disabled since: the check at use would settle the Question, answered by nobody. Lea only reads: it would move the Approval.
    await s.db.update(agents).set({ escalateMode: "disabled" }).where(eq(agents.id, s.agentId));
    await s.role("lea", "reader");
    const refused = async (id: string, as: typeof s.context, why: object) => {
      const [before, moves] = [await s.row(id), await s.moves(id)];
      await expect(s.take(id, as)).rejects.toMatchObject(why);
      expect(await s.row(id)).toEqual(before);
      expect(await s.moves(id)).toEqual(moves);
    };
    for (const id of [question, approval]) {
      expect(await offered(id)).toBe(false);
      await refused(id, s.noor, refusal("questions.move.tooSoon"));
    }
    await s.reached(approval);
    await s.waited(question);
    for (const id of [question, approval]) {
      expect(await offered(id)).toBe(true);
      await refused(id, s.max, refusal("workspace.managerOnly", "FORBIDDEN"));
      await s.take(id);
      expect(await s.row(id)).toMatchObject({ status: "pending", ownerId: "noor", addresseeId: "noor", route: { reason: "taken", by: "noor" } });
      await call(router.questions.answer, { questionId: id, answer: id === question ? EU : ALLOW }, { context: s.noor });
      expect(await s.row(id)).toMatchObject({ status: "answered", answeredBy: { type: "user", userId: "noor" } });
    }
  });

  test("an Approval only a manager may give, whose holder no longer manages, is offered to a manager, who takes it over and answers", async () => {
    const s = await setup();
    const id = await s.propose("workspace_set_checkpoint");
    await s.pass(id, "noor");
    await s.role("noor", "member");
    await s.reached(id);
    const { questions: asked } = await call(router.runs.get, { runId: s.runId }, { context: s.context });
    expect(asked.find((q) => q.id === id)).toMatchObject({ waitsFor: "noor", takeOver: true });
    await s.take(id, s.context);
    expect(await s.row(id)).toMatchObject({ status: "pending", addresseeId: s.ownerId, route: { reason: "taken", by: s.ownerId } });
    await call(router.questions.answer, { questionId: id, answer: ALLOW }, { context: s.context });
    expect(await s.row(id)).toMatchObject({ status: "answered", answeredBy: { type: "user", userId: s.ownerId } });
  });

  test("an item whose addressee's account is gone is offered, as the server accepts it", async () => {
    const s = await setup();
    const id = await s.ask("approval", { addresseeId: null });
    await s.waited(id);
    expect((await call(router.runs.get, { runId: s.runId }, { context: s.noor })).questions.find((q) => q.id === id)).toMatchObject({ takeOver: true });
    await s.take(id);
    expect(await s.row(id)).toMatchObject({ addresseeId: "noor" });
  });

  test("nobody but a manager takes over, and not one who has it already", async () => {
    const s = await setup();
    const id = await s.ask("question");
    await s.waited(id);
    await expect(s.take(id, s.lea)).rejects.toMatchObject(refusal("workspace.managerOnly", "FORBIDDEN"));
    await expect(s.take(id, s.rio)).rejects.toMatchObject(refusal("workspace.readOnly", "FORBIDDEN"));
    await expect(s.take("q_none")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await s.take(id);
    await expect(s.take(id)).rejects.toMatchObject(refusal("questions.move.already"));
  });

  test("the day counts from when it reached the person it waits on now", async () => {
    const s = await setup();
    const id = await s.ask("approval");
    await s.waited(id, 3 * DAY);
    await s.pass(id, "lea");
    await expect(s.take(id)).rejects.toMatchObject(refusal("questions.move.tooSoon"));
    await s.db
      .update(audit)
      .set({ at: new Date(Date.now() - DAY) })
      .where(and(eq(audit.resourceId, id), eq(audit.action, "question.rerouted")));
    await s.take(id);
    expect(await s.row(id)).toMatchObject({ addresseeId: "noor", route: { tried: [s.ownerId, "lea", "noor"] } });
  });
});

describe("what never moves", () => {
  test("a conversation's items, a checkpoint, a manager's setup step, notices, consults, a personal subscription's and a turn limit's are neither passed nor taken over", async () => {
    const s = await setup();
    const { db, ownerId, runId } = s;
    const refused = async (id: string, key: string) => {
      await s.waited(id);
      await expect(s.pass(id, "lea"), id).rejects.toMatchObject(refusal(key));
      await expect(call(router.questions.receivers, { questionId: id }, { context: s.context }), id).rejects.toMatchObject(refusal(key));
      await expect(s.take(id), id).rejects.toMatchObject(refusal(key));
      // A member who reads the run isn't told why: that would say what it uses.
      await expect(s.take(id, s.lea), id).rejects.toMatchObject(id === "notice" ? { code: "NOT_FOUND" } : refusal("workspace.managerOnly", "FORBIDDEN"));
      expect(await s.moves(id)).toEqual([]);
    };
    await db.insert(roots).values({ id: "root_x", ownerId, workspaceId: s.context.workspaceId, kind: "user", runId });
    await refused(await s.ask("approval", { rootId: "root_x", stepRunId: null, sessionId: null }), "questions.move.checkpoint");
    await refused(await s.ask("approval", { grantId: "grant_x" }), "questions.move.personal");
    // Asked by a step on a personal subscription, its grant ended since.
    await db
      .update(stepRuns)
      .set({ placement: { kind: "personal", actorId: ownerId, enrollmentId: "enr_x" } as never })
      .where(eq(stepRuns.id, s.step.id));
    await refused(await s.ask("question"), "questions.move.personal");
    await db.update(stepRuns).set({ placement: null }).where(eq(stepRuns.id, s.step.id));
    // A Stop at the bound of model calls stops the run: its person's alone to say.
    await refused(await s.ask("approval", { payload: { kind: "permission", toolName: "turn_limit", input: { calls: 50 } } as never }), "questions.move.kind");
    // One no routing places: only a routed Question or an Approval moves.
    await refused(await s.ask("question", { route: null, answerBy: null }), "questions.move.kind");
    // A consult is no person's item: a manager who reads its Job is told so.
    const consult = await s.ask("question", {
      kind: "consult",
      addresseeId: null,
      addresseeAgentId: s.agentId,
      route: null,
      payload: { kind: "consult", question: "?" } as never,
    });
    await s.waited(consult);
    await expect(s.pass(consult, "lea")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(s.take(consult)).rejects.toMatchObject(refusal("questions.move.kind"));
    // A notice waits for every manager already.
    await db.insert(spending).values({ id: "spend_x", workspaceId: s.context.workspaceId, scope: "workspace" });
    await db.insert(questions).values({
      id: "notice",
      spendingId: "spend_x",
      placement: "notifications",
      kind: "notice",
      status: "pending",
      payload: { kind: "notice", notice: "upgrade", budgetCents: 1, jobLimitCents: 1 },
    });
    await refused("notice", "questions.move.kind");
    // The run is a conversation, private, then shared: a manager learns of an item in it only once they may read it.
    const chat = await s.ask("approval");
    const step = await s.propose("workspace_set_checkpoint", { stepRunId: null, sessionId: null });
    const [{ proposalId }] = (await db.select({ proposalId: questions.proposalId }).from(questions).where(eq(questions.id, step))) as [{ proposalId: string }];
    await db.insert(setupSteps).values({
      id: "setup_x",
      runId,
      title: "A manager adds a tool",
      instructions: [],
      required: true,
      manager: { items: [], proposalId, to: ownerId } as never,
    });
    await db.update(runs).set({ conversationId: runId }).where(eq(runs.id, runId));
    for (const id of [chat, step]) {
      await s.waited(id);
      await expect(s.pass(id, "lea")).rejects.toMatchObject(refusal("questions.move.conversation"));
      await expect(s.take(id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    await db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, runId));
    for (const id of [chat, step]) await refused(id, "questions.move.conversation");
  });

  test.each(["triggers_update", "workflows_save"])("a proposal to put a schedule on its owner's own subscription (%s) stays with them", async (kind) => {
    const s = await setup(["configure"]);
    const { context, db, ownerId, agentId, runId, step } = s;
    const when = { cron: "0 9 * * *", timezone: "UTC" };
    const def = {
      trigger: { type: "schedule" as const, field: { id: "n_when", key: "daily", type: "schedule" as const, label: "Daily", ...when } },
      steps: [{ id: "n_agent", key: "work", type: "agent" as const, name: "Work", agentId, prompt: "Work." }],
      edges: [{ from: "n_when", to: "n_agent" }],
    };
    const isTrigger = kind === "triggers_update";
    const { id } = isTrigger
      ? await call(
          router.triggers.create,
          { agentId, name: "Daily", instructions: "Work.", config: { kind: "schedule", ...when }, workspaceKey: true },
          { context },
        )
      : await call(router.workflows.create, { name: "Daily" }, { context });
    if (!isTrigger) await call(router.workflows.update, { id, name: "Daily", def, workspaceKey: true }, { context });
    const schedule = async () =>
      isTrigger ? (await db.select().from(triggers).where(eq(triggers.id, id)))[0] : (await db.select().from(schedules).where(eq(schedules.workflowId, id)))[0];
    expect(await schedule()).toMatchObject({ ownerId, workspaceKey: true });
    const tool = (name: string, input: unknown) => callPlatformTool(context, { runId, ownerId, workspaceId: context.workspaceId, agentId }, name, input);
    let seq = 0;
    /** The Job proposes the item beside another, and asks for it, as its session does. */
    const asked = async (own: { takeOver?: true; workspaceKey: false }) => {
      const items = [
        { tool: "tables_create", input: { name: `Notes ${++seq}` } },
        { tool: kind, input: isTrigger ? { id, ...own } : { id, name: "Daily", def, ...own } },
      ];
      const made = await tool("propose", { outcome: "Own subscription", difference: "It runs on the workspace's key today.", items });
      expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
      const { proposalId } = (made as unknown as { output: { proposalId: string } }).output;
      const payload = { kind: "permission" as const, toolName: "request_approval", input: { proposal: proposalId }, canAlwaysAllow: false };
      await context.engine.onHarnessEvent(step.sessionId, { type: "question", questionId: `rq_own_${seq}`, payload }, { runnerId: step.runnerId!, seq });
      const [q] = await db.select().from(questions).where(eq(questions.proposalId, proposalId));
      await s.waited(q!.id);
      return { proposalId, questionId: q!.id };
    };
    // Taken over, it runs on its approver's subscription, whoever they are: that one moves.
    const open = await asked({ takeOver: true, workspaceKey: false });
    await s.pass(open.questionId, "lea");
    expect(await s.row(open.questionId)).toMatchObject({ addresseeId: "lea" });

    const { questionId, proposalId } = await asked({ workspaceKey: false });
    const personal = refusal("questions.move.personal");
    await expect(s.pass(questionId, "lea")).rejects.toMatchObject(personal);
    await expect(call(router.questions.receivers, { questionId }, { context })).rejects.toMatchObject(personal);
    await expect(s.take(questionId)).rejects.toMatchObject(personal);
    expect(await s.moves(questionId)).toEqual([]);
    // Its owner still approves it, and all of it is made.
    await call(router.questions.answer, { questionId, answer: ALLOW }, { context });
    const applied = await tool("proposal_apply", { proposalId });
    expect(applied, JSON.stringify(applied)).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }, { outcome: "made" }] } });
    expect(await schedule()).toMatchObject({ ownerId, workspaceKey: false });
  });
});

describe("managers only", () => {
  const mark = (s: Awaited<ReturnType<typeof setup>>) => s.db.update(runs).set({ managersOnly: true }).where(eq(runs.id, s.runId));

  test("a managers' record's item is passed to and taken over by a manager alone", async () => {
    const s = await setup();
    await mark(s);
    for (const kind of ["question", "approval"] as const) {
      const id = await s.ask(kind);
      await expect(s.pass(id, "lea")).rejects.toMatchObject(refusal("questions.move.receiver"));
      expect((await call(router.questions.receivers, { questionId: id }, { context: s.context })).map((p) => p.id)).toEqual(["noor"]);
      await s.pass(id, "noor");
      await s.waited(id);
      await s.db
        .update(audit)
        .set({ at: new Date(Date.now() - DAY) })
        .where(eq(audit.resourceId, id));
      await expect(s.take(id, s.lea)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await s.take(id, s.context);
      expect(await s.row(id)).toMatchObject({ addresseeId: s.ownerId });
    }
  });

  test("whoever has an item of it and manages the workspace no more loses it at its next use: it moves on to a manager", async () => {
    const s = await setup();
    await s.db.update(user).set({ description: "Knows the regions" }).where(eq(user.id, "lea"));
    // Lea was picked before the run was marked; Noor had the Approval while they managed the workspace.
    const picked = await s.ask("question", { ownerId: "lea", addresseeId: "lea", route: { hop: 1, reason: "picked", tried: ["lea"] } });
    const approval = await s.ask("approval", { ownerId: "noor", addresseeId: "noor" });
    expect(await s.listed(s.lea)).toEqual([picked]);
    await mark(s);
    expect(await s.listed(s.noor)).toEqual([approval]);
    await s.role("noor", "member");
    for (const person of [s.lea, s.noor, s.max]) {
      expect(await s.listed(person, "all")).toEqual([]);
      expect(await call(router.questions.count, undefined, { context: person })).toMatchObject({ count: 0 });
    }
    for (const id of [picked, approval]) expect(await s.row(id)).toMatchObject({ status: "pending", addresseeId: s.ownerId });
    await expect(call(router.questions.answer, { questionId: approval, answer: ALLOW }, { context: s.noor })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("an answer from whoever manages the workspace no more is refused, and the sweep moves the item on by itself", async () => {
    const s = await setup();
    await mark(s);
    const [answered, swept] = [
      await s.ask("approval", { ownerId: "noor", addresseeId: "noor" }),
      await s.ask("approval", { ownerId: "noor", addresseeId: "noor" }),
    ];
    await s.context.engine.sweepEscalations(new Date());
    expect(await s.row(swept)).toMatchObject({ addresseeId: "noor" });
    await s.role("noor", "member");
    await expect(call(router.questions.answer, { questionId: answered, answer: ALLOW }, { context: s.noor })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await s.row(answered)).toMatchObject({ status: "pending", addresseeId: s.ownerId });
    await s.context.engine.sweepEscalations(new Date());
    expect(await s.row(swept)).toMatchObject({ status: "pending", addresseeId: s.ownerId });
  });

  test("a new question of it goes past the member who made its agent, to the organization's owner", async () => {
    const s = await setup();
    const hop = () => s.db.transaction((tx) => firstHop(tx, s.runId, undefined));
    // Started by a member: past them and past Max, its agent's creator.
    await s.db.update(runs).set({ ownerId: "lea" }).where(eq(runs.id, s.runId));
    expect(await hop()).toMatchObject({ addresseeId: "lea", route: { hop: 0 } });
    expect(await addresseeOf(s.db, s.runId)).toBe("lea");
    await mark(s);
    expect(await hop()).toMatchObject({ addresseeId: s.ownerId, route: { hop: 3 } });
    expect(await addresseeOf(s.db, s.runId)).toBe(s.ownerId);
  });
});
