import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { WebPushError } from "web-push";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  agents,
  emailSends,
  notes,
  notificationSettings,
  organizationMembers,
  pushDeliveries,
  pushSubscriptions,
  questions,
  runLimits,
  runs,
  triggers,
  user,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { STOPPED } from "../engine/errors.ts";
import { rendered } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import {
  launchedStep,
  personContext,
  runnerWithClis,
  asCli,
  ownerContext,
  recordScopes,
  secondWorkspace,
  harnessIn,
  setHeld,
} from "../runners/test-support.ts";

import { subscriptionKeysAad } from "./keys.ts";
import { PushSender, pushTargets, type PushPayload, type Send } from "./sender.ts";
import { EMAIL_TIMEOUT_MS, mailLabel } from "../notifications/email.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 3));

const SECRET = "Ship the order to the customer at 12 Example Street?";

/** The owner signed in, an agent "Drafting" with a Job, and a fake push service that records what reaches each endpoint. */
async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Drafting", harnessId: harness.id, systemPrompt: "" }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const step = await launchedStep(context.db, runId);
  let n = 0;
  /** A new pending item of the Job: an Approval, or a Question with choices. */
  const ask = async (kind: "approval" | "question" = "question") => {
    // PGlite's clock ticks in milliseconds: an item asked in the subscription's millisecond would tie with it.
    await tick();
    const id = `q_push_${++n}`;
    await context.db.insert(questions).values({
      id,
      ownerId: context.ownerId,
      addresseeId: context.ownerId,
      runId,
      stepRunId: step.id,
      sessionId: step.sessionId,
      runnerQuestionId: `rq_${n}`,
      placement: "notifications",
      kind,
      payload:
        kind === "approval"
          ? { kind: "permission", toolName: "Bash", input: { command: SECRET }, canAlwaysAllow: false }
          : { kind: "choice", questions: [{ question: SECRET, header: "Ship", multiSelect: false, options: [{ label: "Yes", description: SECRET }] }] },
      status: "pending",
    });
    return id;
  };
  const sent: { endpoint: string; payload: PushPayload }[] = [];
  const failing = new Map<string, number>();
  const send = vi.fn<Send>(async (subscription, payload) => {
    const status = failing.get(subscription.endpoint);
    if (status) {
      failing.delete(subscription.endpoint);
      throw new WebPushError("refused", status, {}, "", subscription.endpoint);
    }
    sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) as PushPayload });
  });
  const subscribe = async (device: string, language: "en" | "fr" = "en", person = context) => {
    await tick();
    await call(
      router.push.subscribe,
      { endpoint: `https://push.example.com/${device}`, keys: { p256dh: "p256dh-key", auth: "auth-key" }, language },
      { context: person },
    );
  };
  const sender = (windowMs = 10_000) => {
    const s = new PushSender(context.db, context.engine, context.secrets, { subject: "mailto:push@example.com", send, windowMs, retryMs: 60_000 });
    onTestFinished(() => s.stop());
    return s;
  };
  let f = 0;
  /** A Job of the agent that failed by itself now, the owner's unless `values` say otherwise. */
  const failed = async (values: Partial<typeof runs.$inferInsert> = {}) => {
    await tick();
    const id = `run_failed_${++f}`;
    await context.db.insert(runs).values({
      id,
      workspaceId: context.workspaceId,
      ownerId: context.ownerId,
      source: "agent",
      agentId: agent.id,
      version: 1,
      status: "failed",
      error: SECRET,
      finishedAt: new Date(),
      ...values,
    });
    return id;
  };
  /** A schedule trigger of the agent: the Jobs it fires are one source's. */
  const schedule = async () => {
    await context.db.insert(triggers).values({
      id: "trigger_daily",
      ownerId: context.ownerId,
      agentId: agent.id,
      kind: "schedule",
      name: "Daily",
      config: { kind: "schedule", cron: "0 8 * * *", timezone: "UTC" },
    });
    return { triggerId: "trigger_daily", trigger: { type: "schedule" as const, scheduledFor: "2026-11-29T08:00:00.000Z" } };
  };
  /** A note the Job left the owner now. */
  const note = async (id: string) => {
    await tick();
    await context.db.insert(notes).values({ id, runId, addresseeId: context.ownerId, text: SECRET });
  };
  return {
    context,
    runId,
    ask,
    failed,
    note,
    schedule,
    sent,
    send,
    failing,
    subscribe,
    sender,
    endpoint: (device: string) => `https://push.example.com/${device}`,
  };
}

test("a new approval sends one payload of exactly the sentence, the count, the item's id and the number waiting, no question text", async () => {
  const { ask, sent, subscribe, sender, endpoint } = await setup();
  await subscribe("phone");
  const id = await ask("approval");
  await sender().flush();
  expect(sent).toEqual([
    { endpoint: endpoint("phone"), payload: { text: rendered("en", "push.approval", { agent: "Drafting", count: 1 }), count: 1, itemId: id, waiting: 1 } },
  ]);
  expect(Object.keys(sent[0]!.payload).sort()).toEqual(["count", "itemId", "text", "waiting"]);
  expect(sent[0]!.payload.text).toBe("Drafting needs your decision.");
  expect(JSON.stringify(sent)).not.toContain("Ship");
});

test("a trial's approval says it is a trial, and that what is approved happens for real", async () => {
  const { context, runId, ask, sent, subscribe, sender } = await setup();
  await context.db
    .update(runs)
    .set({ trigger: { type: "schedule", scheduledFor: "2026-12-23T09:00:00.000Z", trial: true } })
    .where(eq(runs.id, runId));
  await subscribe("phone");
  await ask("approval");
  await sender().flush();
  expect(sent[0]!.payload.text).toBe("Drafting's trial needs your decision. Nothing happens unless you approve, and what you approve happens for real.");
});

test("a pending approval stops generating pushes after the subscriber loses access", async () => {
  const { context, subscribe, sender, send, ask } = await setup();
  await subscribe("phone");
  await ask("approval");
  await context.db.delete(organizationMembers).where(eq(organizationMembers.userId, context.ownerId));
  await sender().flush();
  expect(send).not.toHaveBeenCalled();
});

test("an item of a held workspace goes to no device, a browser is still turned off there, and it goes once, claimed first, after the release", async () => {
  const { context, ask, sent, send, subscribe, sender, failing, endpoint } = await setup();
  await subscribe("phone");
  await subscribe("tablet");
  await ask();
  const s = sender();
  await s.flush();
  expect(sent).toHaveLength(2);
  const id = await ask();
  await setHeld(context, true);
  await s.flush();
  expect(sent).toHaveLength(2);
  await call(router.push.unsubscribe, { endpoint: endpoint("tablet") }, { context });
  await setHeld(context, false);
  // One that fails is claimed again.
  failing.set(endpoint("phone"), 500);
  await s.flush();
  expect(await context.db.select().from(pushDeliveries).where(eq(pushDeliveries.questionId, id))).toEqual([]);
  // Held as it goes: it went after its claim, and never again.
  send.mockImplementationOnce(async (subscription, payload) => {
    await setHeld(context, true);
    sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) as PushPayload });
  });
  await s.flush();
  await setHeld(context, false);
  await s.flush();
  expect(sent.slice(2).map((m) => [m.endpoint, m.payload.itemId])).toEqual([[endpoint("phone"), id]]);
});

test("an item pending at start is pushed once after a restart", async () => {
  const { context, ask, sent, subscribe, sender } = await setup();
  await subscribe("phone");
  const id = await ask();
  // The app stops inside the batching window: nothing went yet.
  const before = sender();
  before.start();
  context.engine.questionChanged(context.workspaceId);
  await before.stop();
  expect(sent).toEqual([]);
  const after = sender(10);
  after.start();
  await vi.waitFor(() => expect(sent.map((s) => s.payload.itemId)).toEqual([id]));
  await after.flush();
  expect(sent).toHaveLength(1);
});

test("with two devices where the second fails once, the retry reaches only the second", async () => {
  const { ask, sent, failing, subscribe, sender, endpoint } = await setup();
  await subscribe("laptop");
  await subscribe("phone");
  await ask();
  failing.set(endpoint("phone"), 500);
  const s = sender();
  await s.flush();
  expect(sent.map((x) => x.endpoint)).toEqual([endpoint("laptop")]);
  await s.flush();
  expect(sent.map((x) => x.endpoint)).toEqual([endpoint("laptop"), endpoint("phone")]);
});

test("a French browser with no Settings choice gets French pushes", async () => {
  const { ask, sent, subscribe, sender } = await setup();
  await subscribe("phone", "fr");
  await ask();
  await sender().flush();
  expect(sent[0]!.payload.text).toBe(rendered("fr", "push.question", { agent: "Drafting", count: 1 }));
  expect(sent[0]!.payload.text).toBe("Drafting a une question pour vous.");
});

test("switching Settings to English after opting in makes the next push English", async () => {
  const { context, ask, sent, subscribe, sender } = await setup();
  await subscribe("phone", "fr");
  await context.db.update(user).set({ language: "en" }).where(eq(user.id, context.ownerId));
  await ask("approval");
  await sender().flush();
  expect(sent[0]!.payload.text).toBe("Drafting needs your decision.");
});

test("a device that opts in while items wait gets no push for them", async () => {
  const { ask, sent, subscribe, sender } = await setup();
  await ask();
  await subscribe("phone");
  const s = sender();
  await s.flush();
  expect(sent).toEqual([]);
  const later = await ask();
  await s.flush();
  expect(sent.map((x) => x.payload)).toEqual([expect.objectContaining({ itemId: later, count: 1 })]);
});

test("after signing out, that browser's subscription is gone and it gets no push", async () => {
  const { context, ask, sent, subscribe, sender, endpoint } = await setup();
  await subscribe("phone");
  await subscribe("laptop");
  await call(router.push.unsubscribe, { endpoint: endpoint("phone") }, { context });
  expect((await call(router.push.list, undefined, { context })).devices).toHaveLength(1);
  await ask();
  await sender().flush();
  expect(sent.map((x) => x.endpoint)).toEqual([endpoint("laptop")]);
});

test("a browser someone else signs in on gets their pushes from then on, never the previous person's", async () => {
  const { context, ask, sent, subscribe, sender, endpoint } = await setup();
  const bo = await personContext(context, "bo", "member");
  const askBo = async () => {
    const id = await ask();
    await context.db.update(questions).set({ ownerId: bo.ownerId, addresseeId: bo.ownerId }).where(eq(questions.id, id));
    return id;
  };
  // The owner's session ended without signing out: the browser kept its subscription.
  await subscribe("shared");
  await ask();
  await askBo();
  await subscribe("shared", "en", bo);
  await ask();
  const asked = await askBo();
  await sender().flush();
  // Only what was asked since Bo came: their own start, not the owner's.
  expect(sent).toEqual([{ endpoint: endpoint("shared"), payload: expect.objectContaining({ itemId: asked, count: 1 }) }]);
  expect((await call(router.push.list, undefined, { context })).devices).toEqual([]);
  expect((await call(router.push.list, undefined, { context: bo })).devices).toHaveLength(1);
});

test("a device removed from the list stays removed: its next refresh says so and makes no row", async () => {
  const { context, ask, sent, subscribe, sender, endpoint } = await setup();
  await subscribe("phone");
  await subscribe("laptop");
  const keys = { p256dh: "p256dh-key", auth: "auth-key" };
  const { devices } = await call(router.push.list, undefined, { context });
  const phone = await call(router.push.refresh, { endpoint: endpoint("phone"), keys, language: "en" }, { context });
  expect(phone.id).toBe(devices.at(-1)!.id);
  await call(router.push.remove, { id: phone.id! }, { context });
  expect(await call(router.push.refresh, { endpoint: endpoint("phone"), keys, language: "en" }, { context })).toEqual({ id: null });
  expect((await call(router.push.list, undefined, { context })).devices.map((d) => d.id)).toEqual([devices[0]!.id]);
  await ask();
  await sender().flush();
  expect(sent.map((x) => x.endpoint)).toEqual([endpoint("laptop")]);
});

test("another person can't remove or refresh someone's device", async () => {
  const { context, subscribe, endpoint } = await setup();
  await subscribe("phone");
  const [device] = (await call(router.push.list, undefined, { context })).devices;
  const other = await personContext(context, "user_bob", "member");
  await call(router.push.remove, { id: device!.id }, { context: other });
  expect(await call(router.push.refresh, { endpoint: endpoint("phone"), keys: { p256dh: "x", auth: "y" }, language: "fr" }, { context: other })).toEqual({
    id: null,
  });
  expect((await call(router.push.list, undefined, { context })).devices).toEqual([expect.objectContaining({ id: device!.id, language: "en" })]);
});

test("three items within the window send one push with count 3, naming the newest", async () => {
  const { context, ask, sent, subscribe, sender } = await setup();
  await subscribe("phone");
  // The window opens at start and outlasts the test: the items arrive within it whatever a write takes, and its end is the flush.
  const s = sender();
  s.start();
  await ask();
  context.engine.questionChanged(context.workspaceId);
  await ask();
  context.engine.questionChanged(context.workspaceId);
  const newest = await ask("approval");
  context.engine.questionChanged(context.workspaceId);
  expect(sent).toHaveLength(0);
  await s.flush();
  expect(sent).toHaveLength(1);
  expect(sent[0]!.payload).toEqual({ text: rendered("en", "push.approval", { agent: "Drafting", count: 3 }), count: 3, itemId: newest, waiting: 3 });
  expect(sent[0]!.payload.text).toBe("Drafting needs your decision, and 3 items wait in all.");
  await s.flush();
  expect(sent).toHaveLength(1);
});

test("a 410 deletes that subscription and the others still get theirs", async () => {
  const { context, ask, sent, failing, subscribe, sender, endpoint } = await setup();
  await subscribe("old");
  await subscribe("phone");
  failing.set(endpoint("old"), 410);
  await ask();
  const s = sender();
  await s.flush();
  expect(sent.map((x) => x.endpoint)).toEqual([endpoint("phone")]);
  expect((await context.db.select({ endpoint: pushSubscriptions.endpoint }).from(pushSubscriptions)).map((r) => r.endpoint)).toEqual([endpoint("phone")]);
  await ask();
  await s.flush();
  expect(sent.map((x) => x.endpoint)).toEqual([endpoint("phone"), endpoint("phone")]);
});

test("no subscription, no error and nothing sent", async () => {
  const { ask, send, sender } = await setup();
  await ask();
  await expect(sender().flush()).resolves.toBeUndefined();
  expect(send).not.toHaveBeenCalled();
});

test("telemetry counts each push by outcome, without its text", async () => {
  const { captureTelemetry } = await import("../telemetry/testing.ts");
  const telemetry = await captureTelemetry();
  onTestFinished(() => telemetry.stop());
  const { ask, failing, subscribe, sender, endpoint } = await setup();
  await subscribe("phone");
  await subscribe("old");
  failing.set(endpoint("old"), 404);
  await ask();
  await sender().flush();
  const pushes = (await telemetry.metrics()).filter((m) => m.name === "dispand.push.sent").map((m) => m.attributes["dispand.result"]);
  expect(pushes.sort()).toEqual(["gone", "sent"]);
  expect(await telemetry.all()).not.toContain("Drafting");
});

test("a push is posted encrypted through the given fetch, and a refusal carries the push service's status", async () => {
  const { createECDH, randomBytes } = await import("node:crypto");
  const { generateVAPIDKeys } = await import("web-push");
  const { pushVia } = await import("./sender.ts");
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const subscription = {
    endpoint: "https://push.example.com/phone",
    keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") },
  };
  const options = { vapidDetails: { subject: "mailto:push@example.com", ...generateVAPIDKeys() } };
  const posted: [string, RequestInit][] = [];
  let status = 201;
  const send = pushVia((async (url: string, init: RequestInit) => {
    posted.push([url, init]);
    return new Response(null, { status });
  }) as typeof fetch);
  await send(subscription, JSON.stringify({ text: SECRET, count: 1, itemId: "q_1" }), options);
  const [url, init] = posted[0]!;
  expect([url, init.method, init.redirect]).toEqual(["https://push.example.com/phone", "POST", "manual"]);
  expect(Object.fromEntries(init.headers as [string, string][])).toMatchObject({ "Content-Encoding": "aes128gcm", TTL: "2419200" });
  expect(Buffer.from(init.body as Uint8Array).toString()).not.toContain("Ship");
  status = 410;
  await expect(send(subscription, "{}", options)).rejects.toMatchObject({ name: "WebPushError", statusCode: 410 });
});

test("a device that keeps failing is tried twice as late each time, up to an hour", async () => {
  const { retryDelay } = await import("./sender.ts");
  expect([1, 2, 3, 4].map((n) => retryDelay(n))).toEqual([60_000, 120_000, 240_000, 480_000]);
  expect(retryDelay(20)).toBe(3_600_000);
});

/** A member of the workspace (not an owner), with a device, and a question asked to them. */
async function member(s: Awaited<ReturnType<typeof setup>>) {
  const { context } = s;
  const userId = "user_member";
  await context.db.insert(user).values({ id: userId, name: "Bo", email: "bo@example.com" });
  await context.db.insert(organizationMembers).values({ organizationId: context.organizationId, userId, role: "member" });
  await context.db.insert(workspaceMembers).values({ workspaceId: context.workspaceId, userId, role: "member" });
  await tick();
  const endpoint = s.endpoint("member-phone");
  await context.db.insert(pushSubscriptions).values({
    id: "push_member",
    ownerId: userId,
    endpoint,
    keys: context.secrets.seal(JSON.stringify({ p256dh: "k", auth: "a" }), subscriptionKeysAad(endpoint)),
    label: "Phone",
    language: "en",
  });
  const ask = async () => {
    const id = await s.ask();
    await context.db.update(questions).set({ ownerId: userId, addresseeId: userId }).where(eq(questions.id, id));
    return id;
  };
  return { userId, endpoint, ask };
}

test("pushTargets lists each workspace's recipients with an item waiting, never an idle workspace", async () => {
  const s = await setup();
  await s.context.db.insert(workspaces).values({ id: "ws_b", organizationId: s.context.organizationId });
  const m = await member(s);
  expect(await pushTargets(s.context.db)).toEqual([]);
  await m.ask();
  expect(await pushTargets(s.context.db)).toEqual([{ organizationId: s.context.organizationId, workspaceId: s.context.workspaceId, userId: m.userId }]);
});

test("a member gets pushes; once removed from the workspace, no push and no retry", async () => {
  const s = await setup();
  const m = await member(s);
  const sender = s.sender();
  await m.ask();
  await sender.flush();
  expect(s.sent.map((p) => p.endpoint)).toEqual([m.endpoint]);
  await s.context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, m.userId));
  await m.ask();
  await sender.flush();
  expect(s.send).toHaveBeenCalledTimes(1);
  expect((sender as unknown as { timer?: unknown }).timer).toBeUndefined();
});

test("a member who becomes a reader gets no push for what still waits for them", async () => {
  const s = await setup();
  const m = await member(s);
  await m.ask();
  await s.context.db.update(workspaceMembers).set({ role: "reader" }).where(eq(workspaceMembers.userId, m.userId));
  await s.sender().flush();
  expect(s.send).not.toHaveBeenCalled();
});

test("a flush woken inside a workspace's scope runs under SYSTEM", { tags: ["pglite-only"] }, async () => {
  const s = await setup();
  await s.subscribe("phone");
  await s.ask();
  const recorder = await recordScopes(s.context.db);
  const sender = new PushSender(recorder.db, s.context.engine, s.context.secrets, { subject: "mailto:push@example.com", send: s.send, windowMs: 1 });
  onTestFinished(() => sender.stop());
  await inScope({ workspaceId: "ws_elsewhere" }, () => sender.wake(1));
  await vi.waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
  await sender.stop();
  expect(new Set(recorder.statements.map((st) => st.scope))).toEqual(new Set([SYSTEM]));
});

test("on an install with a second workspace, signing out still deletes that browser's subscription, and it gets no push", async () => {
  const { context, ask, subscribe, sender, send, endpoint } = await setup();
  await subscribe("phone");
  await context.db.insert(workspaces).values({ id: "ws_b", organizationId: context.organizationId });
  await call(router.push.unsubscribe, { endpoint: endpoint("phone") }, { context });
  await ask();
  await sender().flush();
  expect(send).not.toHaveBeenCalled();
});

test("a push's badge counts every item waiting in that workspace, those pushed before too, never one answered", async () => {
  const { context, ask, sent, subscribe, sender } = await setup();
  await subscribe("phone");
  const first = await ask();
  await sender().flush();
  await ask("approval");
  await sender().flush();
  expect(sent.map((x) => [x.payload.count, x.payload.waiting])).toEqual([
    [1, 1],
    [1, 2],
  ]);
  await context.db.update(questions).set({ status: "answered" }).where(eq(questions.id, first));
  await ask();
  await sender().flush();
  expect(sent[2]!.payload.waiting).toBe(2);
});

test("a Job of theirs that failed sends one push naming its agent, never its error, and the Inbox item's run", async () => {
  const { failed, sent, subscribe, sender, endpoint } = await setup();
  await subscribe("phone");
  const id = await failed();
  const s = sender();
  await s.flush();
  expect(sent).toEqual([
    { endpoint: endpoint("phone"), payload: { text: "A Job of Drafting failed.", count: 1, itemId: id, waiting: 1, tag: "dispand-failed" } },
  ]);
  expect(JSON.stringify(sent)).not.toContain("Ship");
  await s.flush();
  expect(sent).toHaveLength(1);
});

test("a schedule's failures push once until the person acknowledges them, then its next failure pushes again", async () => {
  const { context, failed, schedule, sent, subscribe, sender } = await setup();
  await subscribe("phone");
  const source = await schedule();
  const s = sender();
  await failed(source);
  await s.flush();
  const second = await failed(source);
  await s.flush();
  expect(sent).toHaveLength(1);
  await call(router.runs.acknowledge, { runId: second, earlier: true }, { context });
  const third = await failed(source);
  await s.flush();
  expect(sent.map((x) => x.payload.itemId)).toEqual([expect.any(String), third]);
});

test("a failure goes only to its Job's person, never one stopped, nor one that ended before the device was allowed", async () => {
  const s = await setup();
  await s.failed();
  await s.subscribe("phone");
  const m = await member(s);
  await s.failed({ ownerId: m.userId });
  await s.failed({ error: STOPPED });
  await s.sender().flush();
  expect(s.sent.map((x) => x.endpoint)).toEqual([m.endpoint]);
});

test("Your profile's switches: off for failures or for what waits stops that push; off for devices stops both", async () => {
  const { context, ask, failed, sent, subscribe, sender } = await setup();
  expect(await call(router.notifications.get, undefined, { context })).toEqual({
    waiting: true,
    jobFailed: true,
    note: false,
    push: true,
    email: false,
    summaryHour: null,
    summaryTimeZone: null,
    mail: "noMail",
    address: "ada@example.com",
  });
  await subscribe("phone");
  await call(router.notifications.update, { jobFailed: false }, { context });
  await failed();
  await ask();
  await sender().flush();
  expect(sent.map((x) => x.payload.text)).toEqual(["Drafting has a question for you."]);
  await call(router.notifications.update, { jobFailed: true, waiting: false }, { context });
  await ask();
  await sender().flush();
  expect(sent.map((x) => x.payload.text)).toEqual(["Drafting has a question for you.", "A Job of Drafting failed."]);
  expect(await call(router.notifications.update, { waiting: true, push: false }, { context })).toEqual({
    waiting: true,
    jobFailed: true,
    note: false,
    push: false,
    email: false,
    summaryHour: null,
    summaryTimeZone: null,
  });
  await failed();
  await ask();
  await sender().flush();
  expect(sent).toHaveLength(2);
});

test("a failure wakes the sender, as its person's streams are told, with no question changing", async () => {
  const { context, failed, sent, subscribe, sender } = await setup();
  await subscribe("phone");
  sender(10).start();
  await tick();
  const id = await failed();
  context.engine.attentionChanged(context.workspaceId, context.ownerId);
  await vi.waitFor(() => expect(sent.map((x) => x.payload.itemId)).toEqual([id]));
});

test("a conversation reopened after its failure was pushed, that fails again, pushes again", async () => {
  const { context, failed, sent, subscribe, sender } = await setup();
  await subscribe("phone");
  const id = await failed();
  const s = sender();
  await s.flush();
  // Reopened, then failed again later: the same run, a later end.
  await tick();
  await context.db.update(runs).set({ finishedAt: new Date() }).where(eq(runs.id, id));
  await s.flush();
  expect(sent.map((x) => x.payload.itemId)).toEqual([id, id]);
});

/** A sender that mails too, and what it mailed. */
function mailing(s: Awaited<ReturnType<typeof setup>>) {
  const mails: { to: string; subject: string; text: string }[] = [];
  const sender = new PushSender(s.context.db, s.context.engine, s.context.secrets, {
    subject: "mailto:push@example.com",
    send: s.send,
    email: { send: async (mail) => void mails.push(mail), appUrl: "https://dispand.example.com" },
  });
  onTestFinished(() => sender.stop());
  return { mails, sender, verify: () => s.context.db.update(user).set({ emailVerified: true }).where(eq(user.id, s.context.ownerId)) };
}

test("e-mail is off by default, can't be turned on unverified or where the install sends none, and the mail tells no content", async () => {
  const s = await setup();
  const { mails, sender, verify } = mailing(s);
  const asOwner = { ...s.context, noticeEmail: async () => {} };
  expect(await call(router.notifications.get, undefined, { context: s.context })).toMatchObject({ email: false, mail: "noMail" });
  expect(await call(router.notifications.get, undefined, { context: asOwner })).toMatchObject({ email: false, mail: "unverified" });
  await expect(call(router.notifications.update, { email: true }, { context: asOwner })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await verify();
  await expect(call(router.notifications.update, { email: true }, { context: s.context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await s.ask("approval");
  await sender.flush();
  expect(mails).toEqual([]);
  expect(await call(router.notifications.get, undefined, { context: asOwner })).toMatchObject({ mail: "ready", address: "ada@example.com" });
  await call(router.notifications.update, { email: true }, { context: asOwner });
  // Only what comes once it is on.
  await sender.flush();
  expect(mails).toEqual([]);
  await s.ask("approval");
  await s.failed();
  await sender.flush();
  expect(mails).toHaveLength(1);
  expect(mails[0]).toEqual({
    to: "ada@example.com",
    subject: "Dispand: 3 items wait for you",
    text: [
      "A Job of Drafting failed.",
      "",
      `3 items wait for you in this workspace of Dispand: https://dispand.example.com/inbox?w=${s.context.workspaceId}`,
      "",
      "You get this e-mail because e-mail notifications are on in Your profile. Turn them off there: https://dispand.example.com/profile#notifications",
      "Replies to this address aren't read.",
    ].join("\n"),
  });
  expect(JSON.stringify(mails)).not.toContain("Ship");
});

test("a note is mailed once its person turned notes on, by its agent's name, never its words, and once", async () => {
  const s = await setup();
  const { mails, sender, verify } = mailing(s);
  await verify();
  const asOwner = { ...s.context, noticeEmail: async () => {} };
  await call(router.notifications.update, { email: true, push: false }, { context: asOwner });
  await s.note("note_off");
  await sender.flush();
  expect(mails).toEqual([]);
  await call(router.notifications.update, { note: true }, { context: asOwner });
  await sender.flush();
  expect(mails).toHaveLength(1);
  expect(mails[0]!.subject).toBe("Dispand: an agent left you a note");
  expect(mails[0]!.text.split("\n").slice(0, 3)).toEqual([
    "Drafting left you a note.",
    "",
    `Read it in Dispand: https://dispand.example.com/inbox?w=${s.context.workspaceId}`,
  ]);
  expect(JSON.stringify(mails)).not.toContain("Example Street");
  await s.context.db.delete(emailSends);
  await sender.flush();
  expect(mails).toHaveLength(1);
});

test("at most one e-mail an hour: what comes meanwhile goes in the next one, once the hour is up", async () => {
  const s = await setup();
  const { mails, sender, verify } = mailing(s);
  await verify();
  await call(router.notifications.update, { email: true }, { context: { ...s.context, noticeEmail: async () => {} } });
  await s.ask();
  await sender.flush();
  await s.ask("approval");
  await sender.flush();
  expect(mails).toHaveLength(1);
  // An hour later.
  await s.context.db.update(emailSends).set({ sentAt: new Date(Date.now() - 3_600_001) });
  await sender.flush();
  expect(mails.map((m) => m.text.split("\n")[0])).toEqual(["Drafting has a question for you.", "Drafting needs your decision."]);
});

test("each workspace gets its own e-mail and its own hour: a busy one never holds another's back", async () => {
  const s = await setup();
  const { mails, sender, verify } = mailing(s);
  await verify();
  await call(router.notifications.update, { email: true }, { context: { ...s.context, noticeEmail: async () => {} } });
  const { b } = await secondWorkspace(s.context);
  const { harnessId } = await harnessIn(s.context.db, "ws_b", s.context.ownerId);
  const bee = await call(router.agents.create, { name: "Bee", harnessId, systemPrompt: "" }, { context: b });
  await s.failed();
  await s.failed({ workspaceId: "ws_b", agentId: bee.id });
  await sender.flush();
  const lines = () => mails.map((m) => `${m.text.split("\n")[0]} ${m.text.split("\n")[2]!.split(" ").at(-1)}`).sort();
  expect(lines()).toEqual([
    `A Job of Bee failed. https://dispand.example.com/inbox?w=ws_b`,
    `A Job of Drafting failed. https://dispand.example.com/inbox?w=${s.context.workspaceId}`,
  ]);
  // An hour on in the first workspace only: its new failure goes, the second's waits for its own hour.
  await s.context.db
    .update(emailSends)
    .set({ sentAt: new Date(Date.now() - 3_600_001) })
    .where(and(eq(emailSends.workspaceId, s.context.workspaceId)));
  await s.ask();
  await sender.flush();
  expect(mails).toHaveLength(3);
  expect(mails[2]!.text).toContain(`?w=${s.context.workspaceId}`);
});

test("an e-mailed trial's approval says it is a trial, as its push does", async () => {
  const s = await setup();
  const { mails, sender, verify } = mailing(s);
  await verify();
  await call(router.notifications.update, { email: true }, { context: { ...s.context, noticeEmail: async () => {} } });
  await s.context.db
    .update(runs)
    .set({ trigger: { type: "schedule", scheduledFor: "2026-12-23T09:00:00.000Z", trial: true } })
    .where(eq(runs.id, s.runId));
  await s.ask("approval");
  await sender.flush();
  expect(mails[0]!.text.split("\n")[0]).toBe(
    "Drafting's trial needs your decision. Nothing happens unless you approve, and what you approve happens for real.",
  );
});

test("an item not in the last e-mail goes in the next, however long ago it was asked", async () => {
  const s = await setup();
  const { mails, sender, verify } = mailing(s);
  await verify();
  await call(router.notifications.update, { email: true }, { context: { ...s.context, noticeEmail: async () => {} } });
  await s.context.db.update(notificationSettings).set({ emailOnAt: new Date(Date.now() - 120_000) });
  await s.ask();
  await sender.flush();
  // Committed late, or escalated to this person: asked before the e-mail, but never in one.
  const late = await s.ask("approval");
  await s.context.db
    .update(questions)
    .set({ createdAt: new Date(Date.now() - 60_000) })
    .where(eq(questions.id, late));
  await s.context.db.update(emailSends).set({ sentAt: new Date(Date.now() - 3_600_001) });
  await sender.flush();
  expect(mails.map((m) => m.text.split("\n")[0])).toEqual(["Drafting has a question for you.", "Drafting needs your decision."]);
  await s.context.db.update(emailSends).set({ sentAt: new Date(Date.now() - 3_600_001) });
  await sender.flush();
  expect(mails).toHaveLength(2);
});

test("a mail service that never answers fails the e-mail at its timeout, gives the hour back, and holds no push back", async () => {
  const s = await setup();
  await s.subscribe("phone");
  await s.context.db.update(user).set({ emailVerified: true }).where(eq(user.id, s.context.ownerId));
  await call(router.notifications.update, { email: true }, { context: { ...s.context, noticeEmail: async () => {} } });
  // Only the e-mail's timer runs at once; every other timer keeps its time.
  const real = globalThis.setTimeout;
  const timers = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation(((fn: () => void, ms?: number) => real(fn, ms === EMAIL_TIMEOUT_MS ? 0 : ms)) as typeof setTimeout);
  onTestFinished(() => timers.mockRestore());
  const mails: string[] = [];
  let hang = true;
  const sender = new PushSender(s.context.db, s.context.engine, s.context.secrets, {
    subject: "mailto:push@example.com",
    send: s.send,
    email: { send: (mail) => (hang ? new Promise<void>(() => {}) : (mails.push(mail.subject), Promise.resolve())), appUrl: "https://dispand.example.com" },
  });
  onTestFinished(() => sender.stop());
  await s.failed();
  await sender.flush();
  expect(s.sent.map((x) => x.endpoint)).toEqual([s.endpoint("phone")]);
  expect(mails).toEqual([]);
  expect(await s.context.db.select().from(emailSends)).toEqual([]);
  hang = false;
  await sender.flush();
  expect(mails).toEqual(["Dispand: something waits for you"]);
});

test("a name in an e-mail makes no link nor a line of its own", () => {
  expect(mailLabel("Drafting\nhttps://evil.example/x?a=1")).toBe("Drafting https evil example x a 1");
  expect(mailLabel("Équipe d’Ana_2 - ventes")).toBe("Équipe d’Ana_2 - ventes");
});

test("a push goes while the mail service still takes its time over an e-mail", async () => {
  const s = await setup();
  await s.subscribe("phone");
  await s.context.db.update(user).set({ emailVerified: true }).where(eq(user.id, s.context.ownerId));
  await call(router.notifications.update, { email: true }, { context: { ...s.context, noticeEmail: async () => {} } });
  let answer: (() => void) | undefined;
  const sender = new PushSender(s.context.db, s.context.engine, s.context.secrets, {
    subject: "mailto:push@example.com",
    send: s.send,
    email: { send: () => new Promise<void>((resolve) => (answer = resolve)), appUrl: "https://dispand.example.com" },
  });
  onTestFinished(() => sender.stop());
  await s.failed();
  void sender.flush();
  // The push went, and the e-mail is still being sent: it may start only after the push, on a loaded machine.
  await vi.waitFor(() => expect(s.sent.map((x) => x.endpoint)).toEqual([s.endpoint("phone")]));
  await vi.waitFor(() => expect(answer).toBeDefined());
  answer!();
  await vi.waitFor(async () => expect(await s.context.db.select().from(emailSends)).toHaveLength(1));
});

test("an e-mail that couldn't go is tried again, and a French person's e-mail is in French", async () => {
  const s = await setup();
  await s.context.db.update(user).set({ emailVerified: true, language: "fr" }).where(eq(user.id, s.context.ownerId));
  await call(router.notifications.update, { email: true }, { context: { ...s.context, noticeEmail: async () => {} } });
  const mails: string[] = [];
  let refuse = true;
  const sender = new PushSender(s.context.db, s.context.engine, s.context.secrets, {
    subject: "mailto:push@example.com",
    send: s.send,
    email: {
      send: async (mail) => {
        if (refuse) throw new Error("smtp down");
        mails.push(mail.subject);
      },
      appUrl: "https://dispand.example.com",
    },
  });
  onTestFinished(() => sender.stop());
  await s.failed();
  await sender.flush();
  expect(mails).toEqual([]);
  refuse = false;
  await sender.flush();
  expect(mails).toEqual(["Dispand : quelque chose vous attend"]);
});

test("a note pushes only once its person turned notes on: its agent's name, never its words, and once per device", async () => {
  const { context, note, sent, subscribe, sender } = await setup();
  await subscribe("phone");
  await note("note_off");
  await sender().flush();
  expect(sent).toEqual([]);
  await call(router.notifications.update, { note: true }, { context });
  await note("note_on");
  await sender().flush();
  await sender().flush();
  expect(sent.map((x) => x.payload)).toEqual([
    { text: "Drafting left you a note, and 2 new notes in all.", count: 2, itemId: "note_on", waiting: 0, tag: "dispand-note" },
  ]);
  expect(JSON.stringify(sent)).not.toContain("Example Street");
  // Read before it is pushed: not pushed.
  await note("note_read");
  await context.db.update(notes).set({ readAt: new Date() }).where(eq(notes.id, "note_read"));
  await sender().flush();
  expect(sent).toHaveLength(1);
});

test("a note, a question or a failure of a Job that used what its person may not open is never pushed to them: the sweep gives the question to who may", async () => {
  const { context, runId, ask, note, failed, sent, subscribe, sender } = await setup();
  await call(router.notifications.update, { note: true, jobFailed: true }, { context });
  await subscribe("phone");
  // The Job used Cy's private agent, which its person may not open.
  await personContext(context, "user_cy", "member");
  const [run] = await context.db.select({ agentId: runs.agentId }).from(runs).where(eq(runs.id, runId));
  await context.db.update(agents).set({ ownerId: "user_cy", access: "private" }).where(eq(agents.id, run!.agentId!));
  await context.db.insert(runLimits).values({ runId, itemType: "agent", itemId: run!.agentId! });
  await note("note_closed");
  const id = await ask();
  const failure = await failed({ agentId: run!.agentId! });
  await context.db.insert(runLimits).values({ runId: failure, itemType: "agent", itemId: run!.agentId! });
  await sender().flush();
  expect(sent).toEqual([]);
  // The sweep gives the question to who may open it all.
  await context.engine.sweepEscalations(new Date());
  expect((await context.db.select({ addresseeId: questions.addresseeId }).from(questions).where(eq(questions.id, id)))[0]!.addresseeId).toBe("user_cy");
});
