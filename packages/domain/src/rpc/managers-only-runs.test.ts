import { call } from "@orpc/server";
import { eq, inArray } from "drizzle-orm";
import { expect, test } from "vitest";
import { artifacts, messages, questions, runs, workspaceMembers } from "../db/schema.ts";
import type { JobIdentity } from "../platform/call.ts";
import { launchedStep, ownerContext, personContext, stemOf } from "../runners/test-support.ts";
import { router } from "./router.ts";
import { type Ids, readBy, readByJob, telling } from "./test-support.ts";

// A run that used a table only managers open is a managers' record: no reader of runs, procedure or tool, tells a member or a
// Job of it. Every reader is in `rpc/test-support.ts`, whose list `conversation-readers.test.ts` keeps complete.

const SLOW = 180_000;

/** Three runs of the owner's, each with its word in all it holds: a Job in no conversation, and two conversations, one shared. */
async function setup() {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  const manager = await personContext(owner, "man", "manager");
  const member = await personContext(owner, "mem", "member");
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context: owner },
  );
  await call(router.harnesses.setLimit, { id: harness.id, maxWorking: 20 }, { context: owner });
  const agent = await call(
    router.agents.create,
    { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["configure", "data"], dataTables: "all" },
    { context: owner },
  );
  const trigger = async (placement: "chat" | "button") =>
    (
      await call(
        router.triggers.create,
        { agentId: agent.id, name: placement, instructions: "Work.", config: { kind: "manual", placement } },
        { context: owner },
      )
    ).id;
  const [chat, button] = [await trigger("chat"), await trigger("button")];
  const stem = await stemOf(owner, harness.id);
  const start = async (context: typeof owner, triggerId: string, agentId = agent.id): Promise<JobIdentity> => {
    const { runId } = await call(router.jobs.start, { triggerId }, { context });
    return { runId, ownerId: context.ownerId, workspaceId, agentId };
  };
  const said = async (word: string, triggerId: string) => {
    const job = await start(owner, triggerId);
    const of = { ownerId: owner.ownerId, runId: job.runId, stepRunId: (await launchedStep(db, job.runId)).id };
    await db.insert(messages).values({ ...of, id: `msg_${word}`, role: "user", text: `It is ${word}` });
    await db
      .insert(artifacts)
      .values({ id: `art_${word}`, runId: job.runId, stepRunId: of.stepRunId, messageId: `msg_${word}`, title: word, format: "html", code: word } as never);
    await db.insert(questions).values({
      ...{ ...of, id: `q_${word}`, addresseeId: owner.ownerId, status: "pending", placement: "notifications", kind: "approval" },
      payload: { kind: "permission", toolName: "request_approval", input: { message: word }, canAlwaysAllow: false },
    });
    return { word, job };
  };
  const [work, shared, mine] = [await said("lantern", button), await said("harbour", chat), await said("meadow", chat)];
  await call(router.runs.share, { runId: shared.job.runId, version: 0 }, { context: owner });
  const all = [work, shared, mine];
  const given: Ids = {
    agents: [agent.id, stem.agentId],
    runs: all.map((r) => r.job.runId),
    questions: all.map((r) => `q_${r.word}`),
    artifacts: all.map((r) => `art_${r.word}`),
    harnessId: harness.id,
    runnerId: "runner_none",
    triggers: [chat, button],
    words: all.map((r) => r.word),
  };
  const mark = () => db.update(runs).set({ managersOnly: true }).where(inArray(runs.id, given.runs));
  return { owner, db, manager, member, agent, button, stem, start, work, shared, mine, given, files: [] as string[], mark };
}

test(
  "managers only › no reader of runs tells a member or a Job of a managers' record; a manager reads it, and its person their own conversation",
  { timeout: SLOW },
  async () => {
    const s = await setup();
    const { work, shared, mine } = s;
    const about = (r: typeof work) => [r.word, r.job.runId];
    const open = [...about(work), ...about(shared)];
    const jobs = [await s.start(s.manager, s.button), await s.start(s.member, s.button), await s.start(s.owner, s.stem.triggerId, s.stem.agentId)];
    const byRun = (read: Map<string, string>, r: typeof work) =>
      telling(read, [r.word])
        .map((name) => name.split(" ")[0])
        .filter((name) => /^(runs.get|runs.stream|jobs.get|artifacts.get)$/.test(name!));

    // Unmarked, each is there to be found by all of them.
    const before = await readBy(s, s.member);
    for (const r of [work, shared]) expect([...new Set(byRun(before, r))].sort(), r.word).toEqual(["artifacts.get", "jobs.get", "runs.get", "runs.stream"]);
    for (const job of jobs) expect(telling(await readByJob(s, job), [work.word]), job.agentId).not.toEqual([]);

    const marked = (who: typeof s.manager) => call(router.runs.access, { runId: work.job.runId }, { context: who }).then((a) => a.managersOnly);
    expect(await marked(s.member)).toBe(false);
    await s.mark();
    expect(await marked(s.manager)).toBe(true);
    await expect(marked(s.member)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(telling(await readBy(s, s.member), [...open, ...about(mine)])).toEqual([]);
    // No Job either, one that works for a manager and Stem included: which tables a run used isn't kept.
    for (const job of jobs) expect(telling(await readByJob(s, job), [...open, ...about(mine)]), job.agentId).toEqual([]);
    // But itself.
    expect(telling(await readByJob(s, work.job), [work.word])).not.toEqual([]);
    expect(telling(await readByJob(s, work.job), about(shared))).toEqual([]);
    const managers = await readBy(s, s.manager);
    for (const r of [work, shared]) expect([...new Set(byRun(managers, r))].sort(), r.word).toEqual(["artifacts.get", "jobs.get", "runs.get", "runs.stream"]);
    expect(telling(managers, [mine.word])).toEqual([]);

    // Read live: its person, no manager any more, keeps their conversations and no other run.
    await s.db.update(runs).set({ ownerId: "man" }).where(inArray(runs.id, s.given.runs));
    await s.db.update(questions).set({ addresseeId: "man" });
    await s.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "man"));
    const former = await readBy(s, s.manager);
    expect(telling(former, about(work))).toEqual([]);
    for (const r of [shared, mine]) expect(byRun(former, r), r.word).not.toEqual([]);
  },
);

test("managers only › an open page of a run ends for a member once the run is marked", async () => {
  const s = await setup();
  const events = await call(router.runs.stream, { runId: s.work.job.runId }, { context: s.member });
  expect(JSON.stringify((await events.next()).value)).toContain(s.work.word);
  await s.mark();
  const next = events.next();
  s.owner.engine.events.publish(s.work.job.runId, { type: "changed", rows: [{ kind: "message", id: `msg_${s.work.word}` }] });
  await expect(next).rejects.toMatchObject({ code: "NOT_FOUND" });
});
