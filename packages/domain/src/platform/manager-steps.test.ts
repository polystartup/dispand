import type { HarnessEvent } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  agents,
  agentTools,
  audit,
  messages,
  proposals,
  questions,
  runs,
  setupSteps,
  stepRuns,
  teamMembers,
  teamPermissions,
  teams,
  tools,
  user,
  workspaceMembers,
} from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { ALL_TOOLS, callPlatformTool, type JobIdentity } from "./call.ts";
import { managerStepTitle } from "./manager-items.ts";
import { applyManagerStep } from "./manager-steps.ts";
import { sentState } from "./readiness.ts";
import { closeInterruptedItems, managerNames, proposalView } from "./proposals.ts";
import { nextStep } from "./setup-next.ts";

// A member's setup goes ahead without what only a manager may approve: those items become a manager's step on its card,
// which the member sends to a manager, whose approval makes them and wakes the conversation.

/** A conversation of `person` (Lea, a member, or the owner, Ada) with Builder, an agent that configures; its first turn over. */
async function world(person: "lea" | "owner" = "lea") {
  const base = await ownerContext();
  const { db, workspaceId } = base;
  const { runnerId } = await runnerWithClis(base, "Runner");
  const engine = new Engine(db, new FakeAdapter(), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const owner = { ...base, engine };
  const mia = { ...(await personContext(base, "mia", "manager")), engine };
  const lea = { ...(await personContext(base, "lea", "member")), engine };
  const context = person === "lea" ? lea : owner;
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context: owner });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Help.", config: { kind: "manual", placement: "chat" } },
    { context: owner },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const step = async () =>
    (
      await db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)))
    )[0]!;
  await vi.waitFor(async () => expect((await step()).startDeliveredAt).toBeTruthy());
  const { sessionId } = await step();
  let seq = 0;
  const emit = (event: HarnessEvent) => engine.onHarnessEvent(sessionId!, event, { runnerId, seq: ++seq });
  await emit({ type: "cli-session", cliSessionId: "history" });
  await emit({ type: "turn-start", turnId: "first", interruptible: true });
  await emit({ type: "text", delta: "Done." });
  await emit({ type: "turn-end", turnId: "first" });
  const job: JobIdentity = { runId, ownerId: context.ownerId, workspaceId, agentId: agent.id };
  const tool = (name: string, input: unknown) => callPlatformTool(context, job, name, input);
  const propose = async (items: unknown[]) => {
    const made = await tool("propose", { outcome: "A mail desk", difference: "Mail is answered.", plugin: "Mail desk", items });
    expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
    return (made as { output: { proposalId: string | null; managerStep?: { stepId: string; title: string; drafted: string[]; dropped: string[] } } }).output;
  };
  const read = () => call(router.tools.setupReadiness, { runId }, { context });
  const wakes = async () =>
    (
      await db
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.runId, runId), sql`${messages.result}->>'kind' = 'event'`))
    ).length;
  return { db, owner, mia, lea, context, job, runId, harness, tool, propose, read, wakes };
}

const BUDGET = { tool: "spending_set_budget", input: { change: { scope: "workspace", cents: 9000 }, before: { period: "month", cents: 5000 } } };
const GMAIL = { tool: "tools_add_from_catalog", input: { catalogId: "gmail" } };
const setup = (harnessId: string) => [
  BUDGET,
  GMAIL,
  { tool: "tables_create", input: { name: "Leads" } },
  { tool: "agents_create", input: { name: "Mailer", harnessId, systemPrompt: "Answer mail.", toolIds: [{ $item: 1 }], dataTables: [{ $item: 2 }] } },
  { tool: "triggers_create", input: { agentId: { $item: 3 }, name: "Daily", instructions: "Go.", config: { kind: "manual", placement: "button" } } },
];

test("manager steps › a member's setup with Gmail and a budget is proposed without them, its Gmail agent a draft, and a step holding both", async () => {
  const w = await world();
  const made = await w.propose(setup(w.harness.id));
  expect(made.managerStep).toMatchObject({ title: "A manager adds a budget, Gmail", drafted: ["Mailer"], dropped: ["triggers_create"] });
  const [kept] = await w.db.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, made.proposalId!));
  expect(kept!.items.map((i) => i.tool)).toEqual(["tables_create", "agents_draft"]);
  expect(kept!.items[1]!.input).toMatchObject({ plugin: "Mail desk", name: "Mailer", harness: "cli", tools: ["catalog:gmail"], tables: ["Leads"] });
  const [step] = await w.db.select().from(setupSteps).where(eq(setupSteps.id, made.managerStep!.stepId));
  expect(step!.manager).toEqual({ items: [BUDGET, GMAIL], from: made.proposalId, plugin: "Mail desk" });
  // On the card, for its person to send to a manager, who manages the workspace now.
  const card = await w.read();
  expect(card.asked).toMatchObject([{ id: step!.id, title: "A manager adds a budget, Gmail", state: "open", manager: { sentTo: null } }]);
  expect(card.asked[0]!.manager!.managers.map((m) => m.name).sort()).toEqual(["Ada", "mia"]);
  // Nobody ticks it: a manager's approval does it.
  await expect(call(router.tools.tickSetupStep, { runId: w.runId, stepId: step!.id, state: "done" }, { context: w.lea })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

test("manager steps › a member's proposal of only a manager-only item becomes just the step", async () => {
  const w = await world();
  const made = await w.propose([GMAIL]);
  expect(made.proposalId).toBeNull();
  expect(made.managerStep).toMatchObject({ title: "A manager adds Gmail", drafted: [], dropped: [] });
  expect(await w.db.select().from(proposals)).toEqual([]);
  // Its card is in the chat, to send it from, though nothing was made.
  const cards = await w.db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.runId, w.runId), sql`${messages.result}->>'kind' = 'setup'`));
  expect(cards).toHaveLength(1);
});

/** A drafted setup's notes, which its file carries for whoever approves it. */
const NOTES = ["send_message of Gmail was Off for Mailer: set it again", "Ask before sending"];

test.each([
  ["beside the member's own items", { tables: [{ name: "Leads", primitive: false, fields: [] }] }, NOTES],
  ["with nothing left for the member", {}, null],
])("manager steps › a drafted setup's notes reach the manager's proposal, %s", async (_, more, membersNotes) => {
  const w = await world();
  const draft = {
    business: "Mail desk",
    agents: [],
    // It uses a tool only a manager may add, so it waits for that one.
    workflows: [
      {
        name: "Draft a reply",
        def: {
          trigger: { type: "manual", field: { id: "t", key: "go", type: "button", label: "Go" } },
          steps: [{ id: "s", key: "mail", type: "tool", name: "Mail", toolId: "catalog:gmail", action: "create_draft", inputs: [] }],
          edges: [{ from: "t", to: "s" }],
        },
      },
    ],
    notes: NOTES,
    ...more,
  };
  const made = await w.tool("setup_propose", { outcome: "A mail desk", difference: "Mail is answered.", draft });
  expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
  const { proposalId, managerStep } = (made as { output: { proposalId: string | null; managerStep: { stepId: string } } }).output;
  if (membersNotes) {
    expect(await proposalView(w.db, w.lea.ownerId, proposalId!)).toMatchObject({ setupNotes: membersNotes });
    await w.db.update(proposals).set({ status: "approved" }).where(eq(proposals.id, proposalId!));
  } else expect(proposalId).toBeNull();
  expect(await w.tool("setup_steps", { send: { stepId: managerStep.stepId, to: "mia" } })).toMatchObject({ ok: true });
  const approval = (await call(router.questions.list, { status: "pending" }, { context: w.mia })).find((q) => q.proposal);
  expect(approval!.proposal).toMatchObject({ setup: "Mail desk", setupNotes: NOTES });
});

test("manager steps › every item only a manager may make has its own words in a step's title", () => {
  const managers = ALL_TOOLS.filter((t) => t.permission).map((t) => t.name);
  expect(managers.length).toBeGreaterThan(10);
  for (const name of managers) expect(managerStepTitle([{ tool: name, input: {} }]), name).not.toContain(name);
});

test("manager steps › a step sent waits while its Approval does; approved and unmade, sending it again makes its items; declined or stopped, it is sent anew", () => {
  const sent = { items: [GMAIL], from: null, plugin: null, proposalId: "prop_1", to: "mia" };
  expect(sentState(sent, "asked")).toBe("waiting");
  expect(sentState(sent, "approved")).toBe("approved");
  expect(sentState({ ...sent, stopped: true }, "approved")).toBe("free");
  expect(sentState(sent, "declined")).toBe("free");
  expect(sentState({ ...sent, proposalId: undefined }, undefined)).toBe("free");
});

test("manager steps › the step sent to a manager reaches their Inbox, and approving it makes the items, completes the step and wakes the conversation", async () => {
  const w = await world();
  const made = await w.propose([GMAIL]);
  const stepId = made.managerStep!.stepId;
  // Its agent sends it to the manager its person named; nobody else may be picked.
  expect(await w.tool("setup_steps", { send: { stepId, to: "Lea" } })).toMatchObject({ ok: false, error: expect.stringContaining("Ada, mia") });
  expect(await w.tool("setup_steps", { send: { stepId, to: "mia" }, add: [{ title: "Sign in", instructions: [] }] })).toMatchObject({
    ok: false,
    error: expect.stringContaining("in a call of its own"),
  });
  expect(await w.tool("setup_steps", { send: { stepId, to: "mia" } })).toMatchObject({ ok: true });
  expect(await w.tool("setup_steps", { send: { stepId, to: "Ada" } })).toMatchObject({ ok: false, error: expect.stringContaining("sent already") });
  const sentCard = await w.read();
  expect(sentCard.asked[0]!.manager!.sentTo).toBe("mia");
  // It waits on mia now: nothing on the card waits for Lea, and her next step is none.
  expect(sentCard.waiting).toBe(0);
  expect(nextStep(sentCard, false)).toBeNull();
  const unsent = sentCard.asked.map((a) => ({ ...a, manager: { ...a.manager!, sentTo: null } }));
  expect(nextStep({ ...sentCard, asked: unsent }, false)).toMatchObject({ asked: { id: stepId } });
  // The manager decides in their Inbox; the conversation's own steps go on meanwhile.
  expect(await w.tool("setup_steps", { add: [{ title: "Add a sender", instructions: ["Open the settings."] }] })).toMatchObject({ ok: true });
  const inbox = await call(router.questions.list, { status: "pending" }, { context: w.mia });
  const approval = inbox.find((q) => q.proposal);
  expect(approval).toMatchObject({ kind: "approval", proposal: { status: "asked" } });
  // Lea's conversation stays hers: the manager reads the items, not the run.
  expect(approval!.runId).toBeNull();
  // The card says whose setup it is: the member's name, to the manager (and to nobody else it is asked of).
  const [lea] = await w.db.select({ name: user.name }).from(user).where(eq(user.id, w.lea.ownerId));
  expect(approval!.proposal!.from).toBe(lea!.name);
  expect(approval!.proposal!.setup).toBe("Mail desk");
  expect((await proposalView(w.db, w.lea.ownerId, approval!.proposal!.id))?.from).toBeNull();
  const before = await w.wakes();
  await call(router.questions.answer, { questionId: approval!.id, answer: { kind: "permission", decision: "allow" } }, { context: w.mia });
  expect(await w.db.select({ catalogId: tools.catalogId }).from(tools).where(eq(tools.catalogId, "gmail"))).toHaveLength(1);
  const [step] = await w.db.select({ state: setupSteps.state }).from(setupSteps).where(eq(setupSteps.id, stepId));
  expect(step!.state).toBe("done");
  // Made as the manager approved it, each with its platform call's Audit row.
  expect(
    await w.db
      .select({ result: audit.result })
      .from(audit)
      .where(and(eq(audit.action, "platform.call"), sql`${audit.details}->>'tool' = 'tools_add_from_catalog'`)),
  ).toEqual([{ result: "ok" }]);
  await vi.waitFor(async () => expect(await w.wakes()).toBe(before + 1));
});

test("manager steps › a step's item referring to what the member's proposal makes is sent once that is made, naming it", async () => {
  const w = await world();
  const agent = { name: "Mailer", harnessId: w.harness.id, systemPrompt: "Answer mail." };
  // The agent is the member's to make; giving it Gmail is the manager's.
  const made = await w.propose([
    { tool: "agents_create", input: agent },
    GMAIL,
    { tool: "agents_update", input: { ...agent, id: { $item: 0 }, toolIds: [{ $item: 1 }] } },
  ]);
  const [step] = await w.db.select({ id: setupSteps.id, manager: setupSteps.manager }).from(setupSteps);
  expect(step!.manager!.items).toMatchObject([GMAIL, { tool: "agents_update", input: { ...agent, id: { $kept: 0 }, toolIds: [{ $item: 0 }] } }]);
  // Not before the agent is made.
  expect(await w.tool("setup_steps", { send: { stepId: step!.id, to: "mia" } })).toMatchObject({ ok: false, error: expect.stringContaining("first") });
  await w.db.update(proposals).set({ status: "approved" }).where(eq(proposals.id, made.proposalId!));
  expect(await w.tool("proposal_apply", { proposalId: made.proposalId })).toMatchObject({ ok: true });
  expect(await w.tool("setup_steps", { send: { stepId: step!.id, to: "mia" } })).toMatchObject({ ok: true });
  const [approval] = await w.db.select({ id: questions.id }).from(questions).where(isNotNull(questions.proposalId));
  await call(router.questions.answer, { questionId: approval!.id, answer: { kind: "permission", decision: "allow" } }, { context: w.mia });
  const [mailer] = await w.db.select({ id: agents.id }).from(agents).where(eq(agents.name, "Mailer"));
  const [gmail] = await w.db.select({ id: tools.id }).from(tools).where(eq(tools.catalogId, "gmail"));
  expect(await w.db.select({ toolId: agentTools.toolId }).from(agentTools).where(eq(agentTools.agentId, mailer!.id))).toEqual([{ toolId: gmail!.id }]);
});

test("manager steps › a member's agent kept as a draft keeps its other tools, its words and its tables", async () => {
  const w = await world();
  const fetch = await call(router.tools.addFromCatalog, { catalogId: "firecrawl" }, { context: w.owner });
  const mailer = {
    name: "Mailer",
    harnessId: w.harness.id,
    systemPrompt: "Answer mail.",
    description: "Answers mail",
    selfLearning: ["agent"],
    dataTables: "all",
  };
  const made = await w.propose([GMAIL, { tool: "agents_create", input: { ...mailer, toolIds: [fetch.id, { $item: 0 }] } }]);
  expect(made.managerStep).toMatchObject({ drafted: ["Mailer"] });
  const [kept] = await w.db.select({ items: proposals.items }).from(proposals);
  expect(kept!.items[0]!.input).toMatchObject({
    name: "Mailer",
    description: "Answers mail",
    selfLearning: ["agent"],
    tools: ["catalog:firecrawl", "catalog:gmail"],
    tables: "all",
  });
});

test("manager steps › sent anew after its apply stopped partway, it asks only for what is left, naming what was made", async () => {
  const w = await world();
  const agent = { name: "Mailer", harnessId: w.harness.id, systemPrompt: "Answer mail." };
  const made = await w.propose([
    { tool: "agents_create", input: agent },
    GMAIL,
    { tool: "agents_update", input: { ...agent, id: { $item: 0 }, toolIds: [{ $item: 1 }] } },
  ]);
  await w.db.update(proposals).set({ status: "approved" }).where(eq(proposals.id, made.proposalId!));
  expect(await w.tool("proposal_apply", { proposalId: made.proposalId })).toMatchObject({ ok: true });
  const [step] = await w.db.select({ id: setupSteps.id }).from(setupSteps);
  expect(await w.tool("setup_steps", { send: { stepId: step!.id, to: "mia" } })).toMatchObject({ ok: true });
  // Its Gmail was made, then the update stopped: as an apply that stopped partway leaves it.
  const gmail = await call(router.tools.addFromCatalog, { catalogId: "gmail" }, { context: w.owner });
  const [sent] = await w.db
    .select({ id: proposals.id, items: proposals.items })
    .from(proposals)
    .where(isNotNull(proposals.questionId))
    .orderBy(desc(proposals.createdAt))
    .limit(1);
  const usedAt = new Date().toISOString();
  await w.db
    .update(proposals)
    .set({
      status: "approved",
      items: [
        { ...sent!.items[0]!, usedAt, createdId: gmail.id },
        { ...sent!.items[1]!, usedAt, failed: true },
      ],
    })
    .where(eq(proposals.id, sent!.id));
  await w.db.update(setupSteps).set({ manager: sql`${setupSteps.manager} || '{"stopped": true}'::jsonb` });
  expect(await w.tool("setup_steps", { send: { stepId: step!.id, to: "mia" } })).toMatchObject({ ok: true });
  const [again] = await w.db.select({ items: proposals.items }).from(proposals).orderBy(desc(proposals.createdAt)).limit(1);
  const [mailer] = await w.db.select({ id: agents.id }).from(agents).where(eq(agents.name, "Mailer"));
  expect(again!.items).toMatchObject([{ tool: "agents_update", input: { id: mailer!.id, toolIds: [gmail.id] } }]);
  // The step now holds what was sent: stopped again, it is sent again whole.
  const [now] = await w.db.select({ manager: setupSteps.manager }).from(setupSteps);
  expect(now!.manager!.items).toMatchObject([{ tool: "agents_update", input: { id: mailer!.id, toolIds: [gmail.id] } }]);
  // While its Approval waits, the conversation's agent can't remove it.
  expect(await w.tool("setup_steps", { remove: [step!.id] })).toMatchObject({ ok: false, error: expect.stringContaining("Not found") });
});

test("manager steps › after an apply cut short, what is left asks only its own permissions, of someone still of the workspace", async () => {
  const w = await world();
  await personContext(w.owner, "kim", "member");
  const agent = { name: "Mailer", harnessId: w.harness.id, systemPrompt: "Answer mail." };
  const made = await w.propose([
    { tool: "agents_create", input: agent },
    GMAIL,
    { tool: "agents_update", input: { ...agent, id: { $item: 0 }, toolIds: [{ $item: 1 }] } },
  ]);
  await w.db.update(proposals).set({ status: "approved" }).where(eq(proposals.id, made.proposalId!));
  expect(await w.tool("proposal_apply", { proposalId: made.proposalId })).toMatchObject({ ok: true });
  const [step] = await w.db.select({ id: setupSteps.id }).from(setupSteps);
  expect(await w.tool("setup_steps", { send: { stepId: step!.id, to: "mia" } })).toMatchObject({ ok: true });
  // Its Gmail made, the update stopped: what is left needs no permission.
  const gmail = await call(router.tools.addFromCatalog, { catalogId: "gmail" }, { context: w.owner });
  const [sent] = await w.db
    .select({ id: proposals.id, items: proposals.items })
    .from(proposals)
    .where(isNotNull(proposals.questionId))
    .orderBy(desc(proposals.createdAt))
    .limit(1);
  const usedAt = new Date().toISOString();
  await w.db
    .update(proposals)
    .set({
      status: "approved",
      items: [
        { ...sent!.items[0]!, usedAt, createdId: gmail.id },
        { ...sent!.items[1]!, usedAt, failed: true },
      ],
    })
    .where(eq(proposals.id, sent!.id));
  await w.db.update(setupSteps).set({ manager: sql`${setupSteps.manager} || '{"stopped": true}'::jsonb` });
  // So it goes to a member who holds no permission, which the whole step's Gmail would have refused.
  expect(await w.tool("setup_steps", { send: { stepId: step!.id, to: "kim" } })).toMatchObject({ ok: true });
  expect((await w.read()).asked[0]!.manager!.sentTo).toBe("kim");
  // Then they leave the workspace: it needs no permission, yet it no longer waits on them, and goes to another.
  await w.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "kim"));
  expect((await w.read()).asked[0]!.manager!.sentTo).toBeNull();
  expect(await w.tool("setup_steps", { send: { stepId: step!.id, to: "mia" } })).toMatchObject({ ok: true });
});

test("manager steps › sent to a manager who then stops managing, the step goes to another, and the first Approval goes", async () => {
  const w = await world();
  const stepId = (await w.propose([GMAIL])).managerStep!.stepId;
  expect(await w.tool("setup_steps", { send: { stepId, to: "mia" } })).toMatchObject({ ok: true });
  await w.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "mia"));
  expect((await w.read()).asked[0]!.manager!.sentTo).toBeNull();
  expect(await w.tool("setup_steps", { send: { stepId, to: "Ada" } })).toMatchObject({ ok: true });
  const sent = await w.db.select({ addresseeId: questions.addresseeId, status: questions.status }).from(questions).where(isNotNull(questions.proposalId));
  expect(sent.sort((a, b) => a.status.localeCompare(b.status))).toEqual([
    { addresseeId: "mia", status: "expired" },
    { addresseeId: w.owner.ownerId, status: "pending" },
  ]);
});

test("manager steps › approved, then refused as it is made, the step is sent anew", async () => {
  const w = await world();
  const stepId = (await w.propose([GMAIL])).managerStep!.stepId;
  expect(await w.tool("setup_steps", { send: { stepId, to: "mia" } })).toMatchObject({ ok: true });
  // Gmail is added another way meanwhile: the step's own can't be.
  await call(router.tools.addFromCatalog, { catalogId: "gmail" }, { context: w.owner });
  const [approval] = await w.db.select({ id: questions.id }).from(questions).where(isNotNull(questions.proposalId));
  await call(router.questions.answer, { questionId: approval!.id, answer: { kind: "permission", decision: "allow" } }, { context: w.mia });
  const [step] = await w.db.select({ state: setupSteps.state, manager: setupSteps.manager }).from(setupSteps);
  expect(step).toMatchObject({ state: "open", manager: { stopped: true } });
  expect((await w.read()).asked[0]!.manager!.sentTo).toBeNull();
  expect(await w.tool("setup_steps", { send: { stepId, to: "Ada" } })).toMatchObject({ ok: true });
  expect(await w.db.select({ id: questions.id }).from(questions).where(isNotNull(questions.proposalId))).toHaveLength(2);
  expect((await w.read()).asked[0]!.manager!.sentTo).toBe(w.owner.ownerId);
});

test("manager steps › approved but cut short before its items were made, the step sent again makes them", async () => {
  const w = await world();
  const stepId = (await w.propose([GMAIL])).managerStep!.stepId;
  expect(await w.tool("setup_steps", { send: { stepId, to: "mia" } })).toMatchObject({ ok: true });
  // The answer recorded, the process gone before its items were made.
  const [approval] = await w.db.select({ id: questions.id }).from(questions).where(isNotNull(questions.proposalId));
  await w.mia.engine.answer(approval!.id, { kind: "permission", decision: "allow" }, { type: "user", userId: "mia" });
  expect(await w.db.select({ catalogId: tools.catalogId }).from(tools).where(eq(tools.catalogId, "gmail"))).toEqual([]);
  expect((await w.read()).asked[0]!.manager!.sentTo).toBeNull();
  expect(await w.tool("setup_steps", { send: { stepId, to: "Ada" } })).toMatchObject({ ok: true });
  expect(await w.db.select({ catalogId: tools.catalogId }).from(tools).where(eq(tools.catalogId, "gmail"))).toHaveLength(1);
  const [step] = await w.db.select({ state: setupSteps.state }).from(setupSteps).where(eq(setupSteps.id, stepId));
  expect(step!.state).toBe("done");
  // Made from the approved proposal: no second Approval.
  expect(await w.db.select({ id: proposals.id }).from(proposals)).toHaveLength(1);
});

test("manager steps › an item a restart cut stops the step, which its person can then send again", async () => {
  const w = await world();
  const stepId = (await w.propose([GMAIL])).managerStep!.stepId;
  expect(await w.tool("setup_steps", { send: { stepId, to: "mia" } })).toMatchObject({ ok: true });
  const [approval] = await w.db.select({ id: questions.id, proposalId: questions.proposalId }).from(questions).where(isNotNull(questions.proposalId));
  await w.mia.engine.answer(approval!.id, { kind: "permission", decision: "allow" }, { type: "user", userId: "mia" });
  // Its item claimed, the process gone before its outcome.
  await w.db
    .update(proposals)
    .set({ items: [{ ...GMAIL, usedAt: new Date(Date.now() - 3600_000).toISOString(), pending: true }] })
    .where(eq(proposals.id, approval!.proposalId!));
  await closeInterruptedItems(w.db);
  expect(await w.tool("setup_steps", { send: { stepId, to: "mia" } })).toMatchObject({ ok: true });
  expect((await w.read()).steps).toMatchObject([{ kind: "item-refused", interrupted: true }]);
  // Nothing says it was made: a manager is asked again rather than it being made twice.
  expect(await w.tool("setup_steps", { send: { stepId, to: "mia" } })).toMatchObject({ ok: true });
  expect(await w.db.select({ id: questions.id }).from(questions).where(eq(questions.status, "pending"))).toHaveLength(1);
});

test.each([true, false])("manager steps › an item a restart cut, settled as made: %s, completes the step with no second Approval", async (made) => {
  const w = await world();
  const stepId = (await w.propose([GMAIL])).managerStep!.stepId;
  expect(await w.tool("setup_steps", { send: { stepId, to: "mia" } })).toMatchObject({ ok: true });
  const [approval] = await w.db.select({ id: questions.id, proposalId: questions.proposalId }).from(questions).where(isNotNull(questions.proposalId));
  const gmail = () => w.db.select({ id: tools.id }).from(tools).where(eq(tools.catalogId, "gmail"));
  if (made) await call(router.questions.answer, { questionId: approval!.id, answer: { kind: "permission", decision: "allow" } }, { context: w.mia });
  else await w.mia.engine.answer(approval!.id, { kind: "permission", decision: "allow" }, { type: "user", userId: "mia" });
  // Its item claimed, the process gone before its outcome.
  const claimed = { items: [{ ...GMAIL, usedAt: new Date(Date.now() - 3600_000).toISOString(), pending: true as const }] };
  await w.db.update(proposals).set(claimed).where(eq(proposals.id, approval!.proposalId!));
  await w.db.update(setupSteps).set({ state: "open" }).where(eq(setupSteps.id, stepId));
  await closeInterruptedItems(w.db);
  await applyManagerStep(w.context, approval!.id);
  const state = async () => (await w.db.select({ state: setupSteps.state }).from(setupSteps).where(eq(setupSteps.id, stepId)))[0]!.state;
  expect(await state()).toBe("open");
  const [step] = (await w.read()).steps;
  expect(step).toMatchObject({ interrupted: true, proposalId: approval!.proposalId, item: 0 });
  const found = made ? { id: (await gmail())[0]!.id } : {};
  expect(await w.tool("setup_steps", { settle: { proposalId: approval!.proposalId, item: 0, made, ...found } })).toMatchObject({ ok: true });
  expect(await state()).toBe("done");
  expect(await gmail()).toHaveLength(1);
  expect((await w.read()).steps.filter((s) => "tool" in s)).toEqual([]);
  expect(await w.db.select({ id: questions.id }).from(questions).where(isNotNull(questions.proposalId))).toHaveLength(1);
});

test("manager steps › a manager's setup is unchanged, and spending items for a manager keep today's order and words", async () => {
  const w = await world("owner");
  const made = await w.propose(setup(w.harness.id));
  expect(made.managerStep).toBeUndefined();
  const [kept] = await w.db.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, made.proposalId!));
  expect(kept!.items.map((i) => i.tool)).toEqual(setup(w.harness.id).map((i) => i.tool));
  expect(await w.db.select().from(setupSteps)).toEqual([]);
  const late = await w.tool("propose", { outcome: "x", difference: "y", items: [{ tool: "tables_create", input: { name: "T" } }, BUDGET] });
  expect(late).toMatchObject({ ok: false, error: expect.stringContaining("come first in a proposal, before any other write: move it up") });
  expect(await w.db.select({ id: questions.id }).from(questions).where(isNotNull(questions.proposalId))).toEqual([]);
});

test("manager steps › a declined setup proposed again replaces its unsent step", async () => {
  const w = await world();
  const items = [GMAIL, { tool: "tables_create", input: { name: "Leads" } }];
  const first = await w.propose(items);
  const mine = await w.tool("setup_steps", { add: [{ title: "Add a sender" }] });
  expect(mine).toMatchObject({ ok: true });
  await w.db.update(proposals).set({ status: "declined" }).where(eq(proposals.id, first.proposalId!));
  // Revised: another tool too, so the items differ from the declined ones.
  const second = await w.propose([{ tool: "tools_add_from_catalog", input: { catalogId: "github" } }, ...items.slice(1)]);
  expect((await w.read()).asked.map((s) => s.title)).toEqual(["Add a sender", "A manager adds GitHub"]);
  expect(await w.tool("setup_steps", { send: { stepId: first.managerStep!.stepId, to: "mia" } })).toMatchObject({ ok: false });
  expect(await w.tool("setup_steps", { send: { stepId: second.managerStep!.stepId, to: "mia" } })).toMatchObject({ ok: true });
});

test("manager steps › a step with no proposal of its own is replaced once its items are proposed again, and only then", async () => {
  const w = await world();
  await w.propose([GMAIL]);
  await w.propose([BUDGET]);
  expect((await w.read()).asked.map((s) => s.title)).toEqual(["A manager adds Gmail", "A manager adds a budget"]);
  await w.propose([BUDGET, GMAIL]);
  expect((await w.read()).asked.map((s) => s.title)).toEqual(["A manager adds a budget, Gmail"]);
});

test("manager steps › a step its manager may still approve stays when its items are proposed again; one they declined is replaced", async () => {
  const w = await world();
  const { stepId } = (await w.propose([GMAIL])).managerStep!;
  expect(await w.tool("setup_steps", { send: { stepId, to: "mia" } })).toMatchObject({ ok: true });
  const again = (await w.propose([GMAIL])).managerStep!.stepId;
  expect((await w.read()).asked.map((s) => s.id)).toEqual([stepId, again]);
  const [approval] = await w.db.select({ id: questions.id }).from(questions).where(isNotNull(questions.proposalId));
  await call(router.questions.answer, { questionId: approval!.id, answer: { kind: "permission", decision: "deny" } }, { context: w.mia });
  const last = (await w.propose([GMAIL])).managerStep!.stepId;
  expect((await w.read()).asked.map((s) => s.id)).toEqual([last]);
});

/** The chat of `w`, quiet since `minutes` ago, as the scheduler's tick finds it: its run's status then. */
async function tickQuiet(w: Awaited<ReturnType<typeof world>>, minutes = 31) {
  await w.db
    .update(stepRuns)
    .set({ idleSince: new Date(Date.now() - minutes * 60_000) })
    .where(eq(stepRuns.runId, w.runId));
  await w.owner.engine.settleIdleChats();
  return (await w.db.select({ status: runs.status }).from(runs).where(eq(runs.id, w.runId)))[0]!.status;
}

test("manager steps › sent once the chat completed, it says to write there first, and an approval already given is kept", async () => {
  const w = await world();
  const { stepId } = (await w.propose([GMAIL])).managerStep!;
  const send = () => call(router.tools.sendSetupStep, { runId: w.runId, stepId, managerId: "mia" }, { context: w.lea });
  expect(await tickQuiet(w)).toBe("succeeded");
  await expect(send()).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("Send a message in it") });
  await w.lea.engine.sendChat(w.runId, "I'm back.");
  await send();
  // Approved, then the process gone before the items were made, and the chat completed since: the approval waits for the chat.
  const [approval] = await w.db.select({ id: questions.id }).from(questions).where(isNotNull(questions.proposalId));
  await w.mia.engine.answer(approval!.id, { kind: "permission", decision: "allow" }, { type: "user", userId: "mia" });
  await w.db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, w.runId));
  await expect(send()).rejects.toMatchObject({ message: expect.stringContaining("Send a message in it") });
  const [step] = await w.db.select({ manager: setupSteps.manager }).from(setupSteps);
  expect(step!.manager!.stopped).toBeUndefined();
  await w.db.update(runs).set({ status: "running" }).where(eq(runs.id, w.runId));
  await send();
  expect(await w.db.select({ state: setupSteps.state }).from(setupSteps)).toEqual([{ state: "done" }]);
});

test("manager steps › sent once a conversation held in an AI host ended, it says so and advises no message, which nobody can send there", async () => {
  const w = await world();
  const { stepId } = (await w.propose([GMAIL])).managerStep!;
  await w.db
    .update(runs)
    .set({ status: "succeeded", trigger: sql`jsonb_set(${runs.trigger}, '{type}', '"connector"')` })
    .where(eq(runs.id, w.runId));
  await expect(call(router.tools.sendSetupStep, { runId: w.runId, stepId, managerId: "mia" }, { context: w.lea })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "This conversation is over.",
  });
});

test("manager steps › a chat quiet for long isn't completed between a manager's approval and the making of its items", async () => {
  const w = await world();
  const { stepId } = (await w.propose([GMAIL])).managerStep!;
  expect(await w.tool("setup_steps", { send: { stepId, to: "mia" } })).toMatchObject({ ok: true });
  const [approval] = await w.db.select({ id: questions.id }).from(questions).where(isNotNull(questions.proposalId));
  await w.mia.engine.answer(approval!.id, { kind: "permission", decision: "allow" }, { type: "user", userId: "mia" });
  expect(await tickQuiet(w)).toBe("running");
  await applyManagerStep(w.mia, approval!.id);
  expect(await w.db.select({ state: setupSteps.state }).from(setupSteps)).toEqual([{ state: "done" }]);
});

test("manager steps › outside a chat, a member's Job is refused every item only a manager may approve, naming who can", async () => {
  const w = await world();
  const trigger = await call(
    router.triggers.create,
    { agentId: w.job.agentId, name: "Press", instructions: "Help.", config: { kind: "manual", placement: "button" } },
    { context: w.owner },
  );
  const start = async (context: typeof w.lea) => ({
    ...w.job,
    ownerId: context.ownerId,
    runId: (await call(router.jobs.start, { triggerId: trigger.id }, { context })).runId,
  });
  const ask = { outcome: "Mail", difference: "Mail is answered.", items: [{ tool: "tables_create", input: { name: "Leads" } }, GMAIL] };
  expect(await callPlatformTool(w.lea, await start(w.lea), "propose", ask)).toEqual({
    ok: false,
    error: expect.stringMatching(/^Item 2 \(tools_add_from_catalog\): Only a person who manages the workspace can approve this.*: Ada, mia\./),
  });
  expect(await w.db.select().from(proposals)).toEqual([]);
  // A manager's own Job proposes it as before.
  expect(await callPlatformTool(w.mia, await start(w.mia), "propose", ask)).toMatchObject({ ok: true });
});

test("manager steps › sending a step that isn't one of the conversation's names nobody", async () => {
  const w = await world();
  const sent = await w.tool("setup_steps", { send: { stepId: "step_none", to: "nobody" } });
  expect(sent).toMatchObject({ ok: false });
  expect(JSON.stringify(sent)).not.toMatch(/Ada|mia|lea/);
});

test("manager steps › a member who holds an item's permission approves it: their Job proposes it, and they are named among who can", async () => {
  const w = await world();
  const trigger = await call(
    router.triggers.create,
    { agentId: w.job.agentId, name: "Press", instructions: "Help.", config: { kind: "manual", placement: "button" } },
    { context: w.owner },
  );
  const start = async (context: typeof w.lea) => ({
    ...w.job,
    ownerId: context.ownerId,
    runId: (await call(router.jobs.start, { triggerId: trigger.id }, { context })).runId,
  });
  const ask = { outcome: "Mail", difference: "Mail is answered.", items: [{ tool: "tables_create", input: { name: "Leads" } }, GMAIL] };
  await w.db.insert(teams).values({ id: "team_mail", workspaceId: w.owner.workspaceId, name: "Mail" });
  await w.db.insert(teamMembers).values({ teamId: "team_mail", userId: w.lea.ownerId });
  // Another permission is not enough.
  await w.db.insert(teamPermissions).values({ teamId: "team_mail", permission: "budgets" });
  expect(await callPlatformTool(w.lea, await start(w.lea), "propose", ask)).toMatchObject({ ok: false });
  await w.db.insert(teamPermissions).values({ teamId: "team_mail", permission: "tools" });
  expect(await callPlatformTool(w.lea, await start(w.lea), "propose", ask)).toMatchObject({ ok: true });
  expect((await managerNames(w.db, (await start(w.owner)).runId, ["tools"])).sort()).toEqual(["Ada", "lea", "mia"]);
  expect((await managerNames(w.db, (await start(w.owner)).runId, ["tools", "teams"])).sort()).toEqual(["Ada", "mia"]);
});

test("manager steps › an agent kept as a draft keeps whom it asks, and what a draft can't hold is named in the result and on the card", async () => {
  const w = await world();
  const routing = { consultMode: "auto", escalateMode: "auto", preferAgents: true };
  const mailer = { name: "Mailer", harnessId: w.harness.id, systemPrompt: "Answer mail.", toolIds: [{ $item: 0 }], skillPackageIds: [], ...routing };
  const made = (await w.tool("propose", {
    outcome: "Mail",
    difference: "Mail is answered.",
    items: [GMAIL, { tool: "agents_create", input: { ...mailer, model: "opus", effort: null, consults: [{ agentId: w.job.agentId }] } }],
  })) as { output: { proposalId: string; next: string } };
  expect(made).toMatchObject({ output: { managerStep: { drafted: ["Mailer"], notKept: [{ agent: "Mailer", fields: ["model", "consults"] }] } } });
  expect(made.output.next).toContain("Mailer's model, consults");
  const [item] = (await proposalView(w.db, w.lea.ownerId, made.output.proposalId))!.items;
  expect(item).toMatchObject({ tool: "agents_draft", input: routing, shown: { notKept: ["model", "consults"] } });
  // An agent a draft holds whole says nothing more.
  expect((await w.propose([GMAIL, { tool: "agents_create", input: mailer }])).managerStep).toMatchObject({ drafted: ["Mailer"], notKept: [] });
});

/** A workflow of the owner's, "Refunds" at version 2 ("Refund."), and a member's proposal of its save with Gmail, for a manager. */
async function savedThroughStep() {
  const w = await world();
  const { id } = await call(router.workflows.create, { name: "Refunds" }, { context: w.owner });
  const def = (prompt: string, toolId?: unknown) => ({
    trigger: { type: "manual" as const, field: { id: "n_start", key: "start", type: "button" as const, label: "Start" } },
    steps: [
      { id: "n_agent", key: "refund", type: "agent" as const, name: "Refund", agentId: w.job.agentId, prompt },
      ...(toolId ? [{ id: "n_mail", key: "mail", type: "tool" as const, name: "Mail", toolId: toolId as string, action: "list_labels", inputs: [] }] : []),
    ],
    edges: [{ from: "n_start", to: "n_agent" }, ...(toolId ? [{ from: "n_agent", to: "n_mail" }] : [])],
  });
  const save = (prompt: string) => call(router.workflows.update, { id, name: "Refunds", def: def(prompt) }, { context: w.owner });
  const now = async () => {
    const { version, def } = await call(router.workflows.get, { id }, { context: w.owner });
    return { version, prompt: (def.steps[0] as { prompt: string }).prompt };
  };
  await save("Refund.");
  const items = [GMAIL, { tool: "workflows_save", input: { id, name: "Refunds", def: def("Refund at once.", { $item: 0 }) } }];
  const { stepId } = (await w.propose(items)).managerStep!;
  const send = () => w.tool("setup_steps", { send: { stepId, to: "mia" } });
  const approve = async () => {
    const [approval] = await w.db.select({ id: questions.id }).from(questions).where(eq(questions.status, "pending"));
    await call(router.questions.answer, { questionId: approval!.id, answer: { kind: "permission", decision: "allow" } }, { context: w.mia });
  };
  return { ...w, items, stepId, save, now, send, approve };
}

test("manager steps › a workflow's save goes through a manager's step while nobody changed the workflow", async () => {
  const w = await savedThroughStep();
  expect(await w.send()).toMatchObject({ ok: true });
  await w.approve();
  expect(await w.now()).toEqual({ version: 3, prompt: "Refund at once." });
});

test("manager steps › a workflow changed between a save's proposal and its sending keeps that change: the step isn't sent until proposed again", async () => {
  const w = await savedThroughStep();
  await w.save("Never refund more than 50 euros.");
  expect(await w.send()).toMatchObject({ ok: false, error: expect.stringContaining("changed since") });
  expect(await w.db.select().from(questions)).toEqual([]);
  // Proposed again, over the workflow as it is now: the new step replaces the old one, and goes through.
  const again = (await w.propose(w.items)).managerStep!.stepId;
  expect((await w.read()).asked.map((s) => s.id)).toEqual([again]);
  expect(await w.tool("setup_steps", { send: { stepId: again, to: "mia" } })).toMatchObject({ ok: true });
  await w.approve();
  expect(await w.now()).toEqual({ version: 4, prompt: "Refund at once." });
});

test("manager steps › a workflow changed while its save's Approval waits keeps that change, however often the step is sent", async () => {
  const w = await savedThroughStep();
  expect(await w.send()).toMatchObject({ ok: true });
  await w.save("Never refund more than 50 euros.");
  await w.approve();
  // Gmail was made, the save refused: what is left is still the save of the version it was proposed over.
  expect(await w.now()).toEqual({ version: 3, prompt: "Never refund more than 50 euros." });
  expect(await w.send()).toMatchObject({ ok: false, error: expect.stringContaining("changed since") });
  expect(await w.now()).toEqual({ version: 3, prompt: "Never refund more than 50 euros." });
});

/** An agent of the member's own to make, with a trigger on Gmail's polls, which goes to the manager's step with Gmail. */
const polled = (harnessId: string, name: string, at = 0) => [
  { tool: "agents_create", input: { name, harnessId, systemPrompt: "Answer mail." } },
  GMAIL,
  {
    tool: "triggers_create",
    input: {
      agentId: { $item: at },
      name: "New mail",
      instructions: "Answer it.",
      config: { kind: "poll", toolId: { $item: at + 1 }, action: "search_threads", arguments: {}, itemsPath: "threads", idPath: "id", interval: 300 },
    },
  },
];

test("manager steps › a held trigger's change sent to a manager is still one proposed before the hold", async () => {
  const w = await world();
  const watch = { agentId: w.job.agentId, name: "Calls", instructions: "Work.", config: { kind: "webhook" as const } };
  const [before, during] = [await call(router.triggers.create, watch, { context: w.owner }), await call(router.triggers.create, watch, { context: w.owner })];
  const { heldAt } = (await call(router.triggers.hold, { id: during.id }, { context: w.owner })) as { heldAt: Date };
  // Each names what the manager's item makes, so it goes with it in the step.
  const moved = (id: string) => ({
    tool: "triggers_update",
    input: { id, config: { kind: "poll", toolId: { $item: 0 }, action: "list", arguments: {}, itemsPath: "", idPath: "id", interval: 60 } },
  });
  const made = await w.propose([GMAIL, moved(before.id), moved(during.id)]);
  await call(router.triggers.hold, { id: before.id }, { context: w.owner });
  expect(await w.tool("setup_steps", { send: { stepId: made.managerStep!.stepId, to: "mia" } })).toMatchObject({ ok: true });
  const [sent] = await w.db.select({ items: proposals.items }).from(proposals).where(eq(proposals.status, "asked"));
  expect(sent!.items.map((i) => i.overHold)).toEqual([undefined, undefined, heldAt.toISOString()]);
});

test("manager steps › the same setup proposed for another agent leaves the first agent's step, made or not", async () => {
  const w = await world();
  const mailer = await w.propose(polled(w.harness.id, "Mailer"));
  const billing = await w.propose(polled(w.harness.id, "Billing"));
  const ids = [mailer.managerStep!.stepId, billing.managerStep!.stepId];
  expect((await w.read()).asked.map((s) => s.id)).toEqual(ids);
  // Mailer made, its step not sent yet.
  await w.db.update(proposals).set({ status: "approved" }).where(eq(proposals.id, mailer.proposalId!));
  expect(await w.tool("proposal_apply", { proposalId: mailer.proposalId })).toMatchObject({ ok: true });
  const support = await w.propose(polled(w.harness.id, "Support"));
  expect((await w.read()).asked.map((s) => s.id)).toEqual([...ids, support.managerStep!.stepId]);
  expect(await w.tool("setup_steps", { send: { stepId: ids[0], to: "mia" } })).toMatchObject({ ok: true });
});

test("manager steps › a setup revised before it was asked for replaces its step, though its items moved", async () => {
  const w = await world();
  await w.propose(polled(w.harness.id, "Mailer"));
  const { stepId } = (await w.propose([BUDGET, ...polled(w.harness.id, "Mailer", 1)])).managerStep!;
  expect((await w.read()).asked.map((s) => s.id)).toEqual([stepId]);
});

test("manager steps › what is left of a step is replaced once proposed again by the ids of what was made", async () => {
  const w = await world();
  const made = await w.propose(polled(w.harness.id, "Mailer"));
  await w.db.update(proposals).set({ status: "approved" }).where(eq(proposals.id, made.proposalId!));
  expect(await w.tool("proposal_apply", { proposalId: made.proposalId })).toMatchObject({ ok: true });
  const [mailer] = await w.db.select({ id: agents.id }).from(agents).where(eq(agents.name, "Mailer"));
  const [, gmail, trigger] = polled(w.harness.id, "Mailer");
  const input = { ...trigger!.input, agentId: mailer!.id, config: { ...(trigger!.input as { config: object }).config, toolId: { $item: 0 } } };
  const { stepId } = (await w.propose([gmail, { ...trigger, input }])).managerStep!;
  expect((await w.read()).asked.map((s) => s.id)).toEqual([stepId]);
});
