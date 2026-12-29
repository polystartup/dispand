import { call } from "@orpc/server";
import { STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { type JobProof, questions, runners, runs, stepRuns } from "../db/schema.ts";
import { addProof } from "../jobs/proof.ts";
import { callPlatformTool } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { asCli, launchedStep, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { PassesCheck } from "../triggers/model.ts";
import { CHECK_MOVED, CHECK_NOT_PUBLISHED, CHECK_STACK, checkTarget } from "./check-branch.ts";
import { TRIES_OPTIONS } from "./check-tries.ts";
import { Engine } from "./engine.ts";
import { CHECK_NOW_REFUSALS } from "./runner-check.ts";
import { FakeAdapter } from "./test-support.ts";
import { HISTORY } from "../archive/history.ts";
import { proofOf } from "../imports/values.ts";
import { removeRunContent } from "../retention/runs.ts";

/** `item` without `keys`, as the export leaves out what the archive names otherwise. */
const without = (item: object, ...keys: string[]) => Object.fromEntries(Object.entries(item).filter(([k]) => !keys.includes(k)));
/** An archived check's correction loop, none run. */
const LOOP = { corrected: false, retried: false, more: 0, askingId: null, decided: null, early: false, expected: null };

const passes = { command: "pnpm test", repository: "https://github.com/Acme/Shop", published: true as const, minutes: 20, tries: 2 };
const at = (s: number) => new Date(Date.UTC(2026, 11, 29, 12, 0, s)).toISOString();
const published = (branch: string, sha: string, when: string, more: Partial<Extract<JobProof, { kind: "published" }>> = {}): JobProof => ({
  ...{ kind: "published", repository: "acme/shop", branch, sha, confirmed: true, at: when },
  ...more,
});

test("a check of the branch the Job publishes takes the Job's last publish of its repository: never a stack, an imported or another repository's", () => {
  const check = PassesCheck.parse(passes);
  const none = { refused: CHECK_NOT_PUBLISHED };
  expect(checkTarget(check, null)).toEqual(none);
  expect(checkTarget(check, [published("fix/a", "a".repeat(40), at(1), { repository: "acme/other" })])).toEqual(none);
  expect(checkTarget(check, [published("fix/a", "a".repeat(40), at(1), { imported: true })])).toEqual(none);
  // A stack lands at one time: no one branch of it stands for the others. A later publish of one branch is checked.
  const stack = [published("base", "1".repeat(40), at(1)), published("top", "2".repeat(40), at(1))];
  expect(checkTarget(check, stack)).toEqual({ refused: CHECK_STACK });
  expect(checkTarget(check, [...stack, published("fix/b", "3".repeat(40), at(5))])).toEqual({ branch: "fix/b", sha: "3".repeat(40) });
  // A fixed branch is its own, at whatever its tip is.
  expect(checkTarget(PassesCheck.parse({ ...passes, published: undefined, branch: "main" }), null)).toEqual({ branch: "main", sha: null });
});

test("a check names a branch, or the branch the Job publishes: never both, never neither", () => {
  const { published: _, ...rest } = passes;
  expect(PassesCheck.safeParse(passes).success).toBe(true);
  expect(PassesCheck.safeParse({ ...rest, branch: "main" }).success).toBe(true);
  expect(PassesCheck.safeParse({ ...passes, branch: "main" }).success).toBe(false);
  expect(PassesCheck.safeParse(rest).success).toBe(false);
  expect(PassesCheck.safeParse({ ...passes, published: false }).success).toBe(false);
});

async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  await context.db.update(runners).set({ protocolVersion: STEERED_START_PROTOCOL }).where(eq(runners.id, runnerId));
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: [] }, { context });
  const adapter = new FakeAdapter(["runCheck", "stopCheck"]);
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const go = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" }, doneWhen: { passes } },
    { context },
  );
  let seq = 0;
  const runOf = async (runId: string) => (await context.db.select().from(runs).where(eq(runs.id, runId)))[0]!;
  const start = async () => (await call(router.jobs.start, { triggerId: go.id }, { context })).runId;
  const end = async (runId: string) => {
    await engine.onHarnessEvent((await launchedStep(context.db, runId)).sessionId, { type: "result", text: "Done." }, { runnerId, seq: ++seq });
    await vi.waitFor(async () => expect((await runOf(runId)).status).not.toBe("running"));
  };
  const publish = (runId: string, items: JobProof[]) => context.db.transaction((tx) => addProof(tx, runId, items));
  const asked = async (runId: string) =>
    (
      await context.db
        .select()
        .from(questions)
        .where(and(eq(questions.runId, runId), eq(questions.status, "pending")))
    )[0]!;
  return { context, runnerId, clerk, adapter, engine, go, runOf, start, end, publish, asked };
}

test("a Job that published no branch has nothing to check; one checked on the commit it published passes; a branch moved since checks nothing", async () => {
  const s = await setup();
  expect(s.go.doneWhen).toEqual({ passes });

  // Nothing published: no check is sent, and its person decides, without running it again (an ended Job publishes nothing more).
  const none = await s.start();
  await s.end(none);
  expect(s.adapter.checks).toEqual([]);
  expect(await s.runOf(none)).toMatchObject({ status: "waiting", proof: [{ kind: "check", branch: "", error: CHECK_NOT_PUBLISHED, passed: null }] });
  // Its check names no branch: a workspace archive takes it, and an import keeps it as it was.
  const [archived] = HISTORY.jobs.out.shape.proof.parse([
    { ...without((await s.runOf(none)).proof![0]!, "asking", "requestId"), runnerId: null, exitCode: null, timedOut: false, output: null, ...LOOP },
  ])!;
  expect(proofOf([archived!], false)).toMatchObject([{ kind: "check", branch: "", error: CHECK_NOT_PUBLISHED }]);
  const options = (await s.asked(none)).payload as { questions: { options: { label: string }[] }[] };
  expect(options.questions[0]!.options.map((o) => o.label)).toEqual([TRIES_OPTIONS.accepted, TRIES_OPTIONS.failed]);

  // Published: the runner checks that branch, and its commit is the one the Job published.
  const good = await s.start();
  await s.publish(good, [published("fix/login", "a".repeat(40), new Date().toISOString())]);
  await s.end(good);
  expect(s.adapter.checks.at(-1)![1]).toMatchObject({ type: "check.run", repository: passes.repository, branch: "fix/login" });
  // The commit it must find there is kept with the check as it is sent.
  expect((await s.runOf(good)).proof!.at(-1)).toMatchObject({ kind: "check", expected: "a".repeat(40) });
  expect(await s.runOf(good)).toMatchObject({ status: "succeeded", proof: [{ kind: "published" }, { kind: "check", branch: "fix/login", passed: true }] });
  // Moved to another workspace, it keeps the commit it had to find, so its branch goes there with its content too.
  const [checked] = HISTORY.jobs.out.shape.proof.parse([
    {
      ...without((await s.runOf(good)).proof!.at(-1)!, "requestId"),
      runnerId: null,
      exitCode: 0,
      timedOut: false,
      error: null,
      output: null,
      ...LOOP,
      expected: "a".repeat(40),
    },
  ])!;
  expect(proofOf([checked!], false)).toMatchObject([{ kind: "check", branch: "fix/login", expected: "a".repeat(40) }]);
  // Its content removed there already, it comes without the branch.
  expect(proofOf([checked!], true)).toMatchObject([{ kind: "check", branch: "", expected: "a".repeat(40) }]);
  // Past its content period, the branch its agent chose goes from its check as from its publication; the commit stays.
  expect(await removeRunContent(s.context.db, good, new Date(Date.now() + 400 * 86_400_000))).toBe(true);
  expect((await s.runOf(good)).proof).toMatchObject([{ kind: "check", branch: "", expected: "a".repeat(40), sha: "a".repeat(40), passed: true }]);

  // The runner found another commit there: what ran proves nothing, uses no try, and its output isn't kept.
  const moved = await s.start();
  await s.publish(moved, [published("fix/login", "b".repeat(40), new Date().toISOString())]);
  await s.end(moved);
  expect(await s.runOf(moved)).toMatchObject({
    status: "waiting",
    proof: [{ kind: "published" }, { kind: "check", sha: "a".repeat(40), passed: null, error: CHECK_MOVED }],
  });
  expect(((await s.runOf(moved)).proof!.at(-1) as { output?: string }).output).toBeUndefined();

  // A stack published together: no check is sent, no try is used, and its person decides.
  const sent = s.adapter.checks.length;
  const stacked = await s.start();
  const when = new Date().toISOString();
  await s.publish(stacked, [published("base", "1".repeat(40), when), published("top", "2".repeat(40), when)]);
  await s.end(stacked);
  expect(s.adapter.checks.length).toBe(sent);
  expect(await s.runOf(stacked)).toMatchObject({ status: "waiting", proof: [{}, {}, { kind: "check", error: CHECK_STACK, passed: null }] });
});

test("a failed check of the branch the Job publishes tells its agent to publish its fix; check_now waits for a publish", async () => {
  const s = await setup();
  const runId = await s.start();
  const { id: stepId, sessionId } = await launchedStep(s.context.db, runId);
  await s.context.db.update(stepRuns).set({ startDeliveredAt: new Date() }).where(eq(stepRuns.id, stepId));
  const checkNow = () =>
    callPlatformTool(
      { ...s.context, engine: s.engine },
      { runId, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.clerk.id },
      "check_now",
      {},
    );
  expect(await checkNow()).toEqual({ ok: false, error: CHECK_NOW_REFUSALS.notPublished });
  const together = new Date(Date.now() - 1000).toISOString();
  await s.publish(runId, [published("base", "1".repeat(40), together), published("top", "2".repeat(40), together)]);
  expect(await checkNow()).toEqual({ ok: false, error: CHECK_NOW_REFUSALS.stack });

  await s.publish(runId, [published("fix/login", "c".repeat(40), new Date().toISOString())]);
  s.adapter.checkReply = async () => ({ sha: "c".repeat(40), exitCode: 1, durationMs: 1 });
  await s.engine.onHarnessEvent(sessionId, { type: "cli-session", cliSessionId: "cli_1" }, { runnerId: s.runnerId, seq: 900 });
  const before = s.adapter.starts.length;
  await s.engine.onHarnessEvent(sessionId, { type: "result", text: "Done." }, { runnerId: s.runnerId, seq: 901 });
  await vi.waitFor(async () =>
    expect((await s.runOf(runId)).proof).toMatchObject([{}, {}, { kind: "published" }, { kind: "check", passed: false, corrected: true }]),
  );
  await s.engine.onHarnessEvent(sessionId, { type: "session-ended" }, { runnerId: s.runnerId, seq: 902 });
  await vi.waitFor(() => expect(s.adapter.starts.length).toBe(before + 1));
  expect(s.adapter.starts.at(-1)!.start.prompt).toContain("Fix it, push to fix/login, publish it with publish_branch, and finish again. Try 2 of 2.");
});

test("only a manager sets the check of the branch the Job publishes", async () => {
  const s = await setup();
  // Only a GitHub repository's owner/name has publications to check; another keeps its named branch.
  const save = (repository: string) => call(router.triggers.update, { id: s.go.id, doneWhen: { passes: { ...passes, repository } } }, { context: s.context });
  for (const repository of ["https://gitlab.com/acme/shop", "https://github.com/acme/shop/tree/main"])
    await expect(save(repository)).rejects.toMatchObject({ data: { key: "triggers.invalid.publishedGithub" } });
  const member = await personContext(s.context, "pat", "member");
  const button = { kind: "manual" as const, placement: "button" as const };
  await expect(
    call(router.triggers.create, { agentId: s.clerk.id, name: "Mine", instructions: "Work.", config: button, doneWhen: { passes } }, { context: member }),
  ).rejects.toMatchObject({ data: { key: "triggers.invalid.doneWhenByJob" } });
  // A Job may keep it as it is, never turn it into a fixed branch.
  const runId = await s.start();
  const asJob = { ...s.context, job: { runId, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.clerk.id } };
  const { published: _, ...rest } = passes;
  await expect(call(router.triggers.update, { id: s.go.id, doneWhen: { passes: { ...rest, branch: "main" } } }, { context: asJob })).rejects.toMatchObject({
    data: { key: "triggers.invalid.doneWhenByJob" },
  });
  expect(await call(router.triggers.update, { id: s.go.id, name: "Go on" }, { context: asJob })).toMatchObject({ doneWhen: { passes } });
});
