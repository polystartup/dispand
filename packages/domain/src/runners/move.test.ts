import { call } from "@orpc/server";
import { and, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, harnesses, runners, stepRuns, subscriptionEnrollments } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import type { CliHarness } from "../engine/harness.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis, secondWorkspace } from "./test-support.ts";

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
async function pinnedJob(s: Awaited<ReturnType<typeof setup>>, assistant = false) {
  const triggerId = assistant
    ? (await call(router.agents.ensureAssistant, { harnessId: s.harness.id }, { context: s.context })).triggerId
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
    expect(step?.runnerId).toBe(s.source);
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

test("runners.work › the card lists only readable work; a manager's says other work remains, with no count, and a member's says nothing of it", async () => {
  const s = await setup();
  const mia = await personContext(s.context, "mia", "manager");
  const pat = await personContext(s.context, "pat", "member");
  // The owner's Assistant chat: theirs alone to read.
  await pinnedJob(s, true);
  expect(await call(router.runners.work, { runnerId: s.source }, { context: s.context })).toMatchObject({ otherWork: false, work: [{ live: false }] });
  expect(await call(router.runners.work, { runnerId: s.source }, { context: mia })).toEqual({ work: [], otherWork: true });
  expect(await call(router.runners.work, { runnerId: s.source }, { context: pat })).toEqual({ work: [] });
  // Moved, the chat's session stays pinned where it ran, and the card still says so.
  await call(router.runners.move, { runnerId: s.source, targetId: s.target }, { context: s.context });
  expect(await call(router.runners.work, { runnerId: s.source }, { context: mia })).toEqual({ work: [], otherWork: true });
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
