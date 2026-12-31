import { call } from "@orpc/server";
import type { ServerToRunner } from "@dispand/runner-protocol";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agentConsults, agents, type JobCause, messages, questions, runs, type RunTrigger, stepRuns, triggers, workspaceMembers } from "../db/schema.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { procedureOf } from "../platform/tools.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, recordingHub, runnerWithClis, secondWorkspace, stemOf } from "../runners/test-support.ts";
import type { WorkflowDef } from "../workflows/model.ts";

// Who reads a run, by the way it started: every one is made as the engine makes it, then asked for by each kind of
// reader through every procedure and tool that gives a run. One in no conversation is the workspace's; one of a
// conversation, its person's.

const CAUSES: Record<JobCause["kind"], true> = {
  user: true,
  schedule: true,
  event: true,
  poll: true,
  webhook: true,
  consult: true,
  stem: true,
  page: true,
  notes: true,
};
const FIRINGS: Record<RunTrigger["type"], true> = {
  manual: true,
  schedule: true,
  event: true,
  poll: true,
  webhook: true,
  consult: true,
  stem: true,
  connector: true,
  notes: true,
};

const SECRET = "Should the merger with the other firm go ahead?";

async function workspace() {
  const base = await ownerContext();
  const { runnerId } = await runnerWithClis(base);
  const harness = await call(router.harnesses.create, { name: "CLI", kind: "claude-code", runnerId, permissionMode: "default" }, { context: base });
  const sent: ServerToRunner[] = [];
  const engine = new Engine(base.db, new CliHarnessAdapter(base.db, recordingHub(sent), base.secrets), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const owner = { ...base, engine };
  const { db } = owner;
  // Ana starts everything here; Bo is a colleague, Mia a manager.
  const ana = await personContext(owner, "ana", "member");
  const bo = await personContext(owner, "bo", "member");
  const mia = await personContext(owner, "mia", "manager");
  const agentOf = async (name: string) => {
    const { id } = await call(
      router.agents.create,
      { name, harnessId: harness.id, systemPrompt: "", bundles: ["configure"], dataTables: "all" },
      { context: bo },
    );
    const trigger = async (as: typeof ana, config: object) =>
      (await call(router.triggers.create, { agentId: id, name: "Start", instructions: "Work.", config: config as never }, { context: as })).id;
    return { id, trigger, chat: await trigger(bo, { kind: "manual", placement: "chat" }), button: await trigger(bo, { kind: "manual", placement: "button" }) };
  };
  const [clerk, expert] = [await agentOf("Clerk"), await agentOf("Expert")];
  await db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, clerk.id));
  await db.insert(agentConsults).values({ agentId: clerk.id, consultedId: expert.id });
  const stem = await stemOf(ana, harness.id);
  // The review is off until someone turns it on.
  await db.update(triggers).set({ enabled: true }).where(eq(triggers.id, stem.reviewId));

  const press = async (as: typeof ana, triggerId: string) => (await call(router.jobs.start, { triggerId }, { context: as })).runId;
  const fire = (ownerId: string, agentId: string, triggerId: string | undefined, cause: JobCause, firing: RunTrigger) =>
    db.transaction((tx) => engine.createJob(tx, { ownerId, agentId, ...(triggerId ? { triggerId } : {}), cause, firing }));
  const at = "2026-12-01T09:00:00.000Z";
  const daily = { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" };
  const scheduled = async (as: typeof ana, agentId: string, triggerId: string) =>
    fire(as.ownerId, agentId, triggerId, { kind: "schedule", scheduledFor: at, depth: 0 }, { type: "schedule", scheduledFor: at });
  let seq = 0;
  /** The Job `runId` of Clerk asks Expert, as its session would: the Job the engine opens for it. */
  const consult = async (runId: string) => {
    const id = `rq_${++seq}`;
    const step = await vi.waitFor(async () => {
      // Its trigger is a step too, and never has a session.
      const [row] = await db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)));
      if (!row?.runnerId) throw new Error("not started");
      return row;
    });
    await engine.onHarnessEvent(
      step.sessionId!,
      { type: "question", questionId: id, payload: { kind: "consult", agentId: expert.id, question: SECRET } },
      { runnerId: step.runnerId!, seq },
    );
    return vi.waitFor(async () => {
      const [q] = await db.select({ consultRunId: questions.consultRunId }).from(questions).where(eq(questions.runnerQuestionId, id));
      if (!q?.consultRunId) throw new Error("no consulted Job yet");
      return q.consultRunId;
    });
  };
  const flow = async (trigger: WorkflowDef["trigger"]) => {
    const { id } = await call(router.workflows.create, { name: "Brief" }, { context: ana });
    await call(router.workflows.update, { id, name: "Brief", def: { trigger, steps: [], edges: [] } }, { context: ana });
    return id;
  };
  const startFlow = async (trigger: WorkflowDef["trigger"]) => (await call(router.runs.start, { workflowId: await flow(trigger) }, { context: ana })).runId;
  return { owner, ana, bo, mia, engine, harness, clerk, expert, stem, press, fire, at, daily, scheduled, consult, flow, startFlow };
}

type Made = Awaited<ReturnType<typeof workspace>>;

/** Every way a run of Ana's starts, with whose it is to read. */
async function starts(s: Made) {
  const { ana, clerk, stem, engine, at } = s;
  const { db } = s.owner;
  const all: { how: string; id: string; whose: "workspace" | "conversation" }[] = [];
  const add = (whose: (typeof all)[number]["whose"], how: string, id: string) => {
    all.push({ how, id, whose });
    return id;
  };
  // A conversation, and what it consults.
  const chat = add("conversation", "a chat with an agent", await s.press(ana, clerk.chat));
  add("conversation", "a Job consulted from that chat", await s.consult(chat));
  add("conversation", "a chat with Stem", await s.press(ana, stem.triggerId));
  add(
    "conversation",
    "a workflow opened by its chat",
    await s.startFlow({ type: "manual", field: { id: "n_chat", key: "chat", type: "chat", label: "Talk", agentId: clerk.id, prompt: "" } }),
  );
  // An ended chat, gone on with from its run.
  const reopened = add("conversation", "a chat reopened once ended", await s.press(ana, clerk.chat));
  await call(router.runs.stop, { runId: reopened }, { context: ana });
  await engine.sendChat(reopened, SECRET, undefined, [], true);

  // The workspace's.
  const button = add("workspace", "a button, or Run now", await s.press(ana, clerk.button));
  add("workspace", "a Job consulted from that one", await s.consult(button));
  add("workspace", "a page she has open", await s.fire("ana", clerk.id, clerk.button, { kind: "page", pageId: "page", depth: 0 }, { type: "manual" }));
  const schedule = await clerk.trigger(ana, s.daily);
  add("workspace", "an agent's schedule", await s.scheduled(ana, clerk.id, schedule));
  const changes = await clerk.trigger(ana, { kind: "primitive", tableId: "job", operations: ["finished"] });
  add(
    "workspace",
    "an event",
    await s.fire("ana", clerk.id, changes, { kind: "event", eventId: "evt", depth: 0 }, { type: "event", eventId: "evt", outputs: {} }),
  );
  add(
    "workspace",
    "an event her chat caused",
    await s.fire(
      "ana",
      clerk.id,
      changes,
      { kind: "event", eventId: "evt_chat", jobId: chat, rootJobId: chat, depth: 1 },
      { type: "event", eventId: "evt_chat", outputs: {} },
    ),
  );
  add(
    "workspace",
    "a poll",
    await s.fire(
      "ana",
      clerk.id,
      changes,
      { kind: "poll", triggerId: changes, itemId: "item", depth: 0 },
      { type: "poll", triggerId: changes, itemId: "item", toolId: "tool", action: "list", outputs: {} },
    ),
  );
  add(
    "workspace",
    "a webhook's delivery",
    await s.fire(
      "ana",
      clerk.id,
      changes,
      { kind: "webhook", triggerId: changes, itemId: "key:1", depth: 0 },
      { type: "webhook", triggerId: changes, itemId: "key:1", outputs: {} },
    ),
  );
  add("workspace", "a workflow's form", await s.startFlow({ type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } }));
  const timed = await s.flow({ type: "schedule", field: { id: "n_at", key: "at", type: "schedule", label: "Daily", cron: "0 9 * * *", timezone: "UTC" } });
  add("workspace", "a workflow's schedule", await db.transaction((tx) => engine.createRun(tx, timed, { type: "schedule", scheduledFor: at }, "ana")));
  const past = add(
    "workspace",
    "a past workflow run, ended",
    await s.startFlow({ type: "manual", field: { id: "n_past", key: "past", type: "button", label: "Go" } }),
  );
  await db
    .update(runs)
    .set({ status: "succeeded", createdAt: new Date("2026-01-01"), finishedAt: new Date("2026-01-02") })
    .where(eq(runs.id, past));

  add("workspace", "Stem's review", await s.scheduled(ana, stem.agentId, stem.reviewId));
  add(
    "workspace",
    "what she handed to Stem",
    await s.fire("ana", stem.agentId, undefined, { kind: "stem", pluginId: "plugin", depth: 0 }, { type: "stem", pluginId: "plugin", outputs: {} }),
  );
  add(
    "conversation",
    "a Stem conversation from an AI host",
    await s.fire("ana", stem.agentId, stem.triggerId, { kind: "user", depth: 0 }, { type: "connector", grantId: "cg_host" }),
  );
  // Release notes are read on a cloud harness only.
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", apiKey: "sk-test", model: "m", systemPrompt: "" } as never,
    { context: s.owner },
  );
  await s.owner.db.update(agents).set({ harnessId: cloud.id }).where(eq(agents.id, stem.agentId));
  add(
    "workspace",
    "a plugin's release notes Stem read",
    await s.fire(
      "ana",
      stem.agentId,
      undefined,
      { kind: "notes", pluginId: "plugin", depth: 0 },
      { type: "notes", pluginId: "plugin", readingId: "read_x", outputs: {} },
    ),
  );
  return { all, chat };
}

/** The procedures that give a run by its id, as a Job's too (`jobs.*`), and what `as` gets: whether it reads it. */
const BY_ID: [string, (id: string) => object][] = [
  ["runs.get", (runId) => ({ runId })],
  ["runs.stream", (runId) => ({ runId })],
  ["runs.access", (runId) => ({ runId })],
  ["runs.instructions", (runId) => ({ runId })],
  ["spending.job", (runId) => ({ runId })],
];
const JOB_BY_ID: [string, (id: string) => object][] = [
  ["jobs.get", (id) => ({ id })],
  ["jobs.def", (runId) => ({ runId })],
  ["jobs.consults", (runId) => ({ runId })],
  ["jobs.helpers", (runId) => ({ runId })],
  ["jobs.helper", (runId) => ({ runId, helperId: "hlp_x" })],
];
async function reads(path: string, input: object, as: object): Promise<boolean> {
  try {
    const out: unknown = await call(procedureOf(router, path) as never, input as never, { context: as as never });
    if (path !== "runs.stream") return true;
    const events = out as AsyncGenerator<unknown>;
    await events.next();
    await events.return(undefined);
    return true;
  } catch (err) {
    if ((err as { code?: string }).code !== "NOT_FOUND") throw err;
    return false;
  }
}

test(
  "run starts › whatever starts a run, it is read by whom its way of starting says, through every procedure and tool: the workspace's by every member and Job, a conversation's by its person",
  { timeout: 300_000 },
  async () => {
    const s = await workspace();
    const { owner, ana, bo, mia, clerk, expert, stem } = s;
    const { db, workspaceId } = owner;
    const { all, chat } = await starts(s);
    const jobOf = (ownerId: string, agentId: string, runId: string): JobIdentity => ({ runId, ownerId, workspaceId, agentId });
    const { a, b } = await secondWorkspace(owner);
    const zoe = { ...(await personContext(owner, "zoe", "member")), workspaceId: b.workspaceId };
    await db.update(workspaceMembers).set({ workspaceId: b.workspaceId }).where(eq(workspaceMembers.userId, "zoe"));
    const idOf = (how: string) => all.find((r) => r.how === how)!.id;

    /** The Jobs that read, and what each reads of Ana's conversations: those with its own agent. */
    const jobs: { name: string; job: JobIdentity; conversations: string[] }[] = [
      { name: "Bo's scheduled Job", job: jobOf("bo", expert.id, await s.scheduled(bo, expert.id, await expert.trigger(bo, s.daily))), conversations: [] },
      { name: "Bo's button Job of the same agent", job: jobOf("bo", clerk.id, await s.press(bo, clerk.button)), conversations: [] },
      { name: "Bo's chat with the same agent", job: jobOf("bo", clerk.id, await s.press(bo, clerk.chat)), conversations: [] },
      { name: "Mia's chat with the same agent", job: jobOf("mia", clerk.id, await s.press(mia, clerk.chat)), conversations: [] },
      { name: "Bo's chat with Stem", job: jobOf("bo", stem.agentId, await s.press(bo, stem.triggerId)), conversations: [] },
      {
        name: "Ana's own scheduled Job",
        job: jobOf("ana", expert.id, await s.scheduled(ana, expert.id, await expert.trigger(ana, s.daily))),
        conversations: [],
      },
      {
        name: "the Job her chat consulted",
        job: jobOf("ana", expert.id, idOf("a Job consulted from that chat")),
        conversations: [idOf("a Job consulted from that chat")],
      },
      {
        name: "Ana's other chat with the same agent",
        job: jobOf("ana", clerk.id, await s.press(ana, clerk.chat)),
        conversations: [chat, idOf("a Job consulted from that chat"), idOf("a chat reopened once ended")],
      },
      { name: "Stem's review", job: jobOf("ana", stem.agentId, idOf("Stem's review")), conversations: [] },
      {
        name: "Ana's other chat with Stem",
        job: jobOf("ana", stem.agentId, await s.press(ana, stem.triggerId)),
        // Her Stem conversations, those from an AI host too.
        conversations: [idOf("a chat with Stem"), idOf("a Stem conversation from an AI host")],
      },
    ];
    await s.engine.idle();
    // Each run says something only its readers may be told.
    const steps = await db
      .select({ id: stepRuns.id, runId: stepRuns.runId })
      .from(stepRuns)
      .where(
        inArray(
          stepRuns.runId,
          all.map((r) => r.id),
        ),
      );
    const said = new Map(all.map((r) => [r.id, `said in ${r.id}`]));
    // A run with no step (a connector conversation) has no transcript of its own: the host holds it.
    const spoken = new Set(steps.map((st) => st.runId));
    for (const { id } of all.filter((r) => spoken.has(r.id)))
      await db
        .insert(messages)
        .values({ id: `msg_${id}`, ownerId: "ana", runId: id, stepRunId: steps.find((st) => st.runId === id)!.id, role: "assistant", text: said.get(id)! });

    const rows = await db
      .select({ id: runs.id, source: runs.source, cause: runs.cause, trigger: runs.trigger })
      .from(runs)
      .where(
        inArray(
          runs.id,
          all.map((r) => r.id),
        ),
      );
    // A new way to start a Job, or to fire a run, fails here until this test says who reads it.
    expect([...new Set(rows.flatMap((r) => (r.cause ? [r.cause.kind] : [])))].sort()).toEqual(Object.keys(CAUSES).sort());
    expect([...new Set(rows.map((r) => r.trigger.type))].sort()).toEqual(Object.keys(FIRINGS).sort());
    const isJob = new Set(rows.filter((r) => r.source === "agent").map((r) => r.id));
    const isWorkflowRun = new Set(rows.filter((r) => r.source === "workflow").map((r) => r.id));

    const people = [
      { name: "Ana", as: ana, hers: true, manages: false },
      { name: "Bo", as: bo, hers: false, manages: false },
      { name: "Mia, a manager", as: mia, hers: false, manages: true },
      { name: "the owner", as: a, hers: false, manages: true },
    ];
    const listed = async (as: object, path: string) => JSON.stringify(await call(procedureOf(router, path) as never, {} as never, { context: as as never }));

    for (const { name, as, hers, manages } of people) {
      const [runList, jobList] = [await listed(as, "runs.list"), await listed(as, "jobs.list")];
      const mine = JSON.stringify(await call(router.runs.list, { mine: true }, { context: as }));
      for (const { how, id, whose } of all) {
        const may = hers || whose === "workspace";
        for (const [path, input] of [...BY_ID, ...(isJob.has(id) ? JOB_BY_ID : [])])
          expect(await reads(path, input(id), as), `${path}: ${name} reads ${how}`).toBe(may);
        expect(runList.includes(id), `runs.list: ${name} is given ${how}`).toBe(may);
        expect(mine.includes(id), `runs.list, mine: ${name} is given ${how}`).toBe(hers);
        if (isJob.has(id)) expect(jobList.includes(id), `jobs.list: ${name} is given ${how}`).toBe(may);
        // Reading gives no control of it. A person who manages the workspace stops its Jobs, but not a person's
        // conversation, what it consulted, or their workflow run (`mayStop`): the stop itself is tried in `jobs/procedures.test.ts`.
        if (!hers) {
          const stops = manages && whose === "workspace" && !isWorkflowRun.has(id);
          for (const [path, input] of [...(stops ? [] : [["runs.stop", { runId: id }] as const]), ["runs.sendChat", { runId: id, text: "And this" }] as const])
            expect(await reads(path, input, as), `${path}: ${name}, on ${how}`).toBe(false);
          if (may)
            expect(await call(router.runs.access, { runId: id }, { context: as }), `${name}, on ${how}`).toMatchObject({
              canManage: false,
              canStop: stops,
              startedBy: "ana",
            });
        }
      }
    }
    for (const { how, id } of all)
      for (const [path, input] of BY_ID) expect(await reads(path, input(id), zoe), `${path}: Zoe, elsewhere, reads ${how}`).toBe(false);

    for (const { name, job, conversations } of jobs) {
      // The same Job through the API, and through its tools.
      const as = { ...owner, ownerId: job.ownerId, headers: new Headers(), job };
      const [runList, jobList] = [await listed(as, "runs.list"), await listed(as, "jobs.list")];
      const tool = (tool: string, input: object) => callPlatformTool(owner, job, tool, input);
      // It says what started each, not what that firing gave, which may name a run its reader can't open.
      expect(runList, name).not.toMatch(/"(outputs|questionId|eventId)"/);
      const told = [jobList, JSON.stringify(await tool("jobs_list", {}))];
      for (const { how, id, whose } of all) {
        const may = whose === "workspace" || conversations.includes(id);
        for (const [path, input] of [...BY_ID, ...(isJob.has(id) ? JOB_BY_ID : [])])
          expect(await reads(path, input(id), as), `${path}: ${name} reads ${how}`).toBe(may);
        expect(runList.includes(id), `runs.list: ${name} is given ${how}`).toBe(may);
        if (!isJob.has(id)) continue;
        for (const list of told) expect(list.includes(`"id":"${id}"`), `jobs_list: ${name} is given ${how}`).toBe(may);
        const got = await tool("jobs_get", { id });
        expect(got.ok, `jobs_get: ${name} reads ${how}`).toBe(may);
        if (spoken.has(id)) expect(JSON.stringify(got).includes(said.get(id)!), `jobs_get: ${name} is told ${how}`).toBe(may);
        expect((await tool("jobs_def", { runId: id })).ok, `jobs_def: ${name} reads ${how}`).toBe(may);
      }
    }
    // What nobody did: Ana's runs are as they were, but the ones she ended herself.
    const still = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          inArray(
            runs.id,
            all.map((r) => r.id),
          ),
          eq(runs.status, "failed"),
        ),
      );
    expect(still).toEqual([]);
  },
);
