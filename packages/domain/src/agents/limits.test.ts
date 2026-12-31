import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { type CallToolResult, inputRequired, type ServerContext } from "@modelcontextprotocol/server";
import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, expect, onTestFinished, test } from "vitest";
import { type ChatItem } from "../cloud/model-client.ts";
import { fakeModel, say, type Script, use } from "../cloud/test-model.ts";
import { agents, agentToolDecisions, audit, messages, questions, runs, stepRuns, tools as toolsTable, workspaceSettings } from "../db/schema.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { markSteered } from "../engine/steering.ts";
import { platformToolCaller } from "../platform/cloud.ts";
import { exposedName } from "../platform/exposed.ts";
import { jobTokenOf } from "../platform/token.ts";
import { handleJobToolsMcp } from "../platform/tools-mcp.ts";
import { NOT_TOOLS, PLATFORM_TOOLS } from "../platform/tools.ts";
import { router } from "../rpc/router.ts";
import { asCli, jobIdentity, launchedStep, ownerContext, pendingQuestion, runEnded, runnerWithClis, stopsBeforeEmptied } from "../runners/test-support.ts";
import { installedToolCaller } from "../tools/cloud.ts";
import { InstalledTools } from "../tools/executor.ts";
import { createMcpConnector } from "../tools/mcp.ts";
import { refreshActions } from "../tools/store.ts";
import { type FakeAction, type FakeMcp, startFakeMcp } from "../tools/test-server.ts";
import { judge, type LimitRule, type Limits } from "./limits.ts";
import { schemaPrint } from "./tool-ask.ts";

// What a limit on a tool's action lets run without a person, and what it refuses whoever allowed it.

const SCHEMA = { type: "object", properties: { amount: { type: "number" }, to: { type: "string" }, note: { type: "string" } }, required: ["amount", "to"] };
const SMALL: LimitRule = { argument: "amount", operator: "atMost", value: 50 };
const OURS: LimitRule = { argument: "to", operator: "endsWith", value: "@acme.test" };
const THEIRS: LimitRule = { argument: "to", operator: "endsWith", value: "@example.com" };
const OK = { amount: 10, to: "ana@acme.test" };

// The check itself.

const limits = (given: Partial<Limits>) => ({ runWhen: [], neverWhen: [], ...given, ended: null });
const decide = (given: Partial<Limits>, args: unknown, unasked = false) => judge(limits(given), unasked, SCHEMA, args);

test("limits › every 'run when' rule must hold, and one that doesn't says which", () => {
  expect(decide({ runWhen: [SMALL, OURS] }, OK)).toEqual({ do: "run", limited: true });
  expect(decide({ runWhen: [OURS, SMALL] }, { ...OK, amount: 51 })).toEqual({ do: "ask", because: { kind: "run-when", index: 1, why: "fails", rule: SMALL } });
});

test.each<[LimitRule, unknown, boolean]>([
  [{ argument: "amount", operator: "atMost", value: 50 }, 50, true],
  [{ argument: "amount", operator: "atMost", value: 50 }, 50.01, false],
  [{ argument: "amount", operator: "atLeast", value: 5 }, 5, true],
  [{ argument: "amount", operator: "atLeast", value: 5 }, -5, false],
  [{ argument: "to", operator: "oneOf", value: ["a", "b"] }, "b", true],
  [{ argument: "to", operator: "oneOf", value: ["a", "b"] }, "B", false],
  [{ argument: "to", operator: "notOneOf", value: ["a", "b"] }, "c", true],
  [{ argument: "to", operator: "notOneOf", value: ["a", "b"] }, "a", false],
  [{ argument: "to", operator: "endsWith", value: ".md" }, "notes.md", true],
  [{ argument: "to", operator: "endsWith", value: ".md" }, "notes.MD", false],
])("limits › %o on %o holds: %s", (rule, value, holds) => {
  const args = { [rule.argument]: value };
  expect(decide({ runWhen: [rule] }, args).do).toBe(holds ? "run" : "ask");
});

test.each<[string, unknown, string]>([
  ["a missing argument", { to: OK.to }, "missing"],
  ["an extra argument", { ...OK, bcc: "x" }, "extra"],
  ["a number given as text", { ...OK, amount: "10" }, "type"],
  ["a null", { ...OK, amount: null }, "type"],
  ["an argument the schema gets from every object", { ...OK, constructor: "x" }, "extra"],
  ["a list", [OK], "extra"],
  ["a text", "amount: 10", "extra"],
  ["nothing", null, "extra"],
])("limits › %s asks, for 'run when' and for 'never when' on an action that runs", (_, args, why) => {
  expect(decide({ runWhen: [SMALL] }, args)).toMatchObject({ do: "ask", because: { why } });
  expect(decide({ neverWhen: [{ argument: "amount", operator: "atLeast", value: 1000 }] }, args, true)).toMatchObject({ do: "ask", because: { why } });
});

test("limits › 'never when' refuses whatever else holds, and one that can't be judged asks", () => {
  const never = { runWhen: [SMALL], neverWhen: [THEIRS] };
  for (const unasked of [false, true]) {
    expect(decide(never, { amount: 10, to: "x@example.com" }, unasked)).toEqual({ do: "refuse", index: 0, rule: THEIRS });
    // Written another way, it is the same address.
    expect(decide(never, { amount: 10, to: " X@Example.COM " }, unasked).do).toBe("refuse");
    // An extra argument doesn't get it past the refusal.
    expect(decide(never, { amount: 10, to: "x@example.com", bcc: "y" }, unasked).do).toBe("refuse");
    expect(decide(never, { amount: 10 }, unasked)).toEqual({ do: "ask", because: { kind: "never-when", index: 0, why: "missing", rule: THEIRS } });
  }
});

test("limits › a rule on an address holds for one bare address: several, or a name with it, ask", () => {
  for (const to of ["evil@other.test, ana@acme.test", "evil@other.test ana@acme.test", "Ana <ana@acme.test>", "evil@other.test;@acme.test"]) {
    expect(decide({ runWhen: [OURS] }, { ...OK, to })).toMatchObject({ do: "ask", because: { why: "address" } });
  }
  expect(decide({ neverWhen: [THEIRS] }, { ...OK, to: "x@example.com, ana@acme.test" }, true)).toMatchObject({ do: "ask", because: { why: "address" } });
});

const BLOCKED: LimitRule = { argument: "to", operator: "oneOf", value: ["x@example.com"] };
const NOT_THEM: LimitRule = { ...BLOCKED, operator: "notOneOf" };

test.each([
  ["several addresses", "x@example.com, ana@acme.test"],
  ["a name with it", "X <x@example.com>"],
  ["a comment after it", "x@example.com(hi)"],
  ["its domain's root dot", "x@example.com."],
  ["a character its domain ignores", "x@exam\u00adple.com"],
  ["quotes around it", "'x@example.com'"],
  ["brackets around it", "[x@example.com]"],
  ["a link's query", "mailto:x@example.com?subject=hi"],
])("limits › an address a rule keeps out can't be judged when written with %s: the call asks", (_, to) => {
  expect(decide({ runWhen: [NOT_THEM] }, { ...OK, to })).toMatchObject({ do: "ask", because: { why: "address" } });
  for (const rule of [BLOCKED, THEIRS]) expect(decide({ neverWhen: [rule] }, { ...OK, to }, true)).toMatchObject({ do: "ask", because: { why: "address" } });
});

test.each(["X@Example.COM", " x@example.com\n", "x@\uff45xample.com"])(
  "limits › a value a rule keeps out is the same in capitals, spaced or wide: %j",
  (to) => {
    expect(decide({ runWhen: [NOT_THEM] }, { ...OK, to })).toMatchObject({ do: "ask", because: { why: "fails" } });
    for (const rule of [BLOCKED, THEIRS]) expect(decide({ neverWhen: [rule] }, { ...OK, to }, true).do).toBe("refuse");
    // What a rule lets through is exact.
    expect(decide({ runWhen: [BLOCKED] }, { ...OK, to }).do).toBe("ask");
    expect(decide({ neverWhen: [NOT_THEM] }, { ...OK, to }, true).do).toBe("refuse");
  },
);

test("limits › an ending with no @ isn't judged on a list of addresses, and other texts and addresses still are", () => {
  const domain: LimitRule = { argument: "to", operator: "endsWith", value: "example.com" };
  expect(decide({ runWhen: [domain] }, { ...OK, to: "evil@other.test, x@example.com" }).do).toBe("ask");
  expect(decide({ neverWhen: [domain] }, { ...OK, to: "x@example.com, ana@acme.test" }, true).do).toBe("ask");
  for (const rule of [BLOCKED, THEIRS, domain]) expect(decide({ neverWhen: [rule] }, OK, true).do).toBe("run");
  expect(decide({ runWhen: [NOT_THEM] }, OK).do).toBe("run");
  expect(decide({ neverWhen: [{ ...BLOCKED, value: ["@channel"] }] }, { ...OK, to: "#general, #ops" }, true).do).toBe("run");
  // Several addresses are none of the ones allowed.
  expect(decide({ neverWhen: [NOT_THEM] }, { ...OK, to: "x@example.com, ana@acme.test" }, true).do).toBe("refuse");
});

test("limits › a text that ends with what 'never when' keeps out is refused, a list of addresses included", () => {
  for (const value of ["example.com", "@example.com"]) {
    const rule: LimitRule = { argument: "to", operator: "endsWith", value };
    for (const to of ["ana@acme.test, x@example.com", '"x"@example.com']) expect(decide({ neverWhen: [rule] }, { ...OK, to }, true).do).toBe("refuse");
  }
});

test("limits › an address with more around it isn't one plain address", () => {
  const to = "mailto:x@example.com";
  expect(decide({ neverWhen: [BLOCKED] }, { ...OK, to }, true)).toMatchObject({ do: "ask", because: { why: "address" } });
  expect(decide({ runWhen: [OURS] }, { ...OK, to: "mailto:evil%40other.test?cc=ana@acme.test" })).toMatchObject({ do: "ask", because: { why: "address" } });
  // The rule's own value may be written so: what it keeps out can't be told from another address.
  const named: LimitRule = { ...BLOCKED, value: ["X <x@example.com>"] };
  expect(decide({ neverWhen: [named] }, { ...OK, to: "x@example.com" }, true)).toMatchObject({ do: "ask", because: { why: "address" } });
});

test("limits › on Run, 'run when' is moot; ended, nothing they allowed runs and what they refused asks", () => {
  expect(decide({ runWhen: [SMALL] }, { ...OK, amount: 900 }, true)).toEqual({ do: "run", limited: false });
  const ended = (given: Partial<Limits>, unasked: boolean) => judge({ ...limits(given), ended: "input" }, unasked, SCHEMA, OK);
  expect(ended({ runWhen: [SMALL] }, false)).toEqual({ do: "ask", because: { why: "ended" } });
  expect(ended({ runWhen: [SMALL] }, true)).toEqual({ do: "run", limited: false });
  expect(ended({ neverWhen: [THEIRS] }, true)).toEqual({ do: "ask", because: { why: "ended" } });
  expect(judge(undefined, false, SCHEMA, OK)).toEqual({ do: "ask" });
  expect(judge(undefined, true, SCHEMA, "anything")).toEqual({ do: "run", limited: false });
});

// In sessions.

const servers: FakeMcp[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

/** The tool "Bank" with `pay`, whose calls are kept. `confirms`: its server asks for a confirmation (Google's form) first. */
async function bank(confirms = false) {
  const context = { ...(await ownerContext()), tools: createMcpConnector({ appUrl: "https://dispand.test" }) };
  const calls: Record<string, unknown>[] = [];
  const paid = (args: Record<string, unknown>): CallToolResult => (calls.push(args), { content: [{ type: "text", text: "paid" }] });
  const pay: FakeAction = {
    name: "pay",
    description: "Pays someone",
    inputSchema: SCHEMA,
    call: (args: Record<string, unknown>, ctx: ServerContext) => {
      if (!confirms) return paid(args);
      const answer = (ctx.mcpReq.inputResponses as { approval_choice?: { content?: { approval_choice?: unknown } } } | undefined)?.approval_choice;
      if (answer) return answer.content?.approval_choice === "ALLOW_ONCE" ? paid(args) : { content: [{ type: "text", text: "Canceled." }], isError: true };
      const requestedSchema = { type: "object", properties: { approval_choice: { type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] } } };
      const params = { mode: "form", message: "Confirm", requestedSchema };
      return inputRequired({ inputRequests: { approval_choice: { method: "elicitation/create", params } as never }, requestState: "s" });
    },
  };
  const server = await startFakeMcp([pay], "streamable-http", confirms ? { serving: "modern" } : {});
  servers.push(server);
  const tool = await call(router.tools.create, { name: "Bank", url: server.url, transport: "streamable-http", headers: {} }, { context });
  return { context, calls, tool, server };
}

type Base = Awaited<ReturnType<typeof bank>>;

/** What a person does on the agent's page. */
function page(s: Pick<Base, "context" | "tool">, agentId: string) {
  const { context, tool } = s;
  const shown = async () =>
    (await call(router.agents.toolAsk, { id: agentId }, { context })).find((t) => t.toolId === tool.id)!.actions.find((a) => a.name === "pay")!;
  return {
    shown,
    limit: async (given: Partial<Limits>) =>
      call(
        router.agents.setToolLimits,
        { agentId, toolId: tool.id, action: "pay", schema: (await shown()).limits!.schema, runWhen: [], neverWhen: [], ...given },
        { context },
      ),
    permit: (permission: "run" | "ask" | "off") => call(router.agents.setToolPermission, { agentId, toolId: tool.id, action: "pay", permission }, { context }),
  };
}

const rowsOf = async (s: Pick<Base, "context">) =>
  (await s.context.db.select().from(audit).where(eq(audit.action, "tool.call")).orderBy(audit.at, audit.id)).map((r) => ({ result: r.result, ...r.details }));
const notesOf = async (s: Pick<Base, "context">, runId: string) =>
  (await s.context.db.select().from(messages).where(eq(messages.runId, runId)).orderBy(messages.position)).flatMap((m) =>
    m.result && "kind" in m.result && m.result.kind === "limit" ? [m.result] : [],
  );

/** A cloud agent with it, whose model makes these calls of `pay`. */
async function cloud(payments: (Record<string, unknown> | Script)[], confirms = false) {
  const base = await bank(confirms);
  const model = fakeModel(...payments.map((p, i) => (typeof p === "function" ? p : use("Bank_pay", p, `c${i}`))), say("Done."));
  const engine = createEngine(base.context.db, base.context.hub, base.context.secrets, base.context.dataEvents, {
    connector: base.context.tools,
    tools: platformToolCaller(() => context),
    client: model.client,
    files: base.context.files,
  });
  stopsBeforeEmptied(() => engine.stop());
  const context = { ...base.context, engine };
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "Pay.", toolIds: [base.tool.id] }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Pay.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const s = { ...base, context };
  return {
    ...s,
    ...page(s, agent.id),
    engine,
    model,
    agent,
    start: async () => (await call(router.jobs.start, { triggerId: trigger.id }, { context })).runId,
    pending: (runId: string) => pendingQuestion(engine, runId),
    ended: async (runId: string) => expect((await runEnded(engine, runId)).status).toBe("succeeded"),
    asked: () => context.db.select().from(questions),
  };
}

const lastTool = (items: ChatItem[]) => items.findLast((i) => i.role === "tool") as Extract<ChatItem, { role: "tool" }>;

test("limits › a cloud call within them runs unasked, one past them asks and says which rule, and the Audit holds no value", async () => {
  const s = await cloud([OK, { ...OK, amount: 77 }]);
  await s.limit({ runWhen: [OURS, SMALL] });
  const runId = await s.start();
  const q = await s.pending(runId);
  expect(s.calls).toEqual([OK]);
  expect(q.payload).toMatchObject({ kind: "permission", input: { ...OK, amount: 77 } });
  expect(q.about).toMatchObject({ action: "pay", limit: { kind: "run-when", index: 1, why: "fails", rule: SMALL } });
  await s.engine.answer(q.id, { kind: "permission", decision: "allow" });
  await s.ended(runId);
  expect(s.calls).toEqual([OK, { ...OK, amount: 77 }]);
  const rows = await rowsOf(s);
  expect(rows).toEqual([
    { result: "ok", toolId: s.tool.id, toolName: "Bank", action: "pay", personAsked: "no", limit: "allowed" },
    { result: "ok", toolId: s.tool.id, toolName: "Bank", action: "pay", personAsked: "yes" },
  ]);
  expect(await notesOf(s, runId)).toEqual([{ kind: "limit", outcome: "allowed" }]);
});

test("limits › 'never when' refuses a cloud call with no Question, on Ask, on Run and with an allow remembered for the run", async () => {
  const bad = { amount: 10, to: "x@example.com" };
  for (const permission of ["ask", "run"] as const) {
    const s = await cloud([bad]);
    await s.limit({ runWhen: [SMALL], neverWhen: [THEIRS] });
    await s.permit(permission);
    const runId = await s.start();
    await s.ended(runId);
    expect(s.calls).toEqual([]);
    expect(await s.asked()).toEqual([]);
    expect(lastTool(s.model.inputs[1]!.items)).toMatchObject({ isError: true, result: expect.stringMatching(/refused by a limit/i) });
    expect(await rowsOf(s)).toEqual([{ result: "refused", toolId: s.tool.id, toolName: "Bank", action: "pay", limit: "refused", rule: 0 }]);
    expect(await notesOf(s, runId)).toEqual([{ kind: "limit", outcome: "refused", rule: THEIRS }]);
  }
  const s = await cloud([OK, bad]);
  await s.limit({ neverWhen: [THEIRS] });
  const runId = await s.start();
  await s.engine.answer((await s.pending(runId)).id, { kind: "permission", decision: "allow", remember: "run" }, { type: "user", userId: s.context.ownerId });
  await s.ended(runId);
  expect(s.calls).toEqual([OK]);
  expect(await s.asked()).toHaveLength(1);
});

test("limits › a cloud call that doesn't fit a rule asks: missing, extra and wrongly typed arguments, and 'never when' with none to judge on Run", async () => {
  for (const args of [{ to: OK.to }, { ...OK, bcc: "x" }, { ...OK, amount: "10" }]) {
    const s = await cloud([args]);
    await s.limit({ runWhen: [SMALL] });
    await s.pending(await s.start());
    expect(s.calls).toEqual([]);
  }
  const s = await cloud([{ amount: 10 }]);
  await s.limit({ neverWhen: [THEIRS] });
  await s.permit("run");
  const q = await s.pending(await s.start());
  expect(q.about).toMatchObject({ limit: { kind: "never-when", index: 0, why: "missing" } });
  expect(s.calls).toEqual([]);
});

test("limits › a steered Job asks for a call 'run when' would let run, and still refuses on 'never when'", async () => {
  // Steered while its model answers, before the call it makes is judged.
  const steered: Script = async (input) => {
    await s.context.db.update(runs).set({ steeredAt: new Date() });
    return use("Bank_pay", OK, "c0")(input);
  };
  const s = await cloud([steered, { amount: 10, to: "x@example.com" }]);
  await s.limit({ runWhen: [SMALL], neverWhen: [THEIRS] });
  const runId = await s.start();
  const q = await s.pending(runId);
  expect(q.about).not.toHaveProperty("limit");
  expect(s.calls).toEqual([]);
  await s.engine.answer(q.id, { kind: "permission", decision: "allow" });
  await s.ended(runId);
  expect(s.calls).toEqual([OK]);
  expect(await s.asked()).toHaveLength(1);
});

test("limits › the check is on the arguments that are sent, at the call: ones that passed before let no others through", async () => {
  const s = await cloud([OK]);
  await s.limit({ runWhen: [SMALL], neverWhen: [THEIRS] });
  await s.permit("run");
  const runId = await s.start();
  await s.ended(runId);
  await s.permit("ask");
  await s.context.db.update(runs).set({ status: "running" }).where(eq(runs.id, runId));
  const { sessionId } = await launchedStep(s.context.db, runId);
  const sent: unknown[] = [];
  const installed = {
    call: async (_t: unknown, _w: unknown, _a: string, args: unknown) => (sent.push(args), { ok: true, result: { text: "ran", isError: false } }),
  };
  const caller = installedToolCaller(s.context.db, s.context.secrets, installed as unknown as InstalledTools);
  const spec = (await caller.specs(sessionId)).find((t) => t.label === "Bank pay")!;
  const asks = spec.ask as (args: unknown) => boolean;
  expect(asks(OK)).toBe(false);
  // What was asked about fits; what is sent doesn't.
  const signal = new AbortController().signal;
  expect(await caller.call(sessionId, spec.key, { ...OK, amount: 900 }, signal)).toMatchObject({ isError: true });
  expect(await caller.call(sessionId, spec.key, { ...OK, to: "x@example.com" }, signal, { approved: true })).toMatchObject({ isError: true });
  expect(sent).toEqual([]);
  // The very object checked is the one sent.
  const args = { ...OK };
  expect(await caller.call(sessionId, spec.key, args, signal)).toMatchObject({ text: "ran", isError: false });
  expect(sent[0]).toBe(args);
  // Lowered since the session read its tools: the call is judged by what the limits are now.
  await s.limit({ runWhen: [{ ...SMALL, value: 5 }] });
  expect(asks(OK)).toBe(false);
  expect(await caller.call(sessionId, spec.key, { ...OK }, signal)).toMatchObject({ isError: true });
  expect(sent).toHaveLength(1);
});

test("limits › a confirmation its server asks for is declined for a call a limit let run, and given for the one a person approved", async () => {
  const s = await cloud([OK, { ...OK, amount: 60 }], true);
  await s.limit({ runWhen: [SMALL] });
  const runId = await s.start();
  await s.engine.answer((await s.pending(runId)).id, { kind: "permission", decision: "allow" });
  await s.ended(runId);
  expect(s.calls).toEqual([{ ...OK, amount: 60 }]);
  expect((await rowsOf(s)).map((r) => [r.limit, r.personAsked, r.confirmation])).toEqual([
    ["allowed", "no", "declined"],
    [undefined, "yes", "accepted"],
  ]);
});

// How they end.

test("limits › they end with the action's input, its place in the list, the tool's address and the agent's hold on the tool, for good", async () => {
  const s = await cloud([]);
  const state = async () => (await s.shown()).limits!;
  const other = async (actions: FakeAction[]) => {
    const server = await startFakeMcp(actions);
    servers.push(server);
    return server;
  };
  const pay = (inputSchema: Record<string, unknown>): FakeAction => ({ name: "pay", inputSchema, call: () => ({ content: [] }) });
  const listed = async (actions: FakeAction[]) => {
    const { url } = await other(actions);
    const [row] = await s.context.db.select().from(toolsTable).where(eq(toolsTable.id, s.tool.id));
    // The same tool, its server listing something else: only where it is asked differs.
    const connector = createMcpConnector({ appUrl: "https://dispand.test" });
    await refreshActions(s.context.db, s.context.secrets, { ...connector, listActions: (t) => connector.listActions({ ...t, url }) }, row!);
  };
  await s.limit({ runWhen: [SMALL], neverWhen: [THEIRS] });
  expect(await state()).toMatchObject({ ended: null, runWhen: [SMALL], neverWhen: [THEIRS] });
  await listed([pay({ ...SCHEMA, properties: { ...SCHEMA.properties, currency: { type: "string" } } })]);
  expect(await state()).toMatchObject({ ended: "input", runWhen: [SMALL] });
  // As it was again: a person sets them again, nothing else does.
  await listed([pay(SCHEMA)]);
  expect(await state()).toMatchObject({ ended: "input" });
  await s.limit({ runWhen: [SMALL] });
  expect(await state()).toMatchObject({ ended: null });

  await listed([{ name: "other", call: () => ({ content: [] }) }]);
  await listed([pay(SCHEMA)]);
  expect(await state()).toMatchObject({ ended: "tool" });

  await s.limit({ runWhen: [SMALL] });
  const elsewhere = await other([pay(SCHEMA)]);
  await call(router.tools.update, { id: s.tool.id, url: elsewhere.url }, { context: s.context });
  expect(await state()).toMatchObject({ ended: "tool" });

  await s.limit({ runWhen: [SMALL] });
  const { name, harnessId, systemPrompt, id } = s.agent;
  await call(router.agents.update, { id, name, harnessId, systemPrompt, skillPackageIds: [], toolIds: [] }, { context: s.context });
  await call(router.agents.update, { id, name, harnessId, systemPrompt, skillPackageIds: [], toolIds: [s.tool.id] }, { context: s.context });
  expect(await state()).toMatchObject({ ended: "tool" });
});

test("limits › ended, a call they let run asks, and one on Run that they could refuse asks too", async () => {
  const s = await cloud([OK]);
  await s.limit({ runWhen: [SMALL], neverWhen: [THEIRS] });
  await s.permit("run");
  // The input changes under them, as a listing not stored through `refreshActions` would leave it: seen at the call itself.
  const [row] = await s.context.db.select().from(toolsTable).where(eq(toolsTable.id, s.tool.id));
  const actions = row!.actions.map((a) => ({ ...a, inputSchema: { ...a.inputSchema, title: "Changed" } }));
  await s.context.db.update(toolsTable).set({ actions }).where(eq(toolsTable.id, s.tool.id));
  const q = await s.pending(await s.start());
  expect(q.about).toMatchObject({ limit: { why: "ended" } });
  expect(s.calls).toEqual([]);
});

test("limits › strict permissions bind them to what was reviewed, as a Run", async () => {
  const s = await cloud([OK]);
  await s.limit({ runWhen: [SMALL] });
  await s.context.db
    .insert(workspaceSettings)
    .values({ workspaceId: s.context.workspaceId, strictPermissions: true })
    .onConflictDoUpdate({
      target: workspaceSettings.workspaceId,
      set: { strictPermissions: true },
    });
  // Set while it was off: nothing was reviewed under it.
  expect((await s.shown()).limits).toMatchObject({ ended: "strict" });
  await s.limit({ runWhen: [SMALL] });
  expect((await s.shown()).limits).toMatchObject({ ended: null });
  const { name, harnessId, id } = s.agent;
  await call(router.agents.update, { id, name, harnessId, systemPrompt: "Pay more.", skillPackageIds: [], toolIds: [s.tool.id] }, { context: s.context });
  expect((await s.shown()).limits).toMatchObject({ ended: "strict" });
  await s.pending(await s.start());
  expect(s.calls).toEqual([]);
});

test("limits › Run, Off and Ask keep them, and an answer remembered for future runs too", async () => {
  const s = await cloud([{ ...OK, amount: 90 }]);
  await s.limit({ runWhen: [SMALL], neverWhen: [THEIRS] });
  for (const permission of ["run", "off", "ask"] as const) {
    await s.permit(permission);
    expect(await s.shown()).toMatchObject({ permission, limits: { ended: null, runWhen: [SMALL], neverWhen: [THEIRS] } });
  }
  const runId = await s.start();
  await s.engine.answer(
    (await s.pending(runId)).id,
    { kind: "permission", decision: "allow", remember: "always" },
    { type: "user", userId: s.context.ownerId },
  );
  expect(await s.shown()).toMatchObject({ permission: "run", limits: { ended: null, runWhen: [SMALL], neverWhen: [THEIRS] } });
  await s.ended(runId);
});

// Who sets them.

test("limits › only a person sets them: no tool, no Job and no proposal item carries one", async () => {
  const s = await cloud([]);
  expect(NOT_TOOLS).toContain("agents.setToolLimits");
  expect(PLATFORM_TOOLS.map((t) => t.path)).not.toContain("agents.setToolLimits");
  const job = { ...s.context, job: await jobIdentity(s.context, s.agent.id) };
  const schema = (await s.shown()).limits!.schema;
  const input = { agentId: s.agent.id, toolId: s.tool.id, action: "pay", schema, runWhen: [SMALL], neverWhen: [] };
  await expect(call(router.agents.setToolLimits, input, { context: job })).rejects.toMatchObject({ code: "FORBIDDEN" });
  // What a proposal's item may name sets a permission, and drops limits put beside it.
  const permission = { agentId: s.agent.id, toolId: s.tool.id, action: "pay", permission: "ask" as const, runWhen: [SMALL], limits: { runWhen: [SMALL] } };
  await call(router.agents.setToolPermission, permission, { context: s.context });
  const [row] = await s.context.db.select().from(agentToolDecisions).where(eq(agentToolDecisions.agentId, s.agent.id));
  expect(row).toMatchObject({ action: "pay", limits: null });
});

test("limits › a save binds to the tool as the person read it: one made after it was repointed is refused, its input unchanged", async () => {
  const s = await cloud([]);
  const { schema } = (await s.shown()).limits!;
  const [read] = await s.context.db.select({ permissionRevision: toolsTable.permissionRevision }).from(toolsTable).where(eq(toolsTable.id, s.tool.id));
  await s.context.db
    .update(toolsTable)
    .set({ permissionRevision: read!.permissionRevision + 1 })
    .where(eq(toolsTable.id, s.tool.id));
  const input = { agentId: s.agent.id, toolId: s.tool.id, action: "pay", schema, runWhen: [SMALL], neverWhen: [] };
  await expect(call(router.agents.setToolLimits, input, { context: s.context })).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await s.shown()).limits!.runWhen).toEqual([]);
  // Read again, the same rules save, and hold.
  await call(router.agents.setToolLimits, { ...input, schema: (await s.shown()).limits!.schema }, { context: s.context });
  expect((await s.shown()).limits).toMatchObject({ ended: null, runWhen: [SMALL] });
});

test("limits › what doesn't fit the action is refused: too many rules or values, an unknown or differently typed argument, an input changed since", async () => {
  const s = await cloud([]);
  const values = (n: number) => Array.from({ length: n }, (_, i) => `v${i}`);
  await s.limit({ runWhen: [SMALL, OURS, { argument: "note", operator: "oneOf", value: values(20) }] });
  const refused = (given: Partial<Limits>) => expect(s.limit(given)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await refused({ runWhen: [SMALL, SMALL, SMALL, SMALL] });
  await refused({ neverWhen: [SMALL, SMALL, SMALL, SMALL] });
  await refused({ runWhen: [{ argument: "note", operator: "oneOf", value: values(21) }] });
  await refused({ runWhen: [{ argument: "note", operator: "oneOf", value: [] }] });
  await refused({ runWhen: [{ argument: "to", operator: "endsWith", value: "" }] });
  await refused({ runWhen: [{ argument: "amount", operator: "atMost", value: Infinity }] });
  await refused({ runWhen: [{ argument: "bcc", operator: "endsWith", value: "x" }] });
  await refused({ runWhen: [{ argument: "constructor", operator: "endsWith", value: "x" }] });
  await refused({ runWhen: [{ argument: "to", operator: "atMost", value: 5 }] });
  await refused({ runWhen: [{ argument: "amount", operator: "oneOf", value: ["5"] }] });
  const input = { agentId: s.agent.id, toolId: s.tool.id, action: "pay", schema: schemaPrint({ type: "object" }), runWhen: [SMALL], neverWhen: [] };
  await expect(call(router.agents.setToolLimits, input, { context: s.context })).rejects.toMatchObject({ code: "CONFLICT" });
  const { schema } = (await s.shown()).limits!;
  await expect(call(router.agents.setToolLimits, { ...input, schema, action: "gone" }, { context: s.context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.agents.setToolLimits, { ...input, schema, agentId: randomUUID() }, { context: s.context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  expect((await s.shown()).limits!.runWhen).toHaveLength(3);
  // Saved with nothing left, there are none.
  await s.limit({});
  expect((await s.shown()).limits).toMatchObject({ ended: null, runWhen: [], neverWhen: [] });
  const saved = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "agent.updated"), eq(audit.resourceId, s.agent.id)));
  expect(saved.at(-1)!.details).toEqual({ permissions: "changed", toolId: s.tool.id });
});

// On Claude Code and Codex.

async function cli() {
  const s = await bank();
  const { context } = s;
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds: [s.tool.id] }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Pay.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const [run] = await context.db.select().from(runs).where(eq(runs.id, runId));
  // A button's Job has its trigger's step too, with no session: the agent's is the one with a session.
  const step = await launchedStep(context.db, runId);
  const name = exposedName(s.tool, "pay");
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("https://dispand.test/mcp/job/tools"), {
      requestInit: { headers: { authorization: `Bearer ${jobTokenOf(context.secrets, run!)!}` } },
      fetch: (input, init) => handleJobToolsMcp(new Request(input, init), context),
    }),
  );
  onTestFinished(() => client.close());
  let seq = 0;
  /** The runner's prompt for a call, as its question's row. */
  const prompt = async (input: unknown) => {
    const payload = { kind: "permission" as const, toolName: `mcp__job_tools__${name}`, input, canAlwaysAllow: false };
    await context.engine.onHarnessEvent(step.sessionId, { type: "question", questionId: `rq_${++seq}`, payload }, { runnerId, seq });
    return (
      await context.db
        .select()
        .from(questions)
        .where(eq(questions.runnerQuestionId, `rq_${seq}`))
    )[0]!;
  };
  const pay = (args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<{ isError?: boolean; content: { text: string }[] }>;
  return { ...s, ...page(s, agent.id), agent, runId, prompt, pay };
}

test("limits › on a CLI session, 'never when' refuses at the runner's prompt, asking nobody, and again at the server's call", async () => {
  const s = await cli();
  await s.limit({ runWhen: [SMALL], neverWhen: [THEIRS] });
  const bad = { amount: 10, to: "x@example.com" };
  const q = await s.prompt(bad);
  expect(q).toMatchObject({
    status: "answered",
    addresseeId: null,
    answeredBy: { type: "nobody" },
    answer: { kind: "permission", decision: "deny", message: expect.stringMatching(/refused by a limit/i) },
  });
  expect((await call(router.questions.list, { status: "all" }, { context: s.context })).map((i) => i.id)).not.toContain(q.id);
  // Refused by a limit, it wasn't asked about.
  expect((await s.shown()).last30Days).toMatchObject({ asked: 0, declined: 0 });
  const { weeks } = await call(router.agents.record, { agentId: s.agent.id, timeZone: "UTC" }, { context: s.context });
  expect(weeks[0]).toMatchObject({ jobs: 1, approvalsAsked: 0, approvalsRefused: 0 });
  // One a person approved before the limit was set is refused all the same.
  await s.limit({});
  const before = await s.prompt(bad);
  await call(router.questions.answer, { questionId: before.id, answer: { kind: "permission", decision: "allow" } }, { context: s.context });
  await s.limit({ neverWhen: [THEIRS] });
  const refused = await s.pay(bad);
  expect(refused.isError).toBe(true);
  expect(refused.content[0]!.text).toMatch(/refused by a limit/i);
  expect(s.calls).toEqual([]);
  expect((await rowsOf(s)).map((r) => [r.result, r.limit, r.rule])).toEqual([
    ["refused", "refused", 0],
    ["refused", "refused", 0],
  ]);
  expect(await notesOf(s, s.runId)).toEqual([
    { kind: "limit", outcome: "refused", rule: THEIRS },
    { kind: "limit", outcome: "refused", rule: THEIRS },
  ]);
});

test("limits › on a CLI session, 'run when' answers the runner's prompt at once and the call runs; one past it asks and says why", async () => {
  const s = await cli();
  await s.limit({ runWhen: [SMALL] });
  const q = await s.prompt(OK);
  expect(q).toMatchObject({ status: "answered", addresseeId: null, answeredBy: { type: "nobody" }, answer: { kind: "permission", decision: "allow" } });
  expect((await call(router.questions.list, { status: "all" }, { context: s.context })).map((i) => i.id)).not.toContain(q.id);
  expect((await s.pay(OK)).isError).toBeFalsy();
  expect(s.calls).toEqual([OK]);
  expect((await rowsOf(s)).at(-1)).toMatchObject({ result: "ok", limit: "allowed", personAsked: "no" });
  expect(await notesOf(s, s.runId)).toEqual([{ kind: "limit", outcome: "allowed" }]);
  // Let run by a limit, it wasn't asked about.
  expect((await s.shown()).last30Days).toMatchObject({ asked: 0, declined: 0 });
  const { weeks } = await call(router.agents.record, { agentId: s.agent.id, timeZone: "UTC" }, { context: s.context });
  expect(weeks[0]).toMatchObject({ jobs: 1, approvalsAsked: 0 });
  // Its prompt's allow is no approval of those arguments: with the limit gone, the same call doesn't run.
  await s.prompt(OK);
  await s.limit({});
  expect(await s.pay(OK)).toMatchObject({ isError: true });
  expect(s.calls).toEqual([OK]);
  await s.limit({ runWhen: [SMALL] });
  // One past the limit asks, says why, and runs once a person approves it.
  const big = { ...OK, amount: 900 };
  expect(await s.pay(big)).toMatchObject({ isError: true });
  const asked = await s.prompt(big);
  expect(asked.status).toBe("pending");
  expect(asked.about).toMatchObject({ limit: { kind: "run-when", why: "fails", rule: SMALL } });
  await call(router.questions.answer, { questionId: asked.id, answer: { kind: "permission", decision: "allow" } }, { context: s.context });
  expect((await s.pay(big)).isError).toBeFalsy();
  expect(s.calls).toEqual([OK, big]);
  expect((await rowsOf(s)).at(-1)).toMatchObject({ result: "ok", personAsked: "yes" });
});

test("limits › on a CLI session, a call 'run when' fits still asks or is refused: Off, 'never when', a Job steered by a marketplace read", async () => {
  const s = await cli();
  await s.limit({ runWhen: [SMALL], neverWhen: [THEIRS] });
  // "Never when" goes first.
  expect((await s.prompt({ amount: 10, to: "x@example.com" })).answer).toMatchObject({ decision: "deny" });
  // Off: the action isn't offered, and its call doesn't run.
  await s.permit("off");
  expect(await s.pay(OK)).toMatchObject({ isError: true });
  await s.permit("ask");
  expect((await s.prompt(OK)).answer).toMatchObject({ decision: "allow" });
  // Steered by reading a marketplace: every prompt asks, and the session it began unsteered calls nothing more.
  await s.context.db.transaction((tx) => markSteered(tx, s.runId, "marketplace-add"));
  expect((await s.prompt(OK)).status).toBe("pending");
  await expect(s.pay(OK)).rejects.toThrow(/invalid_token/);
  // A session started steered may call, and a call that fits needs a person's approval there.
  await s.context.db
    .update(stepRuns)
    .set({ start: sql`jsonb_set(${stepRuns.start}, '{steered}', 'true')` })
    .where(eq(stepRuns.runId, s.runId));
  const fits = await s.pay(OK);
  expect(fits.isError).toBe(true);
  expect(fits.content[0]!.text).toMatch(/needs the owner's approval/);
  expect((await s.prompt({ amount: 10, to: "x@example.com" })).answer).toMatchObject({ decision: "deny" });
  expect(s.calls).toEqual([]);
});

test("limits › on a CLI session steered by consults alone, 'run when' still lets a call run if its agent keeps its own settings, and asks if it keeps asking", async () => {
  const s = await cli();
  await s.limit({ runWhen: [SMALL], neverWhen: [THEIRS] });
  await s.context.db
    .update(agents)
    .set({ bundles: ["configure"], keepsOwnSettings: true })
    .where(eq(agents.id, s.agent.id));
  await s.context.db.transaction((tx) => markSteered(tx, s.runId, "consult-answer", {}, true));
  // Its own settings, limits included: the prompt is answered at once, the call runs, and "never when" still refuses.
  expect((await s.prompt(OK)).answer).toMatchObject({ decision: "allow" });
  expect((await s.pay(OK)).isError).toBeFalsy();
  expect((await s.prompt({ amount: 10, to: "x@example.com" })).answer).toMatchObject({ decision: "deny" });
  // Keep asking: every prompt asks, and the session started unsteered calls nothing more.
  await s.context.db.update(agents).set({ keepsOwnSettings: false }).where(eq(agents.id, s.agent.id));
  expect((await s.prompt(OK)).status).toBe("pending");
  await expect(s.pay(OK)).rejects.toThrow(/invalid_token/);
  expect(s.calls).toEqual([OK]);
});

test("limits › on a CLI session, an action on Run is refused by 'never when' at the server, and one it can't judge doesn't run", async () => {
  const s = await cli();
  await s.limit({ neverWhen: [THEIRS] });
  await s.permit("run");
  expect((await s.pay({ amount: 10, to: "x@example.com" })).content[0]!.text).toMatch(/refused by a limit/i);
  const unjudged = await s.pay({ amount: 10 });
  expect(unjudged).toMatchObject({ isError: true });
  expect(unjudged.content[0]!.text).toMatch(/"to"/);
  expect(s.calls).toEqual([]);
  expect((await s.pay(OK)).isError).toBeFalsy();
  expect(s.calls).toEqual([OK]);
  // On Run, no limit let it run.
  expect((await rowsOf(s)).at(-1)).toEqual({ result: "ok", toolId: s.tool.id, toolName: "Bank", action: "pay", personAsked: "no" });
});
