import { call } from "@orpc/server";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { combineToolCallers } from "../cloud/runner.ts";
import { fakeModel, say, type Script, use } from "../cloud/test-model.ts";
import {
  agents,
  attachments,
  audit,
  cases,
  events,
  harnesses,
  memories,
  messages,
  notes,
  questions,
  runs,
  setupSteps,
  stepRuns,
  triggers,
} from "../db/schema.ts";
import { waitingSessions } from "../db/test-support.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { isCaseRun, type KeptInput } from "../engine/kept-input.ts";
import { STOPPED, stoppedByHand } from "../engine/errors.ts";
import { newId } from "../ids.ts";
import { stored } from "../messages/index.ts";
import type { Bundle } from "../platform/bundles.ts";
import { platformToolCaller } from "../platform/cloud.ts";
import { PushSender, type Send } from "../push/sender.ts";
import { removeRunContent } from "../retention/runs.ts";
import { router } from "../rpc/router.ts";
import { ownActor } from "../runners/grants.ts";
import { harnessIn, ownerContext, personContext, runEnded, secondWorkspace, stopsBeforeEmptied } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { installedToolCaller } from "../tools/cloud.ts";
import { InstalledTools } from "../tools/executor.ts";
import { startFakeMcp } from "../tools/test-server.ts";

/** Clerk, on a model's API answering with `script`, with a mail tool, the table Leads, and a trigger of each kind a case is of. */
async function setup(script: Script[], bundles: Bundle[] = ["data"]) {
  const base = await ownerContext();
  const model = fakeModel(...script);
  const sentMail = vi.fn(() => ({ content: [{ type: "text" as const, text: "Sent" }] }));
  const server = await startFakeMcp([
    { name: "list_mail", annotations: { readOnlyHint: true }, call: () => ({ content: [{ type: "text", text: "[]" }] }) },
    { name: "send_mail", call: sentMail },
  ]);
  onTestFinished(() => server.close());
  const engine = createEngine(base.db, base.hub, base.secrets, base.dataEvents, {
    tools: combineToolCallers(
      platformToolCaller(() => owner),
      installedToolCaller(base.db, base.secrets, new InstalledTools(base.db, base.secrets, base.tools)),
    ),
    client: model.client,
    files: base.files,
  });
  stopsBeforeEmptied(() => engine.stop());
  const owner = { ...base, engine };
  const { db, workspaceId } = owner;
  const ana = await personContext(owner, "ana", "member");
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context: owner },
  );
  const tool = await call(router.tools.create, { name: "Mail", url: server.url, transport: "streamable-http", headers: {} }, { context: owner });
  const table = await call(router.tables.create, { name: "Leads" }, { context: owner });
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context: owner });
  const clerk = await call(
    router.agents.create,
    { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles, toolIds: [tool.id], escalateMode: "auto" },
    { context: owner },
  );
  const trigger = async (name: string, config: unknown, agentId = clerk.id) =>
    (await call(router.triggers.create, { agentId, name, instructions: `${name}.`, config: config as never }, { context: owner })).id;
  const hook = await trigger("Read the delivery", { kind: "webhook" });
  const mail = await trigger("Triage the mail", {
    kind: "poll",
    toolId: tool.id,
    action: "list_mail",
    arguments: {},
    itemsPath: "value",
    idPath: "id",
    interval: 300,
  });
  const leads = await trigger("Look at the lead", { kind: "primitive", tableId: table.id, operations: ["created"] });
  const delivery = (body: string): KeptInput => ({
    kind: "webhook",
    itemId: `d_${body}`,
    outputs: { delivery_id: `d_${body}`, content_type: "text/plain", body },
  });
  /** An ended Job given `input` by a trigger, that answered "Then", kept as a case. */
  const keep = async (input: KeptInput, triggerId = hook) => {
    const id = newId("run");
    const firing =
      input.kind === "poll"
        ? {
            type: "poll" as const,
            triggerId,
            itemId: input.itemId,
            toolId: tool.id,
            action: "list_mail",
            outputs: { item_id: input.itemId, item: input.content },
          }
        : input.kind === "event"
          ? { type: "event" as const, eventId: input.eventId, outputs: input.outputs }
          : input.kind === "webhook"
            ? { type: "webhook" as const, triggerId, itemId: input.itemId, outputs: input.outputs }
            : { type: "manual" as const };
    const finishedAt = new Date();
    await db.insert(runs).values({
      id,
      workspaceId,
      ownerId: owner.ownerId,
      source: "agent",
      version: 1,
      agentId: clerk.id,
      triggerId,
      status: "succeeded",
      trigger: firing,
      finishedAt,
    });
    await db
      .insert(stepRuns)
      .values({ id: `${id}_step`, runId: id, nodeId: "job", status: "succeeded", startedAt: new Date(finishedAt.getTime() - 5000), finishedAt });
    await db.insert(messages).values({ id: `${id}_msg`, runId: id, stepRunId: `${id}_step`, ownerId: owner.ownerId, role: "assistant", text: "Then" });
    return { runId: id, caseId: (await call(router.cases.keep, { runId: id }, { context: ana })).id };
  };
  const run = (as: typeof ana = ana) => call(router.cases.run, { agentId: clerk.id }, { context: as });
  const results = (as: typeof ana = ana) => call(router.cases.results, { agentId: clerk.id }, { context: as });
  const caseRuns = () => db.select().from(runs).where(isCaseRun).orderBy(asc(runs.createdAt), asc(runs.id));
  /** Every case run, once all are over. */
  const over = async () => {
    for (const r of await caseRuns()) await runEnded(engine, r.id);
    return caseRuns();
  };
  /** What reaches a person: nothing. */
  const nobodyAsked = async () => {
    expect(await db.select().from(questions)).toEqual([]);
    expect(await db.select().from(setupSteps)).toEqual([]);
    for (const context of [owner, ana]) {
      expect(await call(router.runs.failures, undefined, { context })).toEqual([]);
      expect(await call(router.questions.list, { status: "all" }, { context })).toEqual([]);
    }
    expect(await db.select().from(events).where(eq(events.tableId, "interaction"))).toEqual([]);
    const send = vi.fn<Send>();
    const sender = new PushSender(db, engine, base.secrets, { subject: "mailto:push@example.com", send });
    onTestFinished(() => sender.stop());
    await sender.flush();
    expect(send).not.toHaveBeenCalled();
  };
  for (const context of [owner, ana])
    await call(
      router.push.subscribe,
      { endpoint: `https://push.example.com/${context.ownerId}`, keys: { p256dh: "p256dh-key", auth: "auth-key" }, language: "en" },
      { context },
    );
  const rowsOf = async () => (await call(router.rows.list, { tableId: table.id }, { context: owner })).rows;
  return {
    owner,
    ana,
    db,
    engine,
    model,
    clerk,
    tool,
    table,
    hook,
    mail,
    leads,
    trigger,
    delivery,
    keep,
    run,
    results,
    caseRuns,
    over,
    nobodyAsked,
    rowsOf,
    sentMail,
  };
}

test("a poll's item, a webhook's delivery and a table change each start from the case's copy, their Jobs' content gone", async () => {
  const s = await setup([say("Mail read."), say("Delivery read."), say("Lead read.")]);
  const outputs = { operation: "created", table_id: s.table.id, row_id: "row_r", changed_field_ids: "[]", before: "{}", after: '{"f":"Acme"}' };
  const kept = [
    await s.keep({ kind: "poll", itemId: "m1", content: '{"subject":"Invoice 42"}' }, s.mail),
    await s.keep(s.delivery("Order 7")),
    await s.keep({ kind: "event", eventId: "event_e", outputs }, s.leads),
  ];
  for (const { runId } of kept) {
    expect(await removeRunContent(s.db, runId, new Date(Date.now() + 91 * 86_400_000))).toBe(true);
    expect((await s.db.select().from(runs).where(eq(runs.id, runId)))[0]!.trigger).toMatchObject({ outputs: {} });
  }
  expect(await s.run()).toEqual({ started: 3, skipped: [] });
  const ran = await s.over();
  expect(ran.map((r) => [r.status, r.ownerId, r.triggerId, r.trigger])).toEqual([
    ["succeeded", "ana", s.mail, expect.objectContaining({ type: "poll", itemId: "m1", trial: true, case: kept[0]!.caseId })],
    ["succeeded", "ana", s.hook, expect.objectContaining({ type: "webhook", itemId: "d_Order 7", trial: true, case: kept[1]!.caseId })],
    ["succeeded", "ana", s.leads, expect.objectContaining({ type: "event", eventId: "event_e", outputs, trial: true, case: kept[2]!.caseId })],
  ]);
  expect(ran.every((r) => r.steeredAt)).toBe(true);
  for (const [i, text] of ["Invoice 42", "Order 7", "Acme"].entries()) expect(JSON.stringify(s.model.inputs[i]!.items)).toContain(text);
  // Never on anyone's subscription: only a model's API runs a case (`cases.runner`).
  for (const r of ran) expect(await ownActor(s.db, r, "claude-code")).toBeNull();
  const [row] = await s.db.select().from(audit).where(eq(audit.action, "cases.ran"));
  expect(row).toMatchObject({ ownerId: "ana", jobId: null, resourceType: "agent", resourceId: s.clerk.id, details: { agentId: s.clerk.id, cases: 3 } });
});

test("a case kept of a Job that became a managers' record replays as one", async () => {
  const s = await setup([say("Lead read.")]);
  const outputs = { operation: "created", table_id: s.table.id, row_id: "row_r", changed_field_ids: "[]", before: "{}", after: '{"f":"Acme"}' };
  const { runId } = await s.keep({ kind: "event", eventId: "event_e", outputs }, s.leads);
  // Marked since it was kept, as a managers-only Job's value in the row a list took marks its Job: nothing of the change says so.
  await s.db.update(runs).set({ managersOnly: true }).where(eq(runs.id, runId));
  expect(await s.run()).toEqual({ started: 1, skipped: [] });
  expect((await s.caseRuns()).map((r) => r.managersOnly)).toEqual([true]);
});

test("a run stops at its first change, kept as it was called: no row, nobody asked", async () => {
  const args = { tableId: "", values: {} };
  const s = await setup([(i) => use("rows_create", args)(i), say("Never said.")]);
  const [name] = (await call(router.tables.get, { id: s.table.id }, { context: s.owner })).fields;
  Object.assign(args, { tableId: s.table.id, values: { [name!.id]: "Acme" } });
  await s.keep(s.delivery("Order 7"));
  await s.run();
  const [ran] = await s.over();
  expect(ran).toMatchObject({ status: "failed", error: STOPPED, wouldHave: { kind: "change", items: [{ tool: "rows_create", input: args }] } });
  expect(stoppedByHand(ran!)).toBe(true);
  expect(await s.rowsOf()).toEqual([]);
  await s.nobodyAsked();
  const [ended] = await s.db
    .select()
    .from(audit)
    .where(and(eq(audit.jobId, ran!.id), eq(audit.action, "job.failed")));
  expect(ended!.details).toEqual({ reason: "case-change" });
  // Ids and kinds only: no value in its Audit.
  expect(JSON.stringify(await s.db.select().from(audit))).not.toContain("Acme");
  expect((await s.results())[0]!.run).toMatchObject({ status: "stopped", wouldHave: ran!.wouldHave });
  await vi.waitFor(() => expect(s.model.inputs.length).toBeLessThan(3));
});

test("a run stops at what an agent that sets up the workspace proposes, and at its direct change", async () => {
  const table = { tool: "tables_create", input: { name: "Orders" } };
  const s = await setup(
    [use("propose", { outcome: "A table", difference: "Orders are kept.", items: [table] }), use("tables_create", table.input)],
    ["data", "configure"],
  );
  await s.keep(s.delivery("one"));
  await s.keep(s.delivery("two"));
  await s.run();
  const ran = await s.over();
  for (const r of ran) expect(r.wouldHave).toMatchObject({ kind: "change", items: [{ tool: "tables_create", input: { name: "Orders" } }] });
  expect((await call(router.tables.list, undefined, { context: s.owner })).map((t) => t.name)).toEqual(["Leads"]);
  await s.nobodyAsked();
});

test("a run stops at an outside tool's action, which is never called, and at a memory it would write", async () => {
  const s = await setup(
    [
      (input) => {
        const { name } = input.tools.find((t) => t.name.includes("send_mail"))!;
        return { toolCalls: [{ id: "call_mail", name, args: { to: "acme@example.com" } }] };
      },
      use("memory_add", { scope: "agent", path: "acme.md", name: "Acme", description: "Pays late", type: "fact", body: "Acme pays late" }),
    ],
    ["data"],
  );
  await s.db
    .update(agents)
    .set({ selfLearning: ["agent"] })
    .where(eq(agents.id, s.clerk.id));
  await s.keep(s.delivery("one"));
  await s.keep(s.delivery("two"));
  await s.run();
  const [mail, memory] = await s.over();
  expect(mail!.wouldHave).toEqual({ kind: "change", items: [{ tool: "Mail", action: "send_mail", input: { to: "acme@example.com" } }] });
  expect(s.sentMail).not.toHaveBeenCalled();
  expect(memory!.wouldHave).toMatchObject({ kind: "change", items: [{ tool: "memory_add" }] });
  expect(await s.db.select().from(memories)).toEqual([]);
  await s.nobodyAsked();
});

test("a run stops at a note it would leave its person, which is never left", async () => {
  const s = await setup([use("notes_leave", { text: "Acme's order is in." }), say("Never said.")]);
  await s.keep(s.delivery("Order 7"));
  await s.run();
  const [ran] = await s.over();
  expect(ran!.wouldHave).toEqual({ kind: "change", items: [{ tool: "notes_leave", input: { text: "Acme's order is in." } }] });
  expect(await s.db.select().from(notes)).toEqual([]);
  await s.nobodyAsked();
});

test("a run that asks a question stops, its text kept, routed to nobody", async () => {
  const s = await setup([use("ask", { questions: [{ question: "Refund Acme?", header: "Refund", options: [{ label: "Yes" }] }] })]);
  await s.keep(s.delivery("one"));
  await s.run();
  const [ran] = await s.over();
  expect(ran).toMatchObject({ status: "failed", error: STOPPED, wouldHave: { kind: "question", questions: ["Refund Acme?"] } });
  await s.nobodyAsked();
});

test("a consult is refused to a case run, which goes on; a file it saves is the Job's own", async () => {
  let peer = "";
  const s = await setup([
    (i) => use("ask", { to: peer, questions: [{ question: "Is it late?", header: "Late", options: [] }] })(i),
    use("files_save", { name: "note.txt", text: "Alone" }),
    say("Alone, then."),
  ]);
  const harnessId = (await s.db.select().from(agents).where(eq(agents.id, s.clerk.id)))[0]!.harnessId;
  peer = (await call(router.agents.create, { name: "Peer", harnessId, systemPrompt: "", description: "Knows" } as never, { context: s.owner })).id;
  await s.db.update(agents).set({ consultMode: "auto" }).where(eq(agents.id, s.clerk.id));
  await s.keep(s.delivery("one"));
  await s.run();
  const [ran] = await s.over();
  expect(ran).toMatchObject({ status: "succeeded", wouldHave: null });
  expect(await s.db.select().from(runs).where(eq(runs.agentId, peer))).toEqual([]);
  expect(await s.db.select({ jobId: attachments.jobId, tableId: attachments.tableId }).from(attachments)).toEqual([{ jobId: ran!.id, tableId: null }]);
});

test("a run that changes nothing is finished; one that fails says why and needs nobody", async () => {
  const s = await setup([say("All good."), () => Promise.reject(Object.assign(new Error("no"), { status: 400 }))]);
  await s.keep(s.delivery("one"));
  await s.keep(s.delivery("two"));
  await s.run();
  const [good, bad] = await s.over();
  expect([good!.status, bad!.status]).toEqual(["succeeded", "failed"]);
  const [second, first] = await s.results();
  expect(first).toMatchObject({
    run: { status: "finished", reply: "All good.", wouldHave: null },
    job: { status: "succeeded", reply: "Then", durationMs: 5000 },
  });
  expect(first!.run!.durationMs).toBeGreaterThanOrEqual(0);
  expect(first!.run!.spend).toEqual({ estimatedMicros: expect.any(Number), subscriptionMicros: 0 });
  expect(second).toMatchObject({ run: { status: "failed", error: bad!.error, wouldHave: null } });
  expect(bad!.error).toBeTruthy();
  expect(stoppedByHand(bad!)).toBe(false);
  await s.nobodyAsked();
});

test("no event tells other agents' triggers of a case run, though one does of a plain trial", async () => {
  const s = await setup([say("Done."), say("Tried.")]);
  await s.keep(s.delivery("one"));
  await s.run();
  await s.over();
  expect(await s.db.select().from(events).where(eq(events.tableId, "job"))).toEqual([]);
  const plain = await s.engine.startFromInput(s.mail, s.owner.ownerId, { kind: "poll", itemId: "m1", content: "{}" }, { trial: true });
  await runEnded(s.engine, plain);
  const told = await s.db.select({ of: events.rowId, op: events.operation }).from(events).where(eq(events.tableId, "job"));
  expect(told).toEqual([
    { of: plain, op: "created" },
    { of: plain, op: "finished" },
  ]);
});

test("an agent on a runner is refused at the start, and its run fails when a runner is what it gets", async () => {
  const s = await setup([]);
  await s.keep(s.delivery("one"));
  const { harnessId } = await harnessIn(s.db, s.owner.workspaceId, s.owner.ownerId);
  await s.db.update(agents).set({ harnessId }).where(eq(agents.id, s.clerk.id));
  await expect(s.run()).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "cases.runner" } });
  expect(await s.caseRuns()).toEqual([]);
  // Moved to a runner between the check and its Job.
  const [kept] = await s.db.select().from(cases);
  await s.engine.startCases(s.clerk.id, "ana", async () => [{ caseId: kept!.id, triggerId: s.hook, input: kept!.input }]);
  const [ran] = await s.over();
  expect(ran).toMatchObject({ status: "failed", error: stored("cases.runner") });
  await s.nobodyAsked();
});

test("someone who can't edit the agent runs and reads none of its cases", async () => {
  const s = await setup([]);
  await s.keep(s.delivery("one"));
  const { b } = await secondWorkspace(s.owner);
  await expect(s.run(b)).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "agent.notFound" } });
  await expect(s.results(b)).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "agent.notFound" } });
  expect(await s.caseRuns()).toEqual([]);
});

test("a case whose trigger is gone or takes another input is skipped, and with none left the run is refused", async () => {
  const s = await setup([say("Done.")]);
  const mail = await s.keep({ kind: "poll", itemId: "m1", content: "{}" }, s.mail);
  await s.keep(s.delivery("one"));
  await s.db.delete(triggers).where(eq(triggers.id, s.mail));
  expect(await s.run()).toEqual({ started: 1, skipped: [mail.caseId] });
  await s.over();
  await s.db
    .update(triggers)
    .set({ config: { kind: "schedule", cron: "0 8 * * *", timezone: "UTC" } })
    .where(eq(triggers.id, s.hook));
  await expect(s.run()).rejects.toMatchObject({ data: { key: "cases.none" } });
});

test("a case run asks for no checkpoint, whatever the workspace's", async () => {
  const s = await setup([say("Done.")]);
  await call(router.workspace.setCheckpoint, { checkpoint: 1 }, { context: s.owner });
  await s.keep(s.delivery("one"));
  await s.run();
  expect((await s.over())[0]!.status).toBe("succeeded");
  await s.nobodyAsked();
});

test("eight cases run one at a time, in order; a budget reached mid-way leaves the rest waiting, and a second run is refused meanwhile", async () => {
  let going = 0;
  let most = 0;
  const heard: string[] = [];
  const setBudget = (cents: number) =>
    call(router.spending.setBudget, { scope: "agent", agentId: s.clerk.id, budget: { period: "month", cents } }, { context: s.owner });
  const turn =
    (n: number): Script =>
    async (input) => {
      most = Math.max(most, ++going);
      heard.push(/Order (\d)/.exec(JSON.stringify(input.items))![1]!);
      if (n === 3) await setBudget(0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      going--;
      return { text: `Done ${n}.` };
    };
  const s = await setup([1, 2, 3, 4, 5, 6, 7, 8].map(turn));
  for (let n = 1; n <= 8; n++) await s.keep(s.delivery(`Order ${n}`));
  // Two presses at once: one starts them.
  const presses = await Promise.allSettled([s.run(), s.run(s.owner)]);
  expect(presses.map((p) => p.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(presses.find((p) => p.status === "rejected")!.reason).toMatchObject({ code: "BAD_REQUEST", data: { key: "cases.going" } });
  expect(await s.caseRuns()).toHaveLength(8);
  const statuses = async () => (await s.results()).toReversed().map((r) => r.run!.status);
  await vi.waitFor(async () => expect(await statuses()).toEqual(["finished", "finished", "finished", "budget", "queued", "queued", "queued", "queued"]), {
    timeout: 15_000,
  });
  await expect(s.run()).rejects.toMatchObject({ data: { key: "cases.going" } });
  // A restart starts none of those behind.
  await s.engine.recover();
  expect(await statuses()).toEqual(["finished", "finished", "finished", "budget", "queued", "queued", "queued", "queued"]);
  await setBudget(100_000);
  await s.engine.releaseBudgets(s.owner.workspaceId);
  expect((await s.over()).map((r) => r.status)).toEqual(Array(8).fill("succeeded"));
  expect(heard).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
  expect(most).toBe(1);
});

test("stopping one case run by hand starts the next", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  onTestFinished(() => release());
  const s = await setup([() => held.then(() => ({ text: "Late." })), say("Second.")]);
  await s.keep(s.delivery("one"));
  await s.keep(s.delivery("two"));
  await s.run();
  const [first] = await s.caseRuns();
  await vi.waitFor(() => expect(s.model.inputs).toHaveLength(1));
  await s.engine.stopRun(first!.id);
  const ran = await s.over();
  expect(ran.map((r) => [r.status, r.wouldHave])).toEqual([
    ["failed", null],
    ["succeeded", null],
  ]);
});

test("cases deleted while they wait behind a running one never start, and the agent's cases can run again", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  onTestFinished(() => release());
  const s = await setup([() => held.then(() => ({ text: "First." })), say("Again.")]);
  await s.keep(s.delivery("one"));
  const waiting = [await s.keep(s.delivery("two")), await s.keep(s.delivery("three"))];
  await s.run();
  await vi.waitFor(() => expect(s.model.inputs).toHaveLength(1));
  for (const { caseId } of waiting) await call(router.cases.delete, { id: caseId }, { context: s.ana });
  release();
  const ran = await s.over();
  expect(ran.map((r) => [r.status, r.error])).toEqual([
    ["succeeded", null],
    ["failed", STOPPED],
    ["failed", STOPPED],
  ]);
  expect(
    await s.db
      .select()
      .from(stepRuns)
      .where(inArray(stepRuns.status, ["pending", "running", "waiting"])),
  ).toEqual([]);
  expect(s.model.inputs).toHaveLength(1);
  await s.nobodyAsked();
  expect(await s.run()).toEqual({ started: 1, skipped: [] });
  await s.over();
  expect(s.model.inputs).toHaveLength(2);
});

test("deleting the running case and the one behind it lets the first end, then starts the one after them", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  onTestFinished(() => release());
  const s = await setup([() => held.then(() => ({ text: "First." })), say("Third.")]);
  const [one, two] = [await s.keep(s.delivery("one")), await s.keep(s.delivery("two"))];
  await s.keep(s.delivery("three"));
  await s.run();
  await vi.waitFor(() => expect(s.model.inputs).toHaveLength(1));
  for (const { caseId } of [one, two]) await call(router.cases.delete, { id: caseId }, { context: s.ana });
  release();
  expect((await s.over()).map((r) => r.status)).toEqual(["succeeded", "failed", "succeeded"]);
  expect(s.model.inputs).toHaveLength(2);
  expect(JSON.stringify(s.model.inputs[1]!.items)).toContain("three");
});

// Two transactions, each blind to the other's end until it commits: PGlite's one connection never has two.
test.skipIf(!onPostgres)("two case runs stopped at the same moment start the one after them", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  onTestFinished(() => release());
  const rounds = 10;
  const s = await setup(Array.from({ length: rounds }, () => [() => held.then(() => ({ text: "Late." })), say("Third.")]).flat());
  for (const n of ["one", "two", "three"]) await s.keep(s.delivery(n));
  for (let round = 0; round < rounds; round++) {
    await s.run();
    const [a, b, c] = (await s.caseRuns()).slice(-3);
    await vi.waitFor(() => expect(s.model.inputs).toHaveLength(2 * round + 1));
    await Promise.all([s.engine.stopRun(a!.id), s.engine.stopRun(b!.id)]);
    await vi.waitFor(async () => expect((await s.caseRuns()).slice(-3).map((r) => r.status)).toEqual(["failed", "failed", "succeeded"]), {
      timeout: 5000,
    });
    expect(s.model.inputs).toHaveLength(2 * round + 2);
    expect(JSON.stringify(s.model.inputs.at(-1)!.items)).toContain("three");
    expect(
      await s.db
        .select()
        .from(audit)
        .where(and(eq(audit.jobId, c!.id), eq(audit.action, "job.started"))),
    ).toHaveLength(1);
  }
});

test.skipIf(!onPostgres).each([
  { place: "a free place", full: false, action: "job.started" as const },
  { place: "no free place", full: true, action: "job.queued" as const },
])("the ends of two case runs, both told after they commit, start the one after them once: $place", async ({ full, action }) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  onTestFinished(() => release());
  const s = await setup([full ? () => held.then(() => ({ text: "Late." })) : say("Third."), say("Again.")]);
  for (const n of ["one", "two", "three"]) await s.keep(s.delivery(n));
  await s.db.update(harnesses).set({ maxWorking: 1 });
  if (full) {
    await s.engine.startFromInput(s.mail, s.owner.ownerId, { kind: "poll", itemId: "m1", content: "{}" }, { trial: true });
    await vi.waitFor(() => expect(s.model.inputs).toHaveLength(1));
  }
  // Nothing starts until both ends are told.
  const none = vi.spyOn(s.engine, "continueRun").mockResolvedValue();
  await s.run();
  const [a, b, c] = await s.caseRuns();
  await s.engine.stopRun(a!.id);
  await s.engine.stopRun(b!.id);
  await vi.waitFor(() => expect(none).toHaveBeenLastCalledWith(c!.id));
  none.mockRestore();
  const starts = vi.spyOn(s.engine, "continueRun");
  // Its Job's step is held until both starts, each having read it as not started, wait for it.
  await s.db.transaction(async (tx) => {
    const job = and(eq(stepRuns.runId, c!.id), eq(stepRuns.nodeId, "job"));
    expect(await tx.select({ id: stepRuns.id }).from(stepRuns).where(job).for("update")).toHaveLength(1);
    for (const [i, ended] of [a!, b!].entries()) {
      s.engine.settled([{ type: "nextCase", runId: ended.id, agentId: s.clerk.id }]);
      await vi.waitFor(async () => expect(await waitingSessions(s.db)).toBe(i + 1));
    }
  });
  expect(starts.mock.calls).toEqual([[c!.id], [c!.id]]);
  await Promise.all(starts.mock.results.map((r) => r.value as Promise<void>));
  if (!full) await runEnded(s.engine, c!.id);
  expect(
    await s.db
      .select()
      .from(audit)
      .where(and(eq(audit.jobId, c!.id), eq(audit.action, action))),
  ).toHaveLength(1);
  expect(s.model.inputs).toHaveLength(1);
});

test("the results hide the earlier Job from who may not open it, and retention takes what a run would have done", async () => {
  let nope = {};
  const s = await setup([(i) => use("rows_create", nope)(i), use("ask", { questions: [{ question: "Refund Acme?", header: "R", options: [] }] })]);
  nope = { tableId: s.table.id, values: { "No such field": "x" } };
  const { runId } = await s.keep(s.delivery("one"));
  await s.run();
  const [ran] = await s.over();
  // A call that couldn't be proposed is refused, as to any trial, and the case goes on to its question.
  expect(ran!.wouldHave).toEqual({ kind: "question", questions: ["Refund Acme?"] });
  expect((await s.results())[0]).toMatchObject({ run: { id: ran!.id, status: "stopped" }, job: { id: runId, reply: "Then" } });
  // In a conversation of the owner's they haven't shared.
  await s.db.update(runs).set({ conversationId: runId }).where(eq(runs.id, runId));
  expect((await s.results())[0]).toMatchObject({ run: { id: ran!.id }, job: null });
  expect((await s.results(s.owner))[0]).toMatchObject({ job: { id: runId } });
  // The ended session is still told to end: its event locks the run, which a sweep would skip (`removeRunContent`).
  await s.engine.idle();
  expect(await removeRunContent(s.db, ran!.id, new Date(Date.now() + 91 * 86_400_000))).toBe(true);
  expect(await s.db.select().from(runs).where(isNotNull(runs.wouldHave))).toEqual([]);
});
