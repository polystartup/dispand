import { givePermissions, permissionsNow } from "../agents/test-support.ts";
import { call } from "@orpc/server";
import { and, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  agents,
  agentSkills,
  agentTools,
  audit,
  harnesses,
  pollItems,
  questions,
  runners,
  runs,
  skillPackages,
  skillPackageTools,
  stepRuns,
  subscriptionEnrollments,
  tools,
  triggers,
} from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import type { CliHarness } from "../engine/harness.ts";
import { FakeAdapter, agentStep } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { PERMISSIONS, teamPermissions, teams } from "../db/schema.ts";
import { ensureBuiltinTeams } from "../workspace/permissions.ts";
import { discoverUnlisted } from "../tools/store.ts";
import { harnessIn, jobStepOf, ownerContext, personContext, refusing, runnerWithClis, secondWorkspace, stemOf } from "./test-support.ts";

// A manager moves a runner's harnesses to another runner of the workspace, so the old one can be
// revoked: steps not started yet and a chat's next session follow; live sessions stay.

const claude = { name: "Claude", kind: "claude-code", permissionMode: "acceptEdits" } as const;

async function setup() {
  const context = await ownerContext();
  const { runnerId: source } = await runnerWithClis(context, "Old");
  const { runnerId: target } = await runnerWithClis(context, "New");
  const harness = await call(router.harnesses.create, { ...claude, runnerId: source }, { context });
  return { context, source, target, harness };
}

/** A Job on the source whose session start was written, never delivered (no runner is connected): it stays pinned there. */
async function pinnedJob(s: Awaited<ReturnType<typeof setup>>, assistant = false, runner = s.source) {
  const triggerId = assistant
    ? (await stemOf(s.context, s.harness.id)).triggerId
    : (
        await call(
          router.triggers.create,
          {
            agentId: (await call(router.agents.create, { name: "Writer", harnessId: s.harness.id, systemPrompt: "Be brief." }, { context: s.context })).id,
            name: "Chat",
            instructions: "Help.",
            config: { kind: "manual", placement: "chat" },
          },
          { context: s.context },
        )
      ).id;
  const runId = await s.context.engine.startJob(triggerId, s.context.ownerId);
  await vi.waitFor(async () => {
    const [step] = await s.context.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)));
    expect(step?.runnerId).toBe(runner);
  });
  return runId;
}

test("runners.move › moves every harness, and every open step without a live session, at once", async () => {
  const s = await setup();
  const codex = await call(
    router.harnesses.create,
    { name: "Codex", kind: "codex", permissionMode: "bypassPermissions", runnerId: s.source },
    { context: s.context },
  );
  const runId = await pinnedJob(s);
  // A step a former session left pending on the source: it follows its harness, freed of the source.
  const [left] = await s.context.db
    .update(stepRuns)
    .set({ status: "pending", sessionId: null, harness: null, start: null, startDeliveredAt: null })
    .where(eq(stepRuns.runId, runId))
    .returning({ id: stepRuns.id });
  const moved = await call(router.runners.move, { runnerId: s.source, targetId: s.target }, { context: s.context });
  expect(moved.harnesses.map((h) => h.name).sort()).toEqual(["Claude", "Codex"]);
  // What the target can't report, for the manager to check there.
  expect(moved).toMatchObject({ bypass: ["Codex"], codex: true });
  const rows = await s.context.db.select({ id: harnesses.id, runnerId: harnesses.runnerId }).from(harnesses);
  expect(rows.filter((h) => [s.harness.id, codex.id].includes(h.id)).map((h) => h.runnerId)).toEqual([s.target, s.target]);
  // One Audit row per harness moved: ids and names only.
  const logged = await s.context.db.select().from(audit).where(eq(audit.action, "workspace.harnessMoved"));
  expect(logged.map((r) => r.details).sort((a, b) => String(a.harnessName).localeCompare(String(b.harnessName)))).toEqual([
    { harnessName: "Claude", runnerId: s.target, runnerName: "New" },
    { harnessName: "Codex", runnerId: s.target, runnerName: "New" },
  ]);
  // Nothing is left on the source: it can be revoked. The pending step, though its row still names
  // the source, starts on its harness's runner, never failed for the revoked one.
  await call(router.runners.revoke, { runnerId: s.source }, { context: s.context });
  await s.context.engine.recover();
  await vi.waitFor(async () => {
    const [step] = await s.context.db.select({ status: stepRuns.status, runnerId: stepRuns.runnerId }).from(stepRuns).where(eq(stepRuns.id, left!.id));
    expect(step).toEqual({ status: "running", runnerId: s.target });
  });
});

test("runners.move › a container target allows bypass mode itself: the receipt asks for no opt-in there", async () => {
  const s = await setup();
  await call(router.harnesses.create, { name: "Codex", kind: "codex", permissionMode: "bypassPermissions", runnerId: s.source }, { context: s.context });
  await s.context.db
    .update(runners)
    .set({ clis: { claude: "2.1.248", codex: { version: "0.166.0", signedIn: true }, sandboxed: true, modelKeys: ["anthropic", "openai"] } })
    .where(eq(runners.id, s.target));
  const moved = await call(router.runners.move, { runnerId: s.source, targetId: s.target }, { context: s.context });
  expect(moved).toMatchObject({ bypass: [], codex: true });
});

test("runners.move › refuses a target that lacks a harness's CLI or model key, or never connected, and a source that holds an enrollment", async () => {
  const s = await setup();
  const target = (clis: object, lastSeenAt: Date | null = new Date()) => s.context.db.update(runners).set({ clis, lastSeenAt }).where(eq(runners.id, s.target));
  const refused = (data: object) =>
    expect(call(router.runners.move, { runnerId: s.source, targetId: s.target }, { context: s.context })).rejects.toMatchObject({ data });
  await target({ codex: { version: "0.166.0", signedIn: true } });
  await refused({ key: "harness.cliNotReported", values: { cli: "Claude Code" } });
  // A container runner's workers run on its model key for the CLI's provider (as a start would refuse it).
  await target({ claude: "2.1.248", sandboxed: true, modelKeys: [] });
  await refused({ key: "engine.fail.modelKeyMissing", values: { runner: "New", provider: "anthropic" } });
  await target({ claude: "2.1.248" }, null);
  await refused({ key: "runners.move.targetUnseen", values: { runner: "New" } });
  await target({ claude: "2.1.248", sandboxed: true, modelKeys: ["anthropic"] });
  await s.context.db.insert(subscriptionEnrollments).values({
    id: "enr_1",
    workspaceId: s.context.workspaceId,
    runnerId: s.source,
    userId: s.context.ownerId,
    harness: "claude-code",
    identity: "digest",
  });
  await refused({ key: "runners.move.enrolled" });
  await expect(call(router.runners.move, { runnerId: s.source, targetId: s.source }, { context: s.context })).rejects.toMatchObject({
    data: { key: "runners.move.sameRunner" },
  });
  // Nothing moved.
  expect((await s.context.db.select({ runnerId: harnesses.runnerId }).from(harnesses).where(eq(harnesses.id, s.harness.id)))[0]!.runnerId).toBe(s.source);
  expect(await s.context.db.select().from(audit).where(eq(audit.action, "workspace.harnessMoved"))).toEqual([]);
});

test("runners.move › another workspace's runner can't be the target", async () => {
  const s = await setup();
  const { b } = await secondWorkspace(s.context);
  const { runnerId: elsewhere } = await runnerWithClis(b, "Elsewhere");
  await expect(call(router.runners.move, { runnerId: s.source, targetId: elsewhere }, { context: s.context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(call(router.runners.move, { runnerId: elsewhere, targetId: s.target }, { context: s.context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

test("runners.move › a poll of another workspace that names the tool, turned off, is neither reset nor named", async () => {
  const s = await setup();
  const { trigger } = await withTool(s);
  await s.context.db.update(triggers).set({ pollCursor: null }).where(eq(triggers.id, trigger.id));
  const { a, b } = await secondWorkspace(s.context);
  const { harnessId } = await harnessIn(s.context.db, b.workspaceId, s.context.ownerId);
  const agent = await call(router.agents.create, { name: "Other", harnessId, systemPrompt: "" }, { context: b });
  const at = new Date();
  const walk = { lastPoll: "x", startedAt: "y", token: "t" };
  const { ownerId, config } = (await s.context.db.select().from(triggers).where(eq(triggers.id, trigger.id)))[0]!;
  await s.context.db.insert(triggers).values({
    id: "trigger_other",
    ownerId,
    agentId: agent.id,
    kind: "poll",
    name: "Secret mail",
    config,
    enabled: false,
    lastCheckedAt: at,
    pollCursor: walk,
  });
  const moved = await call(router.runners.move, { runnerId: s.source, targetId: s.target }, { context: a });
  expect(moved.tools.moved).toEqual([{ id: "tool_mail", name: "Local mail", polls: ["New mail"], abandoned: false }]);
  const [other] = await s.context.db.select().from(triggers).where(eq(triggers.id, "trigger_other"));
  expect(other).toMatchObject({ lastCheckedAt: at, pollCursor: walk });
});

test("runners.work › the card lists only readable work; a manager's says other work remains, with no count, and a member's says nothing of it", async () => {
  const s = await setup();
  const mia = await personContext(s.context, "mia", "manager");
  const pat = await personContext(s.context, "pat", "member");
  // The owner's Assistant chat: theirs alone to read.
  const runId = await pinnedJob(s, true);
  expect(await call(router.runners.work, { runnerId: s.source }, { context: s.context })).toMatchObject({ otherWork: false, work: [{ live: false }] });
  expect(await call(router.runners.work, { runnerId: s.source }, { context: mia })).toEqual({ tools: [], work: [], otherWork: true });
  expect(await call(router.runners.work, { runnerId: s.source }, { context: pat })).toEqual({ tools: [], work: [] });
  // Its start reached the source: moved, the chat's session stays pinned where it ran, and the card still says so.
  await s.context.db.update(stepRuns).set({ startDeliveredAt: new Date() }).where(eq(stepRuns.runId, runId));
  await call(router.runners.move, { runnerId: s.source, targetId: s.target }, { context: s.context });
  expect(await call(router.runners.work, { runnerId: s.source }, { context: mia })).toEqual({ tools: [], work: [], otherWork: true });
});

test("runners.work › a chat with any agent is its person's: to a manager, only other work remains", async () => {
  const s = await setup();
  const mia = await personContext(s.context, "mia", "manager");
  await pinnedJob(s);
  expect(await call(router.runners.work, { runnerId: s.source }, { context: s.context })).toMatchObject({ otherWork: false, work: [{ live: false }] });
  expect(await call(router.runners.work, { runnerId: s.source }, { context: mia })).toEqual({ tools: [], work: [], otherWork: true });
});

test("runners.move › a chat continued after the move starts on the target, told the conversation", async () => {
  const s = await setup();
  const adapter = new FakeAdapter();
  const engine = new Engine(s.context.db, adapter, undefined, undefined, undefined, s.context.secrets);
  onTestFinished(() => engine.stop());
  const context = { ...s.context, engine };
  const agent = await call(router.agents.create, { name: "Writer", harnessId: s.harness.id, systemPrompt: "Be brief." }, { context });
  const { id: triggerId } = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "Help.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runId = await engine.startJob(triggerId, s.context.ownerId);
  const old = adapter.starts[0]!.start.sessionId;
  let seq = 0;
  const emit = (event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(old, event, { runnerId: s.source, seq: ++seq });
  await emit({ type: "cli-session", cliSessionId: "history" });
  await emit({ type: "turn-start", turnId: "t1", interruptible: true });
  await emit({ type: "text", delta: "First answer." });
  await emit({ type: "turn-end", turnId: "t1" });
  await emit({ type: "outputs-accepted", values: {} });
  await call(router.runners.move, { runnerId: s.source, targetId: s.target }, { context });
  await engine.sendChat(runId, "Second", undefined, [], true);
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  const { harness, start } = adapter.starts[1]!;
  expect((harness as CliHarness).runnerId).toBe(s.target);
  expect(start.prompt).toContain("You answered: First answer.");
});

test("runners.move › a start the dead source never got runs on the target, keeping its slot, with the tools that moved", async () => {
  const s = await setup();
  await s.context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, s.harness.id));
  const { agent, trigger } = await withTool(s);
  // Nothing holds the tool but the session below, which never reached the source.
  await s.context.db.update(triggers).set({ pollCursor: null }).where(eq(triggers.id, trigger.id));
  // The source died: no start reaches it.
  const adapter = new FakeAdapter();
  adapter.online = false;
  const engine = new Engine(s.context.db, adapter, undefined, undefined, undefined, s.context.secrets);
  onTestFinished(() => engine.stop());
  const context = { ...s.context, engine };
  const { id: triggerId } = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Sort the mail.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const stepOf = (runId: string) => jobStepOf(s.context.db, runId);
  const first = await engine.startJob(triggerId, s.context.ownerId);
  await vi.waitFor(async () => expect(await stepOf(first)).toMatchObject({ status: "running", runnerId: s.source, working: true, startDeliveredAt: null }));
  const second = await engine.startJob(triggerId, s.context.ownerId);
  // Its one slot is the first Job's: the second queues behind it.
  await vi.waitFor(async () => expect((await stepOf(second)).queuedAt).not.toBeNull());
  const unseen = (await stepOf(first)).sessionId;
  const tokenOf = async () => (await s.context.db.select({ tokenHash: runs.tokenHash }).from(runs).where(eq(runs.id, first)))[0]!.tokenHash;
  const token = await tokenOf();
  adapter.online = true;
  const moved = await call(router.runners.move, { runnerId: s.source, targetId: s.target }, { context });
  expect(moved.tools.moved.map((t) => t.id)).toEqual(["tool_mail"]);
  // A new session, on the target, with the slot it held: started, never queued again.
  await vi.waitFor(async () => expect((await stepOf(first)).startDeliveredAt).not.toBeNull());
  const now = await stepOf(first);
  expect(now).toMatchObject({ status: "running", runnerId: s.target, working: true, queuedAt: null });
  expect(now.sessionId).not.toBe(unseen);
  // A start written just before a crash may have reached the source: its Job token there no longer works.
  expect(await tokenOf()).not.toBe(token);
  expect(adapter.starts.map((st) => (st.harness as CliHarness).runnerId)).toEqual([s.source, s.target]);
  expect((await stepOf(second)).queuedAt).not.toBeNull();
  // Nothing is pinned to the source any more: revoking it fails no Job.
  expect(await call(router.runners.work, { runnerId: s.source }, { context })).toEqual({ tools: [], work: [], otherWork: false });
});

test("runners.move › a start the source never got that waits in the harness's queue keeps its place there", async () => {
  const s = await setup();
  const runId = await pinnedJob(s);
  // Its root went on while the harness was full: it waits in the queue to start (`wake`).
  const queuedAt = new Date("2026-11-30T09:00:00.000Z");
  await s.context.db
    .update(stepRuns)
    .set({ working: false, queuedAt, queueClass: "new", pendingAction: { kind: "start" } })
    .where(eq(stepRuns.runId, runId));
  await call(router.runners.move, { runnerId: s.source, targetId: s.target }, { context: s.context });
  const step = await agentStep(s.context.db, runId);
  expect(step).toMatchObject({
    status: "pending",
    runnerId: s.target,
    sessionId: null,
    working: false,
    queuedAt,
    queueClass: "new",
    pendingAction: { kind: "start" },
  });
});

test("runners.move › moves the runner tools a revoked source was revoked with", async () => {
  const s = await setup();
  const { trigger } = await withTool(s);
  // Left by the move while its walk was under way.
  expect((await moveTo(s)).tools.left.map((t) => t.id)).toEqual(["tool_mail"]);
  await call(router.runners.revoke, { runnerId: s.source }, { context: s.context });
  await s.context.db.update(triggers).set({ pollCursor: null }).where(eq(triggers.id, trigger.id));
  expect((await moveTo(s)).tools.moved.map((t) => t.id)).toEqual(["tool_mail"]);
  expect((await s.context.db.select({ runnerId: tools.runnerId }).from(tools).where(eq(tools.id, "tool_mail")))[0]!.runnerId).toBe(s.target);
  // Never to a revoked target.
  await expect(call(router.runners.move, { runnerId: s.target, targetId: s.source }, { context: s.context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("runners.move › a tool moved to a target that is away is listed there once it connects", async () => {
  const s = await setup();
  const { trigger } = await withTool(s);
  await s.context.db.update(triggers).set({ pollCursor: null }).where(eq(triggers.id, trigger.id));
  const tool = async () => (await s.context.db.select().from(tools).where(eq(tools.id, "tool_mail")))[0]!;
  // No runner is connected: the target can't list the moved tool's actions yet.
  expect((await moveTo(s)).tools.moved.map((t) => t.id)).toEqual(["tool_mail"]);
  expect(await tool()).toMatchObject({ runnerId: s.target, actions: [], refreshedAt: null });
  const asked: string[] = [];
  // A refused organization's runner connects, but starts no tool work.
  const lift = refusing(s.context.db, s.context.organizationId, { key: "organization.refused", link: "/elsewhere" });
  s.context.hub.request = async (runnerId) => {
    asked.push(runnerId);
    throw new Error("not asked");
  };
  await discoverUnlisted(s.context.db, s.context.hub, s.context.engine, s.target);
  expect(asked).toEqual([]);
  lift();
  // It connects: once its hello is caught up, the tool is listed there. The handler doesn't wait for
  // the listing, whose reply comes through the connection's own receive loop.
  let reply!: () => void;
  const replied = new Promise<void>((resolve) => (reply = resolve));
  s.context.hub.request = async (runnerId, msg) => {
    asked.push(runnerId);
    await replied;
    return { type: "tool.discovered", requestId: msg.requestId, actions: [{ name: "list-mail", description: "Lists.", inputSchema: { type: "object" } }] };
  };
  const caughtUp = (s.context.hub as unknown as { caughtUpHandler: (runnerId: string, live: string[], connection: string) => Promise<void> }).caughtUpHandler;
  await caughtUp(s.target, [], "conn_1");
  reply();
  await vi.waitFor(async () => expect(await tool()).toMatchObject({ actions: [{ name: "list-mail" }], refreshedAt: expect.any(Date) }));
  expect(asked).toEqual([s.target]);
  // Listed, it isn't asked again at the next connection.
  await caughtUp(s.target, [], "conn_2");
  expect(asked).toEqual([s.target]);
});

/** A runner tool on the source (its server in both runners' config) that the agent of the move's harness has, with a poll on it. */
async function withTool(s: Awaited<ReturnType<typeof setup>>) {
  for (const id of [s.source, s.target])
    await s.context.db
      .update(runners)
      .set({ tools: ["mail"] })
      .where(eq(runners.id, id));
  await s.context.db.insert(tools).values({
    id: "tool_mail",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Local mail",
    kind: "runner",
    runnerId: s.source,
    runnerTool: "mail",
    actions: [{ name: "list-mail", description: "Lists.", inputSchema: { type: "object" }, readOnly: true }],
  });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: s.harness.id, systemPrompt: "", toolIds: ["tool_mail"] }, { context: s.context });
  // A Run grant and an Off choice the source's server earned.
  await givePermissions(s.context.db, agent.id, "tool_mail", { unasked: ["list-mail"], denied: ["delete"] });
  await s.context.db
    .update(tools)
    .set({ pollable: ["list-mail"] })
    .where(eq(tools.id, "tool_mail"));
  const trigger = await call(
    router.triggers.create,
    {
      agentId: agent.id,
      name: "New mail",
      instructions: "Triage.",
      config: { kind: "poll", toolId: "tool_mail", action: "list-mail", arguments: {}, itemsPath: "value", idPath: "id", interval: 300 },
    },
    { context: s.context },
  );
  // What the source's server produced: a watermark (a seen item), a deferred item and a walk under way.
  await s.context.db
    .update(triggers)
    .set({ lastCheckedAt: new Date(), pollCursor: { lastPoll: "x", startedAt: "y", token: "t" } })
    .where(eq(triggers.id, trigger.id));
  await s.context.db
    .insert(pollItems)
    .values([{ id: "item_seen", ownerId: s.context.ownerId, triggerId: trigger.id, itemId: "m1", content: "{}", firstSeen: new Date(), status: "baseline" }]);
  return { agent, trigger };
}

const moveTo = (s: Awaited<ReturnType<typeof setup>>) => call(router.runners.move, { runnerId: s.source, targetId: s.target }, { context: s.context });

test("runners.move › a moved tool's actions are discovered again, its Run grants reset while its Off choices stay, its polls start over, and the summary names them", async () => {
  const s = await setup();
  const { trigger } = await withTool(s);
  // Nothing holds it but the walk: once it ends, the tool follows its agent's harness.
  await s.context.db.update(triggers).set({ pollCursor: null }).where(eq(triggers.id, trigger.id));
  const moved = await moveTo(s);
  expect(moved.tools).toEqual({ moved: [{ id: "tool_mail", name: "Local mail", polls: ["New mail"], abandoned: false }], left: [] });
  const [tool] = await s.context.db.select().from(tools).where(eq(tools.id, "tool_mail"));
  // Discovered again on the target (offline here: none yet), under a new permission revision.
  expect(tool).toMatchObject({ runnerId: s.target, actions: [], permissionRevision: 1 });
  const [holder] = await s.context.db.select().from(agentTools);
  expect(await permissionsNow(s.context, holder!.agentId, "tool_mail")).toEqual({
    unasked: [],
    denied: ["delete"],
  });
  // None of the source's poll state crosses: the next poll is a baseline.
  expect((await s.context.db.select({ at: triggers.lastCheckedAt, cursor: triggers.pollCursor }).from(triggers).where(eq(triggers.id, trigger.id)))[0]).toEqual(
    {
      at: null,
      cursor: null,
    },
  );
  expect(await s.context.db.select().from(pollItems).where(eq(pollItems.triggerId, trigger.id))).toEqual([]);
  expect((await s.context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "tool.moved"))).map((r) => r.details)).toEqual([
    { toolName: "Local mail", runnerId: s.target, runnerName: "New" },
  ]);
});

test("runners.move › leaves a runner tool whose poll has a walk under way or a deferred item, a pending question is about, or an open poll Job uses, and moves it when run again after they end", async () => {
  const s = await setup();
  const { trigger } = await withTool(s);
  await s.context.db
    .insert(pollItems)
    .values({ id: "item_deferred", ownerId: s.context.ownerId, triggerId: trigger.id, itemId: "m2", content: "{}", firstSeen: new Date(), status: "deferred" });
  expect((await moveTo(s)).tools).toEqual({ moved: [], left: [{ id: "tool_mail", name: "Local mail", reasons: ["poll"] }] });
  // The card says so, for the delete confirmation to warn of it.
  expect((await call(router.runners.work, { runnerId: s.source }, { context: s.context })).tools).toEqual([{ id: "tool_mail", name: "Local mail" }]);
  // The harnesses moved all the same; the tool stays where its walk and its item are.
  expect((await s.context.db.select({ runnerId: tools.runnerId }).from(tools).where(eq(tools.id, "tool_mail")))[0]!.runnerId).toBe(s.source);
  // The walk ends and the item goes, but a Job its poll started is open and asked about the tool.
  await s.context.db.update(triggers).set({ pollCursor: null }).where(eq(triggers.id, trigger.id));
  await s.context.db.delete(pollItems).where(eq(pollItems.id, "item_deferred"));
  // On the target, where the harness went: what binds the tool is the Job's poll, wherever it runs.
  const runId = await pinnedJob(s, false, s.target);
  await s.context.db
    .update(runs)
    .set({ trigger: { type: "poll", triggerId: trigger.id, itemId: "m3", toolId: "tool_mail", action: "list-mail", outputs: {} } })
    .where(eq(runs.id, runId));
  const step = await agentStep(s.context.db, runId);
  await s.context.db.insert(questions).values({
    id: "q_mail",
    runId,
    stepRunId: step.id,
    sessionId: step.sessionId,
    placement: "chat",
    kind: "approval",
    payload: { question: "Allow?", toolName: "mcp__tool_mail__list-mail" } as never,
    status: "pending",
    about: { tool: "Local mail", action: "list-mail", description: "Lists.", toolId: "tool_mail" },
  });
  expect((await moveTo(s)).tools.left).toEqual([{ id: "tool_mail", name: "Local mail", reasons: ["question", "job"] }]);
  // Both end: run again, the tool follows.
  await s.context.db.update(questions).set({ status: "expired" }).where(eq(questions.id, "q_mail"));
  await s.context.db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, runId));
  expect((await moveTo(s)).tools.moved.map((t) => t.id)).toEqual(["tool_mail"]);
});

test("runners.move › leaves a runner tool a live session on the source has, and moves it when run again after that session ends", async () => {
  const s = await setup();
  const { agent, trigger } = await withTool(s);
  await s.context.db.update(triggers).set({ pollCursor: null }).where(eq(triggers.id, trigger.id));
  // The tool's own agent has a session on the source: its start reached it, so it stays there with the tool.
  const { id: chatId } = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "Help.", config: { kind: "manual", placement: "chat" } },
    { context: s.context },
  );
  const runId = await s.context.engine.startJob(chatId, s.context.ownerId);
  await vi.waitFor(async () => {
    const [step] = await s.context.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)));
    expect(step?.runnerId).toBe(s.source);
  });
  await s.context.db.update(stepRuns).set({ startDeliveredAt: new Date() }).where(eq(stepRuns.runId, runId));
  expect((await moveTo(s)).tools).toEqual({ moved: [], left: [{ id: "tool_mail", name: "Local mail", reasons: ["session"] }] });
  expect((await s.context.db.select({ runnerId: tools.runnerId }).from(tools).where(eq(tools.id, "tool_mail")))[0]!.runnerId).toBe(s.source);
  await s.context.db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, runId));
  expect((await moveTo(s)).tools.moved.map((t) => t.id)).toEqual(["tool_mail"]);
});

test("runners.move › a tool whose agents run elsewhere stays: it moves only to the runner its agents' harnesses name", async () => {
  const s = await setup();
  const { agent, trigger } = await withTool(s);
  await s.context.db.update(triggers).set({ pollCursor: null }).where(eq(triggers.id, trigger.id));
  // Its agent's harness was pointed at a third runner before the move.
  const { runnerId: third } = await runnerWithClis(s.context, "Third");
  const other = await call(router.harnesses.create, { ...claude, name: "Other", runnerId: third }, { context: s.context });
  await s.context.db.update(agents).set({ harnessId: other.id }).where(eq(agents.id, agent.id));
  expect((await moveTo(s)).tools.left).toEqual([{ id: "tool_mail", name: "Local mail", reasons: ["harnessElsewhere"] }]);
});

test("runners.move › refuses a target that doesn't report a moved tool's server, and moves nothing", async () => {
  const s = await setup();
  await withTool(s);
  await s.context.db.update(runners).set({ tools: [] }).where(eq(runners.id, s.target));
  await expect(moveTo(s)).rejects.toMatchObject({ data: { key: "tools.runnerNoServer", values: { runnerTool: "mail" } } });
  expect((await s.context.db.select({ runnerId: harnesses.runnerId }).from(harnesses).where(eq(harnesses.id, s.harness.id)))[0]!.runnerId).toBe(s.source);
});

test("runners.move › a tool a skill package gives keeps its Off choices on the new runner, never its Run grants", async () => {
  const s = await setup();
  const { agent, trigger } = await withTool(s);
  await s.context.db.update(triggers).set({ pollCursor: null }).where(eq(triggers.id, trigger.id));
  await s.context.db.insert(skillPackages).values({ id: "pkg_mail", workspaceId: s.context.workspaceId, name: "Mail desk", description: "Mail." });
  await s.context.db.insert(skillPackageTools).values({ packageId: "pkg_mail", toolId: "tool_mail" });
  await s.context.db.insert(agentSkills).values({ agentId: agent.id, packageId: "pkg_mail" });
  await s.context.db.delete(agentTools).where(eq(agentTools.agentId, agent.id));
  await givePermissions(s.context.db, agent.id, "tool_mail", { unasked: ["list-mail"], denied: ["delete"], chosen: false });
  expect(await permissionsNow(s.context, agent.id, "tool_mail")).toEqual({ unasked: ["list-mail"], denied: ["delete"] });
  await moveTo(s);
  expect(await permissionsNow(s.context, agent.id, "tool_mail")).toEqual({ unasked: [], denied: ["delete"] });
});

test("runners.move › a tool whose poll walk can't finish moves only when a manager accepts abandoning the walk and its deferred items", async () => {
  const s = await setup();
  const { trigger } = await withTool(s);
  await s.context.db
    .insert(pollItems)
    .values({ id: "item_deferred", ownerId: s.context.ownerId, triggerId: trigger.id, itemId: "m2", content: "{}", firstSeen: new Date(), status: "deferred" });
  // Its walk never ends (its source no longer answers): asked, the move leaves it.
  expect((await moveTo(s)).tools.left).toEqual([{ id: "tool_mail", name: "Local mail", reasons: ["poll"] }]);
  // Abandoning the walk moves it, dropping the walk and the waiting item, and the Audit row says so.
  const again = await call(router.runners.move, { runnerId: s.source, targetId: s.target, abandon: ["tool_mail"] }, { context: s.context });
  expect(again.tools.moved).toEqual([{ id: "tool_mail", name: "Local mail", polls: ["New mail"], abandoned: true }]);
  expect(await s.context.db.select().from(pollItems).where(eq(pollItems.triggerId, trigger.id))).toEqual([]);
  expect((await s.context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "tool.moved")))[0]!.details).toMatchObject({
    outcome: "poll-abandoned",
  });
});

test("runners.move › abandoning a walk doesn't move a tool something else still holds", async () => {
  const s = await setup();
  const { agent } = await withTool(s);
  const { runnerId: third } = await runnerWithClis(s.context, "Third");
  const other = await call(router.harnesses.create, { ...claude, name: "Other", runnerId: third }, { context: s.context });
  await s.context.db.update(agents).set({ harnessId: other.id }).where(eq(agents.id, agent.id));
  const moved = await call(router.runners.move, { runnerId: s.source, targetId: s.target, abandon: ["tool_mail"] }, { context: s.context });
  expect(moved.tools.left).toEqual([{ id: "tool_mail", name: "Local mail", reasons: ["harnessElsewhere", "poll"] }]);
});

test("runners.move › a Private target takes only its owner's own Private harnesses: a Workspace one there would serve its owner alone", async () => {
  const s = await setup();
  await s.context.db.update(runners).set({ access: "private", lastSeenAt: new Date() }).where(eq(runners.id, s.target));
  await expect(call(router.runners.move, { runnerId: s.source, targetId: s.target }, { context: s.context })).rejects.toMatchObject({
    data: { key: "harness.privateRunner" },
  });
  await s.context.db.update(harnesses).set({ access: "private" }).where(eq(harnesses.id, s.harness.id));
  await call(router.runners.move, { runnerId: s.source, targetId: s.target }, { context: s.context });
  expect(await s.context.db.select({ runnerId: harnesses.runnerId }).from(harnesses).where(eq(harnesses.id, s.harness.id))).toEqual([{ runnerId: s.target }]);
});

/** Gives the workspace's built-in Members team `permissions`. */
async function membersMay(context: Awaited<ReturnType<typeof ownerContext>>, permissions: (typeof PERMISSIONS)[number][]) {
  await ensureBuiltinTeams(context.db, context.workspaceId);
  const [members] = await context.db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.workspaceId, context.workspaceId), eq(teams.builtin, "members")));
  await context.db.insert(teamPermissions).values(permissions.map((permission) => ({ teamId: members!.id, permission })));
}

test("runners.move › a Private harness in a mode wider than Default goes to a Workspace runner only with Manage harnesses", async () => {
  const s = await setup();
  const pat = await personContext(s.context, "pat", "member");
  await membersMay(s.context, ["runners"]);
  await s.context.db.update(runners).set({ access: "private", ownerId: "pat" }).where(eq(runners.id, s.source));
  await s.context.db.update(harnesses).set({ access: "private", ownerId: "pat", permissionMode: "bypassPermissions" }).where(eq(harnesses.id, s.harness.id));
  await expect(call(router.runners.move, { runnerId: s.source, targetId: s.target }, { context: pat })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "harness.modeManagers" },
  });
  await call(router.runners.move, { runnerId: s.source, targetId: s.target }, { context: s.context });
  expect(await s.context.db.select({ runnerId: harnesses.runnerId }).from(harnesses).where(eq(harnesses.id, s.harness.id))).toEqual([{ runnerId: s.target }]);
});
