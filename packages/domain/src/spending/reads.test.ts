import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { agents, runs, spending, spendingCalls, spendingLimits, stepRuns, triggers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext } from "../runners/test-support.ts";
import { periodOf } from "./periods.ts";
import { otherLimits } from "./rows.ts";

type Owner = Awaited<ReturnType<typeof ownerContext>>;

/** A recorded call of the owner's workspace, this month: `micros` on `model`. */
const call$ = (context: Owner, id: string, micros: number, over: Partial<typeof spendingCalls.$inferInsert> = {}) => ({
  id,
  workspaceId: context.workspaceId,
  at: new Date(),
  runId: "run_gone",
  stepRunId: "step_gone",
  model: "m",
  inputTokens: 100,
  cacheReadTokens: 10,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  outputTokens: 5,
  costMicros: micros,
  ...over,
});

/** People of the owner's workspace, each a member, by id. */
async function people(owner: Owner, ...ids: string[]) {
  for (const id of ids) await personContext(owner, id, "member");
}

test("a member sees only their own Stem, and the Stem row's sum only once it covers three people besides the reader", async () => {
  const owner = await ownerContext();
  await people(owner, "mia", "max", "sam");
  const member = await personContext(owner, "lea", "member");
  // Max's Stem is gone with nothing but its calls: it stays among the Stems, by the name they kept.
  await agentsOf(owner, await harness(owner), "mia", "lea", "sam");
  await owner.db
    .insert(spendingCalls)
    .values([
      call$(owner, "c_mia", 1_000_000, { agentId: "stem_mia", agentName: "Stem" }),
      call$(owner, "c_max", 2_000_000, { agentId: "stem_max", agentName: "Stem" }),
      call$(owner, "c_lea", 4_000_000, { agentId: "stem_lea", agentName: "Stem" }),
    ]);
  const read = async (context: Owner) => (await call(router.spending.month, undefined, { context })).stem;
  // Two people besides lea: their sum would give each away.
  expect(await read(member)).toEqual({ people: 3, total: null, own: { estimatedMicros: 4_000_000, subscriptionMicros: 0 } });
  // A third person's Stem spends: the sum covers three besides lea.
  await owner.db.insert(spendingCalls).values(call$(owner, "c_sam", 8_000_000, { agentId: "stem_sam", agentName: "Stem" }));
  expect(await read(member)).toEqual({
    people: 4,
    total: { estimatedMicros: 15_000_000, subscriptionMicros: 0 },
    own: { estimatedMicros: 4_000_000, subscriptionMicros: 0 },
  });
  // The models' breakdown names no other person's Stem's model below three either.
  await owner.db.delete(spendingCalls);
  await owner.db
    .insert(spendingCalls)
    .values([
      call$(owner, "c_mia", 1_000_000, { agentId: "stem_mia", agentName: "Stem", model: "mias-pick" }),
      call$(owner, "c_lea", 4_000_000, { agentId: "stem_lea", agentName: "Stem", model: "leas-pick" }),
    ]);
  expect((await call(router.spending.month, undefined, { context: member })).byModel.map((m) => m.model)).toEqual(["leas-pick"]);
});

test("a deleted agent's spend stays, under the name the ledger kept, with its triggers", async () => {
  const owner = await ownerContext();
  await owner.db
    .insert(spendingCalls)
    .values([
      call$(owner, "c_1", 3_000_000, { agentId: "agent_gone", agentName: "Mail triage", triggerId: "trg_gone", triggerName: "New mail" }),
      call$(owner, "c_2", 1_000_000, { agentId: "agent_gone", agentName: "Mail triage" }),
      call$(owner, "c_3", 500_000, { agentId: "agent_gone", agentName: "Mail triage", planLogin: true }),
    ]);
  expect((await call(router.spending.month, undefined, { context: owner })).byAgent).toEqual([
    {
      agentId: "agent_gone",
      name: "Mail triage",
      deleted: true,
      spend: { estimatedMicros: 4_000_000, subscriptionMicros: 500_000 },
      triggers: [{ triggerId: "trg_gone", name: "New mail", deleted: true, spend: { estimatedMicros: 3_000_000, subscriptionMicros: 0 } }],
      other: { estimatedMicros: 1_000_000, subscriptionMicros: 500_000 },
    },
  ]);
});

test("models nobody priced come first, with their tokens and whether a plan login or a size estimate made them", async () => {
  const owner = await ownerContext();
  await owner.db
    .insert(spendingCalls)
    .values([
      call$(owner, "c_1", 9_000_000, { model: "priced" }),
      call$(owner, "c_2", 1_000_000, { model: "custom", priceNotSet: true }),
      call$(owner, "c_3", 2_000_000, { model: "plan", planLogin: true, estimated: true }),
    ]);
  const byModel = (await call(router.spending.month, undefined, { context: owner })).byModel;
  expect(byModel.map((m) => [m.model, m.notSet])).toEqual([
    ["custom", true],
    ["priced", false],
    ["plan", false],
  ]);
  expect(byModel[2]).toMatchObject({ planLogin: true, sizeEstimated: true, inputTokens: 110, cachedTokens: 10, outputTokens: 5 });
});

/** Agents of the owner's workspace on `harnessId`: "Writer", "Reader", and the Stems of `stems` (people's ids). */
async function agentsOf(owner: Owner, harnessId: string, ...stems: string[]) {
  const base = { workspaceId: owner.workspaceId, harnessId, systemPrompt: "" };
  await owner.db
    .insert(agents)
    .values([
      { ...base, id: "agent_writer", ownerId: owner.ownerId, name: "Writer" },
      { ...base, id: "agent_reader", ownerId: owner.ownerId, name: "Reader" },
      ...stems.map((id) => ({ ...base, id: `stem_${id}`, ownerId: id, name: "Stem", builtIn: "assistant" as const })),
    ]);
}

/** A running Job of `agentId` (`status` else), its one step marked `pendingAction`, made from `trigger` (its kept id and name). */
async function job(
  owner: Owner,
  id: string,
  agentId: string,
  pendingAction: unknown,
  { status = "running", trigger }: { status?: "running" | "succeeded"; trigger?: { id: string; name: string } } = {},
) {
  await owner.db.insert(runs).values({
    id,
    workspaceId: owner.workspaceId,
    ownerId: owner.ownerId,
    source: "agent",
    agentId,
    version: 1,
    status,
    ...(trigger ? { triggerId: trigger.id, jobTriggerId: trigger.id, jobTriggerName: trigger.name } : {}),
  });
  await owner.db.insert(stepRuns).values({ id: `${id}_step`, runId: id, nodeId: "job", status, pendingAction: pendingAction as never });
}

test("the budget rows: the workspace's, each agent's in its own period, read at use, and the reader's own Stem's only", async () => {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "member");
  await people(owner, "max");
  await agentsOf(owner, await harness(owner), "mia", "max");
  // The writer's own budget, 1 cent a day; and Mia's and Max's Stems'.
  await call(router.spending.setBudget, { scope: "agent", agentId: "agent_writer", budget: { period: "day", cents: 1 } }, { context: owner });
  for (const id of ["mia", "max"])
    await owner.db.insert(spendingLimits).values({
      id: `limit_${id}`,
      workspaceId: owner.workspaceId,
      kind: "budget",
      scope: "agent",
      agentId: `stem_${id}`,
      period: "day",
      amountCents: 500,
    });
  const now = new Date();
  const day = await periodOf(owner.db, "day", "UTC", now);
  const month = await periodOf(owner.db, "month", "UTC", now);
  await owner.db
    .insert(spendingCalls)
    .values([call$(owner, "c_key", 8_000, { agentId: "agent_writer" }), call$(owner, "c_plan", 4_000, { agentId: "agent_writer", planLogin: true })]);
  const row = { workspaceId: owner.workspaceId, periodStart: day.start, periodEnd: day.end, period: "day" as const };
  await owner.db.insert(spending).values([
    { ...row, id: "spend_month", scope: "workspace", period: null, periodStart: month.start, periodEnd: month.end, settledMicros: 12_000 },
    { ...row, id: "spend_writer", scope: "agent", agentId: "agent_writer", settledMicros: 12_000 },
    // Mia's Stem spent its $5 of the day.
    { ...row, id: "spend_mia", scope: "agent", agentId: "stem_mia", settledMicros: 5_000_000 },
  ]);
  const budgets = async (context = owner) => (await call(router.spending.month, undefined, { context })).budgets;
  const spend = { estimatedMicros: 8_000, subscriptionMicros: 4_000 };
  expect(await budgets()).toEqual([
    { scope: "workspace", period: "month", spend, limitMicros: 50_000_000, reached: false, reachedAt: null, resetsAt: month.end },
    {
      scope: "agent",
      agentId: "agent_writer",
      name: "Writer",
      period: "day",
      spend,
      limitMicros: 10_000,
      leftMicros: 0,
      reached: true,
      reachedAt: null,
      resetsAt: day.end,
    },
  ]);

  // Raised, the writer's budget isn't reached any more; what a Stem's holds is told to its person only.
  await call(router.spending.setBudget, { scope: "agent", agentId: "agent_writer", budget: { period: "day", cents: 100 } }, { context: owner });
  await job(owner, "run_max", "stem_max", { kind: "start", paused: "budget", by: { scope: "agent", id: "stem_max", period: "day" } });
  const read = await budgets();
  expect(read[1]).toMatchObject({ limitMicros: 1_000_000, leftMicros: 988_000, reached: false });
  expect(read).toHaveLength(2);
  expect(JSON.stringify(read)).not.toMatch(/mia|max/);
  expect((await budgets(mia)).map((b) => (b.scope === "agent" ? b.agentId : b.scope))).toEqual(["workspace", "stem_mia", "agent_writer"]);
});

test("a budget row is reached once its spend leaves no room for the smallest call held at it, by its own marks only", async () => {
  const owner = await ownerContext();
  await agentsOf(owner, await harness(owner));
  await call(router.spending.setBudget, { scope: "agent", agentId: "agent_writer", budget: { period: "day", cents: 1 } }, { context: owner });
  const day = await periodOf(owner.db, "day", "UTC", new Date());
  await owner.db.insert(spending).values({
    id: "spend_writer",
    workspaceId: owner.workspaceId,
    scope: "agent",
    agentId: "agent_writer",
    period: "day",
    periodStart: day.start,
    periodEnd: day.end,
    settledMicros: 5_000,
  });
  const writer = async () => (await call(router.spending.month, undefined, { context: owner })).budgets.find((b) => b.scope === "agent");
  expect(await writer()).toMatchObject({ reached: false, leftMicros: 5_000 });
  // A call held at another agent's budget isn't this one's.
  await job(owner, "run_reader", "agent_reader", { kind: "start", paused: "budget", need: 6_000, by: { scope: "agent", id: "agent_reader", period: "day" } });
  expect(await writer()).toMatchObject({ reached: false });
  await job(owner, "run_writer", "agent_writer", { kind: "start", paused: "budget", need: 6_000, by: { scope: "agent", id: "agent_writer", period: "day" } });
  expect(await writer()).toMatchObject({ reached: true, leftMicros: 5_000 });
});

test("a workflow run's held step counts under the agent its node names, only for whoever may read the run; the run has no limit per Job", async () => {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "member");
  const harnessId = await harness(owner);
  await agentsOf(owner, harnessId);
  await call(router.spending.setJobLimit, { scope: "agent", agentId: "agent_writer", cents: 100 }, { context: owner });
  await call(router.spending.setBudget, { scope: "agent", agentId: "agent_writer", budget: { period: "month", cents: 0 } }, { context: owner });
  const def = {
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId: "agent_writer", prompt: "" }],
    edges: [{ from: "n_go", to: "n_note" }],
  } as never;
  const atBudget = { kind: "start", paused: "budget", by: { scope: "agent", id: "agent_writer", period: "month" } };
  for (const [id, ownerId, pendingAction] of [
    ["run_own", owner.ownerId, { kind: "start", paused: "jobLimit" }],
    ["run_mias", "mia", { kind: "start", paused: "jobLimit" }],
    ["run_own_held", owner.ownerId, atBudget],
    ["run_mias_held", "mia", atBudget],
  ] as const) {
    await owner.db
      .insert(runs)
      .values({ id, workspaceId: owner.workspaceId, ownerId, source: "workflow", version: 1, def, status: "running", conversationId: id });
    await owner.db
      .insert(stepRuns)
      .values({ id: `${id}_step`, runId: id, nodeId: "n_note", status: "running", harnessId, pendingAction: pendingAction as never });
  }
  const counted = async (n: number) => {
    for (const context of [owner, mia]) {
      const jobLimits = (await call(router.spending.month, undefined, { context })).jobLimits;
      expect(jobLimits.find((l) => l.scope === "agent")).toMatchObject({ agentId: "agent_writer", paused: n });
      expect((await call(router.spending.agent, { agentId: "agent_writer" }, { context })).budget?.waiting).toMatchObject({ workflowRuns: n });
    }
  };
  // Opened by their chats, each person reads only their own: one paused at the writer's limit, one held at its budget.
  await counted(1);
  // Started otherwise, they are the workspace's.
  await owner.db.update(runs).set({ conversationId: null });
  await counted(2);
  expect((await call(router.spending.job, { runId: "run_own" }, { context: owner })).limitCents).toBeNull();
});

test("each limit per Job counts the Jobs paused at it now: an agent's own, else the workspace's", async () => {
  const owner = await ownerContext();
  await agentsOf(owner, await harness(owner));
  await call(router.spending.setJobLimit, { scope: "agent", agentId: "agent_writer", cents: 100 }, { context: owner });
  const atLimit = { kind: "deliver", paused: "jobLimit" };
  await job(owner, "run_writer", "agent_writer", atLimit);
  await job(owner, "run_reader", "agent_reader", atLimit);
  // Held by a budget, or ended: not at a limit per Job now.
  await job(owner, "run_budget", "agent_reader", { kind: "deliver", paused: "budget" });
  await job(owner, "run_done", "agent_reader", atLimit, { status: "succeeded" });
  expect((await call(router.spending.month, undefined, { context: owner })).jobLimits).toEqual([
    { scope: "workspace", cents: 500, paused: 1 },
    { scope: "agent", agentId: "agent_writer", name: "Writer", cents: 100, paused: 1 },
  ]);
});

/** A trigger of `agentId`: a button, or a chat. */
const triggerOf = async (owner: Owner, agentId: string, name: string, placement: "button" | "chat" = "button") =>
  (await call(router.triggers.create, { name, agentId, instructions: "Go", config: { kind: "manual", placement } }, { context: owner })).id;

test("the budget rows: each trigger's own, with its subscription use, and a deleted one's under the name it kept until its reset", async () => {
  const owner = await ownerContext();
  await people(owner, "mia");
  await agentsOf(owner, await harness(owner), "mia");
  const mail = await triggerOf(owner, "agent_writer", "Mail");
  await call(router.spending.setBudget, { scope: "trigger", triggerId: mail, budget: { period: "day", cents: 1 } }, { context: owner });
  // Another person's Stem's trigger's budget: theirs alone.
  await owner.db
    .insert(triggers)
    .values({ id: "trg_stem", agentId: "stem_mia", kind: "manual", name: "Stem chat", config: { kind: "manual", placement: "chat" } });
  await owner.db
    .insert(spendingLimits)
    .values({ id: "limit_stray", workspaceId: owner.workspaceId, kind: "budget", scope: "trigger", triggerId: "trg_stem", period: "day", amountCents: 1 });
  const day = await periodOf(owner.db, "day", "UTC", new Date());
  await owner.db
    .insert(spendingCalls)
    .values([
      call$(owner, "c_key", 8_000, { agentId: "agent_writer", triggerId: mail }),
      call$(owner, "c_plan", 4_000, { agentId: "agent_writer", triggerId: mail, planLogin: true }),
      call$(owner, "c_other", 2_000, { agentId: "agent_writer", planLogin: true }),
    ]);
  await owner.db.insert(spending).values({
    id: "spend_mail",
    workspaceId: owner.workspaceId,
    scope: "trigger",
    triggerId: mail,
    period: "day",
    periodStart: day.start,
    periodEnd: day.end,
    settledMicros: 12_000,
  });
  const triggerRows = async (context: Owner & { now?: () => Date }) =>
    (await call(router.spending.month, undefined, { context })).budgets.filter((b) => b.scope === "trigger");
  const read = { spend: { estimatedMicros: 8_000, subscriptionMicros: 4_000 }, limitMicros: 10_000, leftMicros: 0, reached: true, reachedAt: null };
  expect(await triggerRows(owner)).toEqual([
    {
      scope: "trigger",
      triggerId: mail,
      name: "Mail",
      deleted: false,
      agentId: "agent_writer",
      agentName: "Writer",
      period: "day",
      ...read,
      resetsAt: day.end,
    },
  ]);
  // Deleted, it stays under its name until the end of its day, then goes.
  await call(router.triggers.delete, { id: mail }, { context: owner });
  expect(await triggerRows(owner)).toEqual([
    { scope: "trigger", triggerId: mail, name: "Mail", deleted: true, agentId: null, agentName: null, period: "day", ...read, resetsAt: day.end },
  ]);
  expect(await triggerRows({ ...owner, now: () => day.end })).toEqual([]);
});

test("each trigger's limit per Job counts the Jobs paused at it; a deleted trigger's is listed while Jobs paused at it keep it", async () => {
  const owner = await ownerContext();
  await agentsOf(owner, await harness(owner));
  const mail = await triggerOf(owner, "agent_writer", "Mail");
  const weekly = await triggerOf(owner, "agent_writer", "Weekly");
  const ask = await triggerOf(owner, "agent_writer", "Ask");
  await call(router.spending.setJobLimit, { scope: "agent", agentId: "agent_writer", cents: 100 }, { context: owner });
  await call(router.spending.setJobLimit, { scope: "trigger", triggerId: mail, cents: 50 }, { context: owner });
  await call(router.spending.setJobLimit, { scope: "trigger", triggerId: ask, cents: 70 }, { context: owner });
  const atLimit = { kind: "deliver", paused: "jobLimit" };
  await job(owner, "run_mail", "agent_writer", atLimit, { trigger: { id: mail, name: "Mail" } });
  await job(owner, "run_weekly", "agent_writer", atLimit, { trigger: { id: weekly, name: "Weekly" } });
  await job(owner, "run_ask", "agent_writer", atLimit, { trigger: { id: ask, name: "Ask" } });
  await job(owner, "run_reader", "agent_reader", atLimit);
  const jobLimits = async () => (await call(router.spending.month, undefined, { context: owner })).jobLimits;
  const of = (triggerId: string, name: string, cents: number) => ({
    scope: "trigger",
    triggerId,
    name,
    agentId: "agent_writer",
    agentName: "Writer",
    cents,
    paused: 1,
  });
  const askRow = { ...of(ask, "Ask", 70), deleted: false };
  // Each trigger's own limit holds its Job; the agent's holds the Jobs of its triggers that set none.
  expect(await jobLimits()).toEqual([
    { scope: "workspace", cents: 500, paused: 1 },
    { scope: "agent", agentId: "agent_writer", name: "Writer", cents: 100, paused: 1 },
    askRow,
    { ...of(mail, "Mail", 50), deleted: false },
  ]);
  // Deleted, its Job keeps its limit, listed under the name it kept while it is paused there.
  await call(router.triggers.delete, { id: mail }, { context: owner });
  expect((await jobLimits()).slice(2)).toEqual([askRow, { ...of(mail, "Mail", 50), deleted: true }]);
  await owner.db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, "run_mail"));
  expect((await jobLimits()).slice(2)).toEqual([askRow]);
  // A button's own limit still holds the Jobs it made once it is a chat: counted on its row, and on its sheet to be taken back.
  const asChat = { id: ask, name: "Ask", instructions: "Go", config: { kind: "manual", placement: "chat" } };
  await call(router.triggers.update, asChat as never, { context: owner });
  expect((await jobLimits()).slice(2)).toEqual([askRow]);
  expect((await call(router.spending.trigger, { triggerId: ask }, { context: owner })).jobLimit).toEqual({ cents: 70, agentCents: 100, workspaceCents: 500 });
});

test("a trigger's sheet reads its budget, its limit per Job, own or inherited, and the other limits on its work", async () => {
  const owner = await ownerContext();
  await people(owner, "mia");
  const lea = await personContext(owner, "lea", "member");
  await agentsOf(owner, await harness(owner), "mia", "lea");
  const mail = await triggerOf(owner, "agent_writer", "Mail");
  const chat = await triggerOf(owner, "agent_writer", "Chat", "chat");
  await call(router.spending.setBudget, { scope: "agent", agentId: "agent_writer", budget: { period: "month", cents: 2000 } }, { context: owner });
  await call(router.spending.setJobLimit, { scope: "agent", agentId: "agent_writer", cents: 300 }, { context: owner });
  await call(router.spending.setBudget, { scope: "trigger", triggerId: mail, budget: { period: "day", cents: 100 } }, { context: owner });
  const now = new Date();
  const day = await periodOf(owner.db, "day", "UTC", now);
  const month = await periodOf(owner.db, "month", "UTC", now);
  const sheet = (triggerId: string) => call(router.spending.trigger, { triggerId }, { context: lea });
  const none = { estimatedMicros: 0, subscriptionMicros: 0 };
  expect(await sheet(mail)).toEqual({
    budget: {
      cents: 100,
      period: "day",
      spend: none,
      limitMicros: 1_000_000,
      leftMicros: 1_000_000,
      reached: false,
      reachedAt: null,
      resetsAt: day.end,
      waiting: null,
    },
    jobLimit: { cents: null, agentCents: 300, workspaceCents: 500 },
    others: [
      { scope: "workspace", period: "month", limitMicros: 50_000_000, leftMicros: 50_000_000, reached: false, resetsAt: month.end },
      {
        scope: "agent",
        agentId: "agent_writer",
        name: "Writer",
        period: "month",
        limitMicros: 20_000_000,
        leftMicros: 20_000_000,
        reached: false,
        resetsAt: month.end,
      },
    ],
  });
  // Reached, it says what it holds; a chat has no limit per Job, and a trigger with no budget of its own none.
  await call(router.spending.setBudget, { scope: "trigger", triggerId: mail, budget: { period: "day", cents: 0 } }, { context: owner });
  expect((await sheet(mail)).budget).toMatchObject({ reached: true, waiting: { jobs: 0, chats: 0, pollItems: 0 } });
  expect(await sheet(chat)).toMatchObject({ budget: null, jobLimit: null });
  // The agent's page names its triggers' budgets among the other limits on its work.
  expect((await call(router.spending.agent, { agentId: "agent_writer" }, { context: lea })).others).toMatchObject([
    { scope: "workspace" },
    { scope: "trigger", triggerId: mail, name: "Mail", deleted: false, reached: true },
  ]);
  // Lea's own Stem's trigger reads as any agent's; Mia's is theirs alone, as is a missing one.
  await owner.db.insert(triggers).values([
    { id: "trg_lea", agentId: "stem_lea", kind: "manual", name: "Chat", config: { kind: "manual", placement: "chat" } },
    { id: "trg_mia", agentId: "stem_mia", kind: "manual", name: "Chat", config: { kind: "manual", placement: "chat" } },
  ]);
  expect(await sheet("trg_lea")).toMatchObject({ budget: null, jobLimit: null, others: [{ scope: "workspace" }] });
  for (const id of ["trg_mia", "trg_missing"]) await expect(sheet(id)).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "triggers.notFound" } });
});

test("a deleted person's Stem's calls stay among the Stems, never under an agent", async () => {
  const owner = await ownerContext();
  await owner.db.insert(spendingCalls).values(call$(owner, "c_gone", 1_000_000, { agentName: "Stem" }));
  const read = await call(router.spending.month, undefined, { context: owner });
  expect(read.byAgent).toEqual([]);
  expect(read.stem).toEqual({ people: 1, total: null, own: null });
});

test("no spending read names another person's Stem, its triggers or a deleted one, its model or its Jobs, to a member or a manager", async () => {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "member");
  const lea = await personContext(owner, "lea", "member");
  await agentsOf(owner, await harness(owner), "mia", "lea");
  const button = { kind: "manual", placement: "button" } as const;
  await owner.db.insert(triggers).values([
    { id: "trg_live", agentId: "stem_mia", ownerId: "mia", kind: "manual", name: "Mias inbox", config: button },
    { id: "trg_gone", agentId: "stem_mia", ownerId: "mia", kind: "manual", name: "Mias old inbox", config: button },
  ]);
  const limit = { workspaceId: owner.workspaceId, period: "day" as const, amountCents: 0 };
  await owner.db
    .insert(spendingLimits)
    .values([
      { ...limit, id: "l_stem", kind: "budget", scope: "agent", agentId: "stem_mia" },
      { ...limit, id: "l_job", kind: "jobLimit", scope: "agent", agentId: "stem_mia", period: null },
      ...["trg_live", "trg_gone"].map((triggerId) => ({ ...limit, id: `l_${triggerId}`, kind: "budget" as const, scope: "trigger" as const, triggerId })),
    ]);
  const held = (scope: string, id: string) => ({ kind: "start", paused: "budget", by: { scope, id, period: "day" } });
  await job(owner, "run_mias_1", "stem_mia", held("trigger", "trg_gone"), { trigger: { id: "trg_gone", name: "Mias old inbox" } });
  await job(owner, "run_mias_2", "stem_mia", held("agent", "stem_mia"));
  await job(owner, "run_mias_3", "stem_mia", { kind: "deliver", paused: "jobLimit" });
  await owner.db.update(runs).set({ ownerId: "mia" });
  await owner.db
    .insert(spendingCalls)
    .values([
      call$(owner, "c_1", 1_000_000, { agentId: "stem_mia", agentName: "Stem", triggerId: "trg_gone", triggerName: "Mias old inbox", model: "mias-pick" }),
    ]);
  // Deleted, its budget holds its Jobs until the day ends, under the name it kept.
  await call(router.triggers.delete, { id: "trg_gone" }, { context: mia });

  const reads = async (context: Owner) => ({
    month: await call(router.spending.month, undefined, { context }),
    agent: await call(router.spending.agent, { agentId: "agent_writer" }, { context }),
    waits: await call(router.spending.waits, { subject: { scope: "workspace" } }, { context }),
    others: await otherLimits(owner.db, owner.workspaceId, context.ownerId, new Date(), { scope: "workspace" }),
  });
  const hers = await reads(mia);
  expect(hers.month.budgets.map((b) => (b.scope === "trigger" ? b.name : b.scope))).toEqual(["workspace", "agent", "Mias inbox", "Mias old inbox"]);
  expect(hers.others).toHaveLength(3);
  for (const context of [owner, lea]) {
    const read = await reads(context);
    expect(JSON.stringify(read)).not.toMatch(/mia/i);
    expect(read.month.stem).toEqual({ people: 1, total: null, own: null });
    expect(read.others).toEqual([{ scope: "another" }]);
    for (const read of [
      () => call(router.spending.agent, { agentId: "stem_mia" }, { context }),
      () => call(router.spending.trigger, { triggerId: "trg_live" }, { context }),
      () => call(router.spending.trigger, { triggerId: "trg_gone" }, { context }),
      () => call(router.spending.job, { runId: "run_mias_1" }, { context }),
    ])
      await expect(read()).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
});

test("an agent's page reads its budget, its limit per Job and the other limits on its work; another person's Stem is only 'another limit'", async () => {
  const owner = await ownerContext();
  await people(owner, "mia");
  const lea = await personContext(owner, "lea", "member");
  await agentsOf(owner, await harness(owner), "mia", "lea");
  await call(router.spending.setBudget, { scope: "agent", agentId: "agent_writer", budget: { period: "month", cents: 2000 } }, { context: owner });
  await call(router.spending.setJobLimit, { scope: "agent", agentId: "agent_writer", cents: 100 }, { context: owner });
  const month = await periodOf(owner.db, "month", "UTC", new Date());
  const page = (agentId: string) => call(router.spending.agent, { agentId }, { context: lea });
  const fresh = { reached: false, resetsAt: month.end };
  expect(await page("agent_writer")).toEqual({
    budget: {
      cents: 2000,
      period: "month",
      spend: { estimatedMicros: 0, subscriptionMicros: 0 },
      limitMicros: 20_000_000,
      leftMicros: 20_000_000,
      reachedAt: null,
      waiting: null,
      ...fresh,
    },
    jobLimit: { cents: 100, workspaceCents: 500 },
    others: [{ scope: "workspace", period: "month", limitMicros: 50_000_000, leftMicros: 50_000_000, ...fresh }],
  });
  // Reached, it says what it holds; an agent with no budget of its own has none, and inherits the limit per Job.
  await call(router.spending.setBudget, { scope: "agent", agentId: "agent_writer", budget: { period: "month", cents: 0 } }, { context: owner });
  expect((await page("agent_writer")).budget).toMatchObject({
    reached: true,
    waiting: { jobs: 0, chats: 0, consults: 0, workflowRuns: 0, pollItems: 0, tableChanges: 0 },
  });
  expect(await page("agent_reader")).toMatchObject({ budget: null, jobLimit: { cents: null, workspaceCents: 500 } });
  // Lea's own Stem reads as any agent; Mia's is theirs alone.
  for (const id of ["lea", "mia"])
    await owner.db.insert(spendingLimits).values({
      id: `limit_${id}`,
      workspaceId: owner.workspaceId,
      kind: "budget",
      scope: "agent",
      agentId: `stem_${id}`,
      period: "day",
      amountCents: 500,
    });
  expect(await page("stem_lea")).toMatchObject({ budget: { cents: 500, period: "day" }, jobLimit: { cents: null, workspaceCents: 500 } });
  await expect(page("stem_mia")).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "agent.notFound" } });
  // The workspace's work: each agent's budget, Lea's own Stem named, and Mia's only as "another limit".
  const others = await otherLimits(owner.db, owner.workspaceId, "lea", new Date(), { scope: "workspace" });
  expect(others.map((o) => (o.scope === "agent" ? o.agentId : o.scope))).toEqual(["stem_lea", "agent_writer", "another"]);
  expect(others[2]).toEqual({ scope: "another" });
});

test("a Job's cost by kind and its limit, and another person's Stem's Job isn't returned", async () => {
  const owner = await ownerContext();
  const member = await personContext(owner, "mia", "member");
  const harnessId = await harness(owner);
  await owner.db.insert(agents).values([
    { id: "agent_writer", workspaceId: owner.workspaceId, ownerId: owner.ownerId, name: "Writer", harnessId, systemPrompt: "" },
    { id: "stem_mia", workspaceId: owner.workspaceId, ownerId: "mia", name: "Stem", harnessId, systemPrompt: "", builtIn: "assistant" },
  ]);
  await owner.db.insert(runs).values([
    { id: "run_job", workspaceId: owner.workspaceId, ownerId: owner.ownerId, source: "agent", agentId: "agent_writer", version: 1, status: "running" },
    { id: "run_stem", workspaceId: owner.workspaceId, ownerId: "mia", source: "agent", agentId: "stem_mia", version: 1, status: "running" },
  ]);
  await owner.db.insert(stepRuns).values([
    { id: "s_1", runId: "run_job", nodeId: "job", status: "running", harnessId },
    { id: "s_stem", runId: "run_stem", nodeId: "job", status: "running", harnessId },
  ]);
  await owner.db
    .insert(spendingCalls)
    .values([
      call$(owner, "c_1", 190_000, { runId: "run_job", stepRunId: "s_1" }),
      call$(owner, "c_2", 10_000, { runId: "run_job", stepRunId: "s_1", planLogin: true }),
      call$(owner, "c_3", 70_000, { runId: "run_stem", agentId: "stem_mia" }),
    ]);
  expect(await call(router.spending.job, { runId: "run_job" }, { context: member })).toEqual({
    spend: { estimatedMicros: 190_000, subscriptionMicros: 10_000 },
    limitCents: 500,
    steps: [{ stepRunId: "s_1", spend: { estimatedMicros: 190_000, subscriptionMicros: 10_000 }, sizeEstimated: false }],
    subscription: null,
    paused: null,
    holds: [],
    held: [],
    unpriced: false,
    timeZone: "UTC",
  });
  // The limit the gate reads: its agent's own; a chat has none.
  await call(router.spending.setJobLimit, { scope: "agent", agentId: "agent_writer", cents: 100 }, { context: owner });
  expect((await call(router.spending.job, { runId: "run_job" }, { context: member })).limitCents).toBe(100);
  await owner.db.insert(runs).values({
    id: "run_chat",
    workspaceId: owner.workspaceId,
    ownerId: owner.ownerId,
    source: "agent",
    agentId: "agent_writer",
    version: 1,
    status: "running",
  });
  await owner.db
    .insert(stepRuns)
    .values({ id: "s_chat", runId: "run_chat", nodeId: "job", status: "running", harnessId, start: { interactive: true } as never });
  expect((await call(router.spending.job, { runId: "run_chat" }, { context: owner })).limitCents).toBeNull();
  // Mia's Stem's Job is theirs alone: its cost is named to them; to the owner, it isn't found.
  expect(await call(router.spending.job, { runId: "run_stem" }, { context: member })).toEqual({
    spend: { estimatedMicros: 70_000, subscriptionMicros: 0 },
    limitCents: 500,
    steps: [{ stepRunId: "step_gone", spend: { estimatedMicros: 70_000, subscriptionMicros: 0 }, sizeEstimated: false }],
    subscription: null,
    paused: null,
    holds: [],
    held: [],
    unpriced: false,
    timeZone: "UTC",
  });
  await expect(call(router.spending.job, { runId: "run_stem" }, { context: owner })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

/** A cloud harness of the owner's workspace, for an agent row. */
async function harness(context: Owner) {
  const made = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  return made.id;
}

test("a workflow run held at its person's Stem's budget tells its other readers only that another limit holds it", async () => {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "member");
  const harnessId = await harness(owner);
  await agentsOf(owner, harnessId, "mia");
  await owner.db.insert(spendingLimits).values(
    ["stem_mia", "agent_writer"].map((agentId) => ({
      id: `limit_${agentId}`,
      workspaceId: owner.workspaceId,
      kind: "budget" as const,
      scope: "agent" as const,
      agentId,
      period: "day" as const,
      amountCents: 0,
    })),
  );
  // A step of her workflow runs her own Stem.
  const def = {
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [
      { id: "n_note", key: "note", type: "agent", name: "Note", agentId: "stem_mia", prompt: "" },
      { id: "n_write", key: "write", type: "agent", name: "Write", agentId: "agent_writer", prompt: "" },
    ],
    edges: [{ from: "n_go", to: "n_note" }],
  } as never;
  const by = { scope: "agent", id: "stem_mia", name: "Stem", period: "day" } as const;
  await owner.db
    .insert(runs)
    .values({ id: "run_flow", workspaceId: owner.workspaceId, ownerId: "mia", source: "workflow", version: 1, def, status: "running" });
  await owner.db.insert(stepRuns).values({
    id: "s_flow",
    runId: "run_flow",
    nodeId: "n_note",
    status: "running",
    harnessId,
    pendingAction: { kind: "start", paused: "budget", by } as never,
  });
  const read = async (context: Owner) => ({
    spending: await call(router.spending.job, { runId: "run_flow" }, { context }),
    step: (await call(router.runs.get, { runId: "run_flow" }, { context })).steps[0]!,
  });
  const hers = await read(mia);
  expect(hers.spending.holds).toMatchObject([{ scope: "agent", name: "Stem", period: "day", cents: 0 }]);
  expect(hers.step).toMatchObject({ paused: "budget", pausedBy: { scope: "agent", name: "Stem", period: "day" } });
  const others = await read(owner);
  expect(others.spending.holds).toEqual([{ scope: "another" }]);
  expect(others.spending.held).toMatchObject([{ stepRunId: "s_flow", holds: [{ scope: "another" }] }]);
  expect(others.step).toMatchObject({ paused: "budget", pausedBy: { scope: "another" } });
  // The stream tells them no more, at first and at each change.
  const events = await call(router.runs.stream, { runId: "run_flow" }, { context: owner });
  onTestFinished(async () => void (await events.return?.(undefined)));
  expect(((await events.next()).value as { steps: object[] }).steps).toMatchObject([{ pausedBy: { scope: "another" } }]);
  owner.engine.events.publish("run_flow", { type: "step", step: hers.step as never });
  expect((await events.next()).value).toMatchObject({ type: "step", step: { pausedBy: { scope: "another" } } });
  expect(JSON.stringify(others)).not.toMatch(/stem/i);
  // At an agent's budget everyone sees, they read whose.
  await owner.db
    .update(stepRuns)
    .set({ nodeId: "n_write", pendingAction: { kind: "start", paused: "budget", by: { ...by, id: "agent_writer", name: "Writer" } } as never })
    .where(eq(stepRuns.id, "s_flow"));
  const open = await read(owner);
  expect(open.spending.holds).toMatchObject([{ scope: "agent", name: "Writer", period: "day" }]);
  expect(open.step).toMatchObject({ pausedBy: { scope: "agent", name: "Writer" } });
});
