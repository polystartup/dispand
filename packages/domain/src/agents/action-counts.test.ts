import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { recordToolCall } from "../audit/tool-call.ts";
import { audit, organizations, questions, runs, tools, type AnsweredBy } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";

const DAY_MS = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);
const NOTHING = { asked: 0, allowed: 0, declined: 0, people: 0, ran: 0 };

/** Two agents with the tools Mail and Notes, both by URL, and one with a runner tool; each with a Job. */
async function setup() {
  const context = await ownerContext();
  const { db, ownerId, workspaceId } = context;
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "CLI", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const actions = ["send", "search"].map((name) => ({ name, description: "", inputSchema: {} }));
  await db.insert(tools).values([
    { id: "mail", ownerId, workspaceId, name: "Mail", kind: "http", url: "https://mail.example.com/mcp", actions },
    { id: "notes", ownerId, workspaceId, name: "Notes", kind: "http", url: "https://notes.example.com/mcp", actions },
    { id: "local", ownerId, workspaceId, name: "Local", kind: "runner", runnerId, runnerTool: "local", actions },
  ]);
  const agentOf = async (name: string) =>
    (await call(router.agents.create, { name, harnessId: harness.id, systemPrompt: "", toolIds: ["mail", "notes", "local"] }, { context })).id;
  const [clerk, other] = [await agentOf("Clerk"), await agentOf("Other")];
  const run = (id: string, agentId: string, conversationId: string | null = null) =>
    db.insert(runs).values({ id, workspaceId, ownerId, agentId, source: "agent", version: 0, status: "running", conversationId });
  await run("run_clerk", clerk);
  await run("run_private", clerk, "run_private");
  await run("run_other", other);

  let n = 0;
  type Asked = { runId?: string; toolId?: string; action?: string; decision?: "allow" | "allow-always" | "deny"; by?: AnsweredBy | null; at?: Date };
  const ask = ({ runId = "run_clerk", toolId = "mail", action = "send", decision, by = { type: "user", userId: ownerId }, at }: Asked = {}) =>
    db.insert(questions).values({
      id: `q_${n++}`,
      ownerId,
      runId,
      placement: "notifications",
      kind: "approval",
      payload: { kind: "permission", toolName: `mcp__job_tools__${toolId}_${action}`, input: { to: "sentinel" }, canAlwaysAllow: false },
      about: { tool: toolId, toolId, action, description: "" },
      ...(at ? { createdAt: at } : {}),
      ...(decision
        ? { status: "answered" as const, answer: { kind: "permission" as const, decision }, answeredBy: by, answeredAt: new Date() }
        : { status: "pending" as const }),
    });
  const ran = (outcome: Parameters<typeof recordToolCall>[4], { agentId = clerk, runId = "run_clerk", toolId = "mail", action = "send" } = {}) =>
    recordToolCall(db, { ownerId, runId, agentId }, { id: toolId, name: toolId, workspaceId }, action, outcome);
  const read = async (toolId = "mail", action = "send") =>
    (await call(router.agents.toolAsk, { id: clerk }, { context })).find((t) => t.toolId === toolId)!.actions.find((a) => a.name === action)!.last30Days;
  return { context, db, clerk, other, ask, ran, read };
}
const OK = { ok: true, result: { isError: false } } as const;

test("an action's questions of the last 30 days are counted: allowed, declined, unanswered, and how many people answered", async () => {
  const s = await setup();
  expect(await s.read()).toEqual(NOTHING);
  await s.ask({ decision: "allow" });
  await s.ask({ decision: "allow-always" });
  await s.ask({ decision: "deny", by: { type: "user", userId: "someone_else" } });
  await s.ask();
  // Answered before who answered was recorded: an answer, by nobody known.
  await s.ask({ decision: "allow", by: null });
  // Written in the conversation instead: a decline, by that person.
  await s.ask({ decision: "deny", by: { type: "user", userId: "someone_else", replied: true } });
  expect(await s.read()).toEqual({ asked: 6, allowed: 3, declined: 2, people: 2, ran: 0 });
});

test("another agent's, tool's or action's questions, those past 30 days and a CLI's own commands aren't counted", async () => {
  const s = await setup();
  await s.ask({ runId: "run_other", decision: "allow" });
  await s.ask({ toolId: "notes", decision: "allow" });
  await s.ask({ action: "search", decision: "deny" });
  await s.ask({ at: daysAgo(31), decision: "allow" });
  await s.ask({ at: daysAgo(29), decision: "allow" });
  await s.ask({ decision: "allow" });
  await s.db.update(questions).set({ about: null }).where(eq(questions.id, "q_5"));
  expect(await s.read()).toEqual({ ...NOTHING, asked: 1, allowed: 1, people: 1 });
  expect(await s.read("notes")).toEqual({ ...NOTHING, asked: 1, allowed: 1, people: 1 });
  expect(await s.read("mail", "search")).toEqual({ ...NOTHING, asked: 1, declined: 1, people: 1 });
});

test("calls made without asking are counted from the Audit, failed ones too: not one a person allowed, refused, of another agent or past 30 days", async () => {
  const s = await setup();
  await s.ran({ ...OK, asked: false });
  await s.ran({ ok: false, asked: false });
  await s.ran({ ...OK, asked: true });
  await s.ran("not-approved");
  await s.ran({ ...OK, asked: false }, { agentId: s.other, runId: "run_other" });
  await s.ran({ ...OK, asked: false }, { toolId: "notes" });
  expect(await s.read()).toEqual({ ...NOTHING, ran: 2 });
  expect(await s.read("notes")).toEqual({ ...NOTHING, ran: 1 });
  await s.db.update(audit).set({ at: daysAgo(31) });
  expect(await s.read()).toEqual(NOTHING);
});

test("what can't be known isn't given as a count: a runner tool's calls leave no row, and an older row doesn't say if its call asked", async () => {
  const s = await setup();
  await s.ask({ toolId: "local", decision: "allow" });
  expect(await s.read("local")).toEqual({ asked: 1, allowed: 1, declined: 0, people: 1, ran: null });
  await s.ran({ ...OK, asked: false });
  await s.ran({ ...OK, asked: false }, { action: "search" });
  await s.db
    .update(audit)
    .set({ details: { toolId: "mail", toolName: "mail", action: "search" } })
    .where(eq(audit.action, "tool.call"));
  expect(await s.read("mail", "search")).toEqual({ ...NOTHING, ran: null });
});

test("calls aren't counted once the Audit is kept for less than the 30 days: the rows already deleted would read as calls never made", async () => {
  const s = await setup();
  await s.ask({ decision: "allow" });
  await s.ran({ ...OK, asked: false });
  await s.db.update(organizations).set({ auditRetentionDays: 30 });
  expect(await s.read()).toMatchObject({ asked: 1, ran: 1 });
  await s.db.update(organizations).set({ auditRetentionDays: 29 });
  expect(await s.read()).toMatchObject({ asked: 1, ran: null });
  expect(await s.read("notes")).toEqual({ ...NOTHING, ran: null });
});

test("a private conversation's counts, for a member who can't open it, as numbers only", async () => {
  const s = await setup();
  await s.ask({ runId: "run_private", decision: "allow" });
  await s.ran({ ...OK, asked: false }, { runId: "run_private" });
  const member = await personContext(s.context, "bo", "member");
  await expect(call(router.jobs.get, { id: "run_private" }, { context: member })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const telemetry = await captureTelemetry();
  onTestFinished(telemetry.stop);
  const listed = await call(router.agents.toolAsk, { id: s.clerk }, { context: member });
  expect(listed.find((t) => t.toolId === "mail")!.actions.find((a) => a.name === "send")!.last30Days).toEqual({
    asked: 1,
    allowed: 1,
    declined: 0,
    people: 1,
    ran: 1,
  });
  for (const hidden of ["sentinel", "run_private", s.context.ownerId]) expect(JSON.stringify(listed)).not.toContain(hidden);
  expect(telemetry.spans().find((span) => span.name === "agents.action_counts")!.attributes).toMatchObject({ "dispand.agent.id": s.clerk });
});
