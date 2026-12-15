import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { runners, stepRuns, subscriptionEnrollments } from "../db/schema.ts";
import { storedSentence } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { Engine } from "./engine.ts";
import { JOB_STEP } from "./job-def.ts";
import { cliProblem } from "./problems.ts";
import { FakeAdapter } from "./test-support.ts";

// A container runner (`clis.sandboxed`) signs its workers in to no CLI: every run there but a
// subscriber's own hand-started Job needs the runner's model key, which the problem names.

type Clis = (typeof runners.$inferSelect)["clis"];
const BARE: Clis = { claude: "2.1.248", codex: { version: "0.166.0", signedIn: false } };
const CONTAINER: Clis = { ...BARE, sandboxed: true };

async function setup(kind: "claude-code" | "codex") {
  const context = await ownerContext();
  const mia = await personContext(context, "mia", "member");
  const { runnerId } = await runnerWithClis(context, "Container");
  const clis = (value: Clis) => context.db.update(runners).set({ clis: value }).where(eq(runners.id, runnerId));
  await clis(CONTAINER);
  const harness = asCli(await call(router.harnesses.create, { name: kind, runnerId, kind, permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "Be brief." }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Sort the mail.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  /** A Job its owner started by hand, or a schedule's; its step once it went as far as it could. */
  const job = async (ownerId: string, scheduled = false) => {
    const firing = scheduled ? { type: "schedule" as const, scheduledFor: "2026-11-11T09:00:00.000Z" } : { type: "manual" as const };
    const cause = scheduled ? { kind: "schedule" as const, scheduledFor: firing.scheduledFor!, depth: 0 } : { kind: "user" as const, depth: 0 };
    const runId = await context.db.transaction((tx) => engine.createJob(tx, { ownerId, agentId: agent.id, triggerId: trigger.id, cause, firing }));
    await engine.continueRun(runId);
    const [step] = await context.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)));
    return { step: step!, start: adapter.starts.find((s) => s.start.runKey.startsWith(`${runId}-`)) };
  };
  const enroll = () =>
    context.db
      .insert(subscriptionEnrollments)
      .values({ id: "enr_1", workspaceId: context.workspaceId, runnerId, userId: "mia", harness: kind, identity: `sha256:${"a".repeat(64)}` });
  return { context, mia, clis, job, enroll };
}

test.each([
  ["claude-code", "anthropic"],
  ["codex", "openai"],
] as const)(
  "a container runner with no key for the %s harness's provider is a problem naming model-key, except for its subscriber's own hand-started Job",
  async (kind, provider) => {
    const { context, clis, job, enroll } = await setup(kind);
    const command = `dispand-runner model-key ${provider}`;
    // Nobody's subscription there: every run needs the key, a hand-started one too.
    for (const { step, start } of [await job(context.ownerId), await job("mia", true)]) {
      expect(start).toBeUndefined();
      expect(step.status).toBe("failed");
      expect(storedSentence(step.error!)).toContain(command);
      expect(step.error).toContain("engine.fail.modelKeyMissing");
    }
    // Her enrolled subscription serves her own hand-started Job, and only that.
    await enroll();
    const own = await job("mia");
    expect(own.start?.grant).toMatchObject({ enrollmentId: "enr_1" });
    for (const { step, start } of [await job(context.ownerId), await job("mia", true)]) {
      expect(start).toBeUndefined();
      expect(storedSentence(step.error!)).toContain(command);
      expect(step.error).toContain("engine.fail.personalOnly");
    }
    // With the key, the others run on it.
    await clis({ ...CONTAINER, modelKeys: [provider] });
    const keyed = await job(context.ownerId);
    expect(keyed.start).toMatchObject({ grant: undefined });
    expect(keyed.step).toMatchObject({ status: "running", placement: { kind: "workspace" } });
  },
);

test("Codex on a container runner is told about model-key, not codex login", () => {
  const runner = { name: "Container", clis: CONTAINER, lastSeenAt: new Date() };
  expect(storedSentence(cliProblem("codex", runner)!)).toContain("dispand-runner model-key openai");
  expect(cliProblem("codex", runner)).not.toContain("codexSignIn");
  // Without a sandbox, it is still the machine's own Codex login, as before.
  expect(cliProblem("codex", { ...runner, clis: BARE })).toContain("engine.fail.codexSignIn");
  expect(cliProblem("claude-code", { ...runner, clis: BARE })).toBeNull();
  // A runner that never reported is judged once it does.
  expect(cliProblem("codex", { ...runner, lastSeenAt: null })).toBeNull();
});

test.each([
  ["claude-code", { claude: "2.1.9" }, "Claude Code on Desk is too old"],
  ["codex", { codex: { version: "0.99.0", signedIn: false } }, "Codex on Desk is too old"],
])("a %s older than sessions run on is a problem that says to update it", (kind, clis, words) => {
  expect(storedSentence(cliProblem(kind, { name: "Desk", clis, lastSeenAt: new Date() })!)).toContain(words);
});
