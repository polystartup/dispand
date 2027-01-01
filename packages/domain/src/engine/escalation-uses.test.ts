import { call } from "@orpc/server";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { and, eq } from "drizzle-orm";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import {
  agentEscalations,
  agents,
  audit,
  organizationMembers,
  pushSubscriptions,
  questions,
  type Route,
  runs,
  triggers,
  user,
  workflows,
  workspaceMembers,
} from "../db/schema.ts";
import { subscriptionKeysAad } from "../push/keys.ts";
import { PushSender, type Send } from "../push/sender.ts";
import { router } from "../rpc/router.ts";
import { forced } from "../db/test-support.ts";
import { launchedStep, asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { NOBODY_TEXT, REFUSED_TEXT } from "./routing.ts";

// Check at use (`engine/routing.ts`): every place that uses an escalation (a question routed to a
// person outside a chat) re-checks its addressee first, through `Engine.checkEscalation`, in its
// own transaction. This test lists those uses and fails when a file reads a question's person
// addressee without being one of them (or saying why it isn't), or a listed use stops checking.

const SRC = join(import.meta.dirname, "..");

/** The uses: each file, what it does with an escalation. Each calls `checkEscalation` before going on. */
const USES: Record<string, string[]> = {
  "questions/procedures.ts": ["listing (a closed one too, re-checked as its history is read)", "counting (the bell and its stream)"],
  "questions/answer.ts": ["answering (re-checked before its payload is read)"],
  "workflows/conversations.ts": ["ranking conversations by pending questions the viewer can still answer"],
  "push/sender.ts": ["notifying, and each retry", "counting what a morning summary would say"],
};

/** Files that read a question's addressee and are no use of one, with why. */
const NOT_USES: Record<string, string> = {
  "db/schema.ts": "the column itself",
  "engine/engine.ts": "writes a question's first addressee as it is asked (`asked`): never answers or notifies one",
  "engine/question-flow.ts":
    "the check itself; answering (`QuestionFlow.answer` checks every question a person answers, escalation or not, in the transaction that records the answer); and the deadline sweep (`sweepEscalations`), which also re-addresses a question whose addressee was deleted, and moves a lapsed hop on through the same `moveOn`; and a person's move of an item (`reassign`), checked at use first in the transaction that writes it",
  "engine/routing.ts": "the rule the check applies, for an item a person moved too (`mayReceive`, `questions/receive.ts`)",
  "questions/receive.ts": "the check on whoever a person's move gives an item to (`mayReceive`), and which items may move (`staysPut`): moves nothing itself",
  "questions/move.ts":
    "passing an item, taking one over and whom it may go to: `QuestionFlow.reassign` checks the item at use in the transaction that moves it, before anything else",
  "engine/scheduler.ts":
    "tells an access item's addressee that their Inbox changed as the sweep ends it (`settleAccessItems`): an access item is no escalation, it has no route",
  "triggers/access-wait.ts":
    "ends access items and names whom each was for, to tell them (`settleAccessItems`): an access item is no escalation, it has no route and never moves",
  "engine/discovery.ts": "finds the workspaces with a question to move on (a lapsed hop, or an addressee deleted): moves nothing itself",
  "engine/interactions.ts": "the Audit row of a question as it is recorded",
  "engine/check-tries.ts":
    "writes a check's end-of-tries Question to the Job's person, which is no escalation: it has no route and never moves; only that person or a manager decides it (`settleTries`)",
  "engine/views.ts": "shows a question's addressee and hop on its Job's page, to whoever may read the run: never answers or notifies",
  "workflows/procedures.ts": "tells whoever reads the run whom a pending question waits for: never answers or notifies one",
  "runners/test-support.ts": "a test helper's insert",
  "engine/roots.ts": "writes a checkpoint's Approval, which is no escalation",
  "pages/requests.ts":
    "writes a page's Approval to a person its version names, which is no escalation: it has no route and never moves (`staysPut`); its answer, withdrawal and lists are its addressee's or requester's own",
  "platform/proposals.ts":
    "shows a proposal to its Approval's addressee, whose reader the procedure admitted to the workspace first; an Approval is no escalation: it has no route",
  "platform/manager-steps.ts": "writes a manager's step's Approval to the manager its person picked, which is no escalation: it has no route",
  "connector/approvals.ts": "writes a connected app's Approval to the conversation's own person, which is no escalation: it has no route",
  "plugins/resolve.ts": "writes a plugin update's Approval, which is no escalation",
  "plugins/readings.ts": "writes the Approvals of Stem's release-notes fixes, each to the owner of the use it edits, which is no escalation",
  "questions/away.ts": "reads whom a waiting question was asked to, for whether its next hop is the last: its callers check the person's escalations first",
  "tools/effect-settling.ts":
    "writes the question about a call whose answer was lost, to its Job's first hop (`firstHop`) as the engine does, or to a private account's own person with no route; and whose answer settles it (`settleFromAnswer`, called from `QuestionFlow.answer`, which checks at use): never notifies one",
  "tools/ask-later.ts": "writes the question about a person's own account to that person, which is no escalation: it has no route and goes to nobody else",
  "triggers/test-support-private.ts": "a test helper: writes a proposal's Approval to its own person, which is no escalation: it has no route",
  "spending/items.ts":
    "whose an Inbox item is: the first condition of the listings, and a workflow run's limit per Job, which is no escalation: it has no route",
  "assistant/review.ts": "counts stale items for the Assistant's review: never shows, answers or notifies one",
  "archive/history.ts": "gives a question's addressee its place in an archive's record: never shows, answers or notifies one",
  "archive/ids.ts": "names that place among those that hold an archive id",
  "archive/test-fixture.ts": "the archive tests' records",
  "exports/history.ts": "gives a question's addressee to an export's encrypted file: never shows, answers or notifies one",
  "exports/scope.ts": "names the column among those whose person an export's file holds",
  "imports/ground.ts": "copies an existing question with its addressee unchanged during an import: never shows, answers or notifies one",
  "imports/join.ts": "copies an existing question with its addressee unchanged during an import: never shows, answers or notifies one",
  "imports/write.ts": "copies an existing question with its addressee unchanged during an import: never shows, answers or notifies one",
  "retention/runs.ts": "lists the column among what retention keeps of a question: never reads, answers or notifies one",
  "notes/notes.ts":
    "a note's own addressee, written as its Job's Approval would go (`addresseeOf`), and the listings of a person's notes: a note is no question, it has no route",
  "notifications/email.ts": "a note's own addressee, whom it mails: a note is no question, it has no route",
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [relative(SRC, path)] : [];
  });
}

test("every reader of a question's person addressee is a listed use that checks it, or says why it is none", () => {
  const readers = files(SRC).filter((f) => /\b(?:addresseeId|questions\.addressee_id)\b/.test(readFileSync(join(SRC, f), "utf8")));
  expect(readers.filter((f) => !(f in USES) && !(f in NOT_USES))).toEqual([]);
  for (const f of Object.keys(USES)) expect(readFileSync(join(SRC, f), "utf8"), f).toContain(".checkEscalation(");
  expect(readFileSync(join(SRC, "workflows/conversations.ts"), "utf8")).toContain("qualifies(savepoint, escalation)");
});

const choice = { kind: "choice" as const, questions: [{ question: "Which region?", header: "Region", options: [{ label: "EU" }], multiSelect: false }] };

/** The owner's agent, made by Bob (a member), with a Job; `escalation(to, route)` adds a pending one addressed to `to`. */
async function setup() {
  const context = await ownerContext();
  await context.db.insert(user).values({ id: "user_bob", name: "Bob", email: "bob@example.com" });
  await context.db.insert(organizationMembers).values({ organizationId: context.organizationId, userId: "user_bob", role: "member" });
  await context.db.insert(workspaceMembers).values({ workspaceId: context.workspaceId, userId: "user_bob", role: "member" });
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", escalateMode: "auto" }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const step = await launchedStep(context.db, runId);
  let n = 0;
  const escalation = async (to: string, route: Route | null) => {
    // PGlite's clock ticks in milliseconds: an item asked in a subscription's millisecond would tie with it.
    await new Promise((resolve) => setTimeout(resolve, 3));
    const id = `q_esc_${++n}`;
    await context.db.insert(questions).values({
      id,
      ownerId: to,
      addresseeId: to,
      route,
      runId,
      stepRunId: step.id,
      sessionId: step.sessionId,
      runnerQuestionId: `rq_${n}`,
      placement: "notifications",
      kind: "question",
      payload: choice,
      status: "pending",
    });
    return id;
  };
  const row = async (id: string) => (await context.db.select().from(questions).where(eq(questions.id, id)))[0]!;
  const actions = async (id: string) => (await context.db.select().from(audit).where(eq(audit.resourceId, id))).map((r) => [r.action, r.details]);
  const setAgent = (values: Partial<typeof agents.$inferInsert>) => context.db.update(agents).set(values).where(eq(agents.id, agent.id));
  return { context, agentId: agent.id, step, escalation, row, actions, setAgent };
}

describe("escalation uses", () => {
  test("listing: an escalation whose agent may no longer ask a person is settled before the Inbox is read, and isn't listed", async () => {
    const s = await setup();
    await s.setAgent({ ownerId: s.context.ownerId });
    const id = await s.escalation(s.context.ownerId, { hop: 2, reason: "noFit", tried: [s.context.ownerId] });
    expect((await call(router.questions.list, { status: "pending" }, { context: s.context })).map((q) => q.id)).toEqual([id]);
    await s.setAgent({ escalateMode: "disabled" });
    expect(await call(router.questions.list, { status: "pending" }, { context: s.context })).toEqual([]);
    expect(await s.row(id)).toMatchObject({ status: "answered", answer: { kind: "choice", answers: { "Which region?": REFUSED_TEXT } } });
    expect(await s.actions(id)).toContainEqual(["question.unanswered", { from: s.context.ownerId, hop: 2, reason: "not_allowed", hops: 1 }]);
  });

  test("counting: the bell and its stream settle an escalation its agent may no longer send to a person first, so they count what the Inbox lists", async () => {
    const s = await setup();
    await s.setAgent({ ownerId: s.context.ownerId });
    const route = { hop: 2 as const, reason: "noFit" as const, tried: [s.context.ownerId] };
    const first = await s.escalation(s.context.ownerId, route);
    const second = await s.escalation(s.context.ownerId, route);
    expect(await call(router.questions.count, undefined, { context: s.context })).toEqual({ count: 2 });
    await s.setAgent({ escalateMode: "disabled" });
    expect(await call(router.questions.count, undefined, { context: s.context })).toEqual({ count: 0 });
    for (const id of [first, second]) expect(await s.row(id)).toMatchObject({ status: "answered", answer: { answers: { "Which region?": REFUSED_TEXT } } });
    // The stream's counts settle it the same way.
    await s.setAgent({ escalateMode: "auto" });
    const third = await s.escalation(s.context.ownerId, route);
    await s.setAgent({ escalateMode: "disabled" });
    const abort = new AbortController();
    onTestFinished(() => abort.abort());
    const stream = await call(router.questions.stream, undefined, { context: s.context, signal: abort.signal });
    expect((await stream.next()).value).toEqual({ count: 0, permissions: expect.any(Array) });
    expect(await s.row(third)).toMatchObject({ status: "answered" });
    expect(await call(router.questions.list, { status: "pending" }, { context: s.context })).toEqual([]);
  });

  test("the bell counts each item the Inbox shows as waiting or failed, once, and nothing else", async () => {
    const s = await setup();
    await s.setAgent({ ownerId: s.context.ownerId });
    await s.escalation(s.context.ownerId, { hop: 2, reason: "noFit", tried: [s.context.ownerId] });
    const { step } = s;
    let n = 0;
    // Every kind, status, place and addressee an item can have: only a pending person's item addressed to the caller waits for them.
    for (const kind of ["question", "approval", "consult"] as const)
      for (const status of ["pending", "answered", "expired"] as const)
        for (const placement of ["chat", "notifications"] as const)
          for (const to of [s.context.ownerId, "user_bob"]) {
            await s.context.db.insert(questions).values({
              id: `q_all_${++n}`,
              ownerId: to,
              addresseeId: kind === "consult" ? null : to,
              addresseeAgentId: kind === "consult" ? s.agentId : null,
              runId: step.runId,
              stepRunId: step.id,
              sessionId: step.sessionId,
              runnerQuestionId: `rq_all_${n}`,
              placement,
              kind,
              payload: choice,
              status,
            });
          }
    // And failures: every source, firing, trigger kept or deleted, acknowledgement and person a run can have, twice each.
    const { db, ownerId, workspaceId } = s.context;
    const trigger = async (config: typeof triggers.$inferInsert.config) => {
      const id = `trigger_${config.kind}`;
      await db.insert(triggers).values({ id, ownerId, agentId: s.agentId, kind: config.kind, name: config.kind, config });
      return id;
    };
    await db.insert(workflows).values({ id: "wf_nightly", workspaceId, ownerId, name: "Nightly", currentVersion: 1 });
    const scheduledFor = "2026-11-29T08:00:00.000Z";
    const event = { type: "event" as const, eventId: "event_1", outputs: {} };
    const firings: Partial<typeof runs.$inferInsert>[] = [
      { triggerId: await trigger({ kind: "schedule", cron: "0 8 * * *", timezone: "UTC" }), trigger: { type: "schedule", scheduledFor } },
      { triggerId: await trigger({ kind: "primitive", tableId: "table_1", operations: ["created"] }), trigger: event },
      {
        triggerId: await trigger({ kind: "poll", toolId: "tool_1", action: "list", arguments: {}, itemsPath: "", idPath: "id", interval: 300 }),
        trigger: { type: "poll", triggerId: "trigger_poll", itemId: "item_1", toolId: "tool_1", action: "list", outputs: {} },
      },
      { source: "workflow", agentId: null, workflowId: "wf_nightly", trigger: { type: "schedule", scheduledFor } },
      // One each: a chat or a button's Job, a workflow's Start, a Job whose trigger was deleted, a Stem Job.
      { triggerId: await trigger({ kind: "manual", placement: "button" }), trigger: { type: "manual" } },
      { source: "workflow", agentId: null, workflowId: "wf_nightly", trigger: { type: "manual" } },
      { triggerId: null, trigger: event },
      { triggerId: null, trigger: { type: "stem", pluginId: "plugin_1", outputs: {} } },
    ];
    let r = 0;
    for (const firing of firings)
      for (const acknowledged of [false, true])
        for (const owner of [ownerId, "user_bob"])
          for (let twice = 0; twice < 2; twice++)
            await db.insert(runs).values({
              id: `run_all_${++r}`,
              workspaceId,
              ownerId: owner,
              source: "agent",
              agentId: s.agentId,
              version: 1,
              status: "failed",
              error: "engine.fail.toolRestarted",
              finishedAt: new Date(Date.now() + r),
              failureAcknowledgedAt: acknowledged ? new Date() : null,
              ...firing,
            });
    const listed = (await call(router.questions.list, { status: "all" }, { context: s.context })).filter((q) => q.status === "pending" || q.yoursToConsent);
    const ids = listed.map((q) => q.id);
    expect(new Set(ids).size).toBe(ids.length);
    // The escalation, and the four pending questions and approvals addressed to the owner (in a chat or not).
    expect(ids).toHaveLength(5);
    const failed = await call(router.runs.failures, undefined, { context: s.context });
    expect(new Set(failed.map((f) => f.id)).size).toBe(failed.length);
    // The owner's open failures, two of each firing: one item for each of the first four sources, one per run for the other four.
    expect(failed).toHaveLength(4 + 4 * 2);
    expect(failed.reduce((n, f) => n + f.count, 0)).toBe(firings.length * 2);
    expect(await call(router.questions.count, undefined, { context: s.context })).toEqual({ count: ids.length + failed.length });
  });

  test("answering: an escalation whose addressee may no longer be asked moves on, and the answer is refused", async () => {
    const s = await setup();
    await s.setAgent({ ownerId: s.context.ownerId });
    const id = await s.escalation(s.context.ownerId, { hop: 2, reason: "noFit", tried: [s.context.ownerId] });
    await s.setAgent({ escalateMode: "disabled" });
    await expect(
      call(router.questions.answer, { questionId: id, answer: { kind: "choice", answers: { "Which region?": "EU" } } }, { context: s.context }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await s.row(id)).toMatchObject({ status: "answered", answer: { answers: { "Which region?": REFUSED_TEXT } } });
  });

  test("a picked member lists and answers their escalation; taken off the whitelist, their listing moves it to the creator and their answer is refused", async () => {
    const s = await setup();
    const ann = await personContext(s.context, "user_ann", "member");
    await s.setAgent({ ownerId: s.context.ownerId, escalateMode: "whitelist" });
    await s.context.db.insert(agentEscalations).values({ agentId: s.agentId, userId: "user_ann" });
    const picked = { hop: 1 as const, reason: "picked" as const, tried: ["user_ann"] };
    const first = await s.escalation("user_ann", picked);
    expect((await call(router.questions.list, { status: "pending" }, { context: ann })).map((q) => q.id)).toEqual([first]);
    await call(router.questions.answer, { questionId: first, answer: { kind: "choice", answers: { "Which region?": "EU" } } }, { context: ann });
    expect(await s.row(first)).toMatchObject({ status: "answered", answeredBy: { type: "user", userId: "user_ann" } });
    const second = await s.escalation("user_ann", picked);
    const third = await s.escalation("user_ann", picked);
    await s.context.db.delete(agentEscalations).where(eq(agentEscalations.userId, "user_ann"));
    expect(await call(router.questions.list, { status: "pending" }, { context: ann })).toEqual([]);
    expect(await s.row(second)).toMatchObject({
      status: "pending",
      addresseeId: s.context.ownerId,
      route: { hop: 2, reason: "creator", tried: ["user_ann", s.context.ownerId] },
    });
    await expect(
      call(router.questions.answer, { questionId: third, answer: { kind: "choice", answers: { "Which region?": "EU" } } }, { context: ann }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("answering checks in the answer's own transaction: someone the escalation moved away from can't answer it", async () => {
    const s = await setup();
    await s.setAgent({ ownerId: "user_bob" });
    // Moved to Bob after the owner read it: the owner's answer, recorded now, is refused and changes nothing.
    const id = await s.escalation("user_bob", { hop: 2, reason: "noFit", tried: ["user_bob"] });
    await expect(
      s.context.engine.answer(id, { kind: "choice", answers: { "Which region?": "EU" } }, { type: "user", userId: s.context.ownerId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await s.row(id)).toMatchObject({ status: "pending", addresseeId: "user_bob" });
  });

  test("answering checks any question's addressee in the answer's own transaction: one re-addressed since refuses whom it left", async () => {
    const s = await setup();
    // Bob's, with no route (an Approval, a question in a chat); archived, the sweep re-addresses it to the run's person (`readdress`).
    const id = await s.escalation("user_bob", null);
    await s.context.db.update(user).set({ archivedAt: new Date() }).where(eq(user.id, "user_bob"));
    await s.context.engine.sweepEscalations(new Date());
    expect(await s.row(id)).toMatchObject({ status: "pending", addresseeId: s.context.ownerId });
    // Bob's answer, read while it was his (`questions.answer`), reaches the engine only now: refused, and nothing changes.
    await expect(
      s.context.engine.answer(id, { kind: "choice", answers: { "Which region?": "EU" } }, { type: "user", userId: "user_bob" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await s.row(id)).toMatchObject({ status: "pending", addresseeId: s.context.ownerId, answeredBy: null });
  });

  test.skipIf(!onPostgres)("answering waits for a re-address under way, then checks the addressee it committed", async () => {
    const s = await setup();
    const id = await s.escalation("user_bob", null);
    // The re-address holds the question's row; Bob's answer, started meanwhile, waits for it and then finds it gone.
    const results = await forced(
      s.context.db,
      (tx) => tx.update(questions).set({ addresseeId: s.context.ownerId }).where(eq(questions.id, id)),
      () => s.context.engine.answer(id, { kind: "choice", answers: { "Which region?": "EU" } }, { type: "user", userId: "user_bob" }),
      () => s.context.db.transaction((tx) => tx.select().from(questions).where(eq(questions.id, id)).for("update")),
    );
    expect(results).toMatchObject([{ code: "NOT_FOUND" }, null]);
    expect(await s.row(id)).toMatchObject({ status: "pending", addresseeId: s.context.ownerId, answeredBy: null });
  });

  test("notifying and each retry: a removed addressee's escalation moves to the next hop, whose person the next flush reaches", async () => {
    const s = await setup();
    await s.setAgent({ ownerId: "user_bob" });
    const sent: string[] = [];
    const send = vi.fn<Send>(async (subscription) => void sent.push(subscription.endpoint));
    const sender = new PushSender(s.context.db, s.context.engine, s.context.secrets, {
      subject: "mailto:push@example.com",
      send,
      windowMs: 10_000,
      retryMs: 60_000,
    });
    onTestFinished(() => sender.stop());
    await call(
      router.push.subscribe,
      { endpoint: "https://push.example.com/owner", keys: { p256dh: "p256dh-key", auth: "auth-key" }, language: "en" },
      { context: s.context },
    );
    // Bob has a device too: the flush that would reach it checks him first, and moves the question instead.
    await s.context.db.insert(pushSubscriptions).values({
      id: "push_bob",
      ownerId: "user_bob",
      endpoint: "https://push.example.com/bob",
      keys: s.context.secrets.seal(JSON.stringify({ p256dh: "k", auth: "a" }), subscriptionKeysAad("https://push.example.com/bob")),
      label: "Phone",
      language: "en",
    });
    const id = await s.escalation("user_bob", { hop: 2, reason: "noFit", tried: ["user_bob"] });
    await s.context.db.delete(workspaceMembers).where(and(eq(workspaceMembers.userId, "user_bob")));
    await sender.flush();
    expect(await s.row(id)).toMatchObject({
      status: "pending",
      addresseeId: s.context.ownerId,
      ownerId: s.context.ownerId,
      route: { hop: 3, reason: "orgOwner", tried: ["user_bob", s.context.ownerId] },
    });
    expect(await s.actions(id)).toContainEqual(["question.rerouted", { from: "user_bob", to: s.context.ownerId, hop: 2, reason: "not_allowed" }]);
    await sender.flush();
    expect(sent).toEqual(["https://push.example.com/owner"]);
    // A retry checks again: with no hop left once the owner's escalation is disabled, it is settled and nothing goes.
    const later = await s.escalation(s.context.ownerId, { hop: 3, reason: "orgOwner", tried: [s.context.ownerId] });
    await s.setAgent({ escalateMode: "disabled" });
    await sender.flush();
    expect(sent).toHaveLength(1);
    expect(await s.row(later)).toMatchObject({ status: "answered" });
  });

  test("a closed escalation stays with no addressee who may no longer be asked: they don't list it among their answered items", async () => {
    const s = await setup();
    await s.setAgent({ ownerId: s.context.ownerId });
    const id = await s.escalation(s.context.ownerId, { hop: 2, reason: "noFit", tried: [s.context.ownerId] });
    await s.setAgent({ escalateMode: "disabled" });
    expect((await call(router.questions.list, { status: "all" }, { context: s.context })).map((q) => q.id)).not.toContain(id);
    expect(await s.row(id)).toMatchObject({ status: "answered", addresseeId: null });
  });

  test("a closed escalation is listed only while its addressee may still be asked: one who lost their hop since it closed doesn't", async () => {
    const s = await setup();
    await s.setAgent({ ownerId: s.context.ownerId });
    const id = await s.escalation(s.context.ownerId, { hop: 2, reason: "noFit", tried: [s.context.ownerId] });
    await s.context.db
      .update(questions)
      .set({
        status: "answered",
        answer: { kind: "choice", answers: { "Which region?": "EU" } },
        answeredAt: new Date(),
        answeredBy: { type: "user", userId: s.context.ownerId },
      })
      .where(eq(questions.id, id));
    const listed = async () => (await call(router.questions.list, { status: "all" }, { context: s.context })).map((q) => q.id);
    expect(await listed()).toContain(id);
    await s.setAgent({ escalateMode: "disabled" });
    expect(await listed()).not.toContain(id);
  });

  test("answering a closed escalation is refused before its payload is read", async () => {
    const s = await setup();
    const id = await s.escalation(s.context.ownerId, { hop: 3, reason: "orgOwner", tried: [s.context.ownerId] });
    await s.context.db
      .update(questions)
      .set({
        status: "answered",
        answer: { kind: "choice", answers: { "Which region?": "EU" } },
        answeredAt: new Date(),
        answeredBy: { type: "user", userId: s.context.ownerId },
      })
      .where(eq(questions.id, id));
    // An answer the payload would refuse: refused as closed instead, so nothing of the payload is said.
    const odd = { kind: "choice" as const, answers: { "Something else?": "Mars" } };
    await expect(call(router.questions.answer, { questionId: id, answer: odd }, { context: s.context })).rejects.toMatchObject({ code: "CONFLICT" });
    // Once its addressee no longer holds the hop, it isn't theirs at all, closed or not.
    await s.setAgent({ escalateMode: "disabled" });
    await expect(call(router.questions.answer, { questionId: id, answer: odd }, { context: s.context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("a closed escalation stays with an addressee who may still be asked: their last hop lapsed, and they list it", async () => {
    const s = await setup();
    // Hop 3 is the organization's owner, who still is; asked already, so no hop is left once it lapses.
    const id = await s.escalation(s.context.ownerId, { hop: 3, reason: "orgOwner", tried: [s.context.ownerId] });
    await s.context.db
      .update(questions)
      .set({ answerBy: new Date(Date.now() - 1000) })
      .where(eq(questions.id, id));
    await s.context.engine.sweepEscalations(new Date());
    expect(await s.row(id)).toMatchObject({ status: "answered", addresseeId: s.context.ownerId });
    expect((await call(router.questions.list, { status: "all" }, { context: s.context })).map((q) => q.id)).toContain(id);
  });

  test("a hop with nobody left settles the question answered by nobody's text", async () => {
    const s = await setup();
    // Hop 3, and the owner removed from being it: no hop is left.
    const id = await s.escalation("user_bob", { hop: 3, reason: "orgOwner", tried: ["user_bob"] });
    await s.context.engine.checkEscalation(id, { type: "scheduler" });
    expect(await s.row(id)).toMatchObject({ status: "answered", answer: { answers: { "Which region?": NOBODY_TEXT } } });
  });
});
