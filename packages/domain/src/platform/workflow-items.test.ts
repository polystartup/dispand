import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { CANT_OPEN } from "../access/cant-open.ts";
import { audit, workflows, workflowVersions } from "../db/schema.ts";
import { markSteered } from "../engine/steering.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { DataStep, Step, Trigger, type WorkflowDef, WORKFLOW_EFFECTS, workflowEffects } from "../workflows/model.ts";
import { callPlatformTool, type JobIdentity } from "./call.ts";
import { consequencesOf, proposalView } from "./proposals.ts";
import { STEERED_NEEDS_PROPOSAL } from "./steered.ts";

// `workflows_get` reads a workflow, `workflows_save` saves one as an item of an approved proposal, checked as the
// editor's save is, its consequences read from its trigger field and steps (`WORKFLOW_EFFECTS`).

async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const job: JobIdentity = {
    runId: (await call(router.jobs.start, { triggerId: trigger.id }, { context })).runId,
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    agentId: agent.id,
  };
  const tool = (name: string, input: unknown = {}) => callPlatformTool(context, job, name, input);
  const propose = (items: unknown) => tool("propose", { outcome: "A weekly digest", difference: "Today nothing; then it runs.", items });
  const idOf = (result: unknown) => (result as { output: { proposalId: string } }).output.proposalId;
  /** Proposed, approved by the owner and applied: the item's outcome. */
  const apply = async (items: unknown[]) => {
    const made = await propose(items);
    expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
    await approveAs(context.db, idOf(made), context.ownerId);
    return (await tool("proposal_apply", { proposalId: idOf(made) })) as { ok: boolean; output: { items: { outcome: string; error?: string }[] } };
  };
  return { context, agent, job, tool, propose, idOf, apply };
}

/** A Start button, then the agent's step. */
const withAgent = (agentId: string, prompt = "Summarize the week."): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Start" } },
  steps: [{ id: "n_agent", key: "summarize", type: "agent", name: "Summarize", agentId, prompt }],
  edges: [{ from: "n_start", to: "n_agent" }],
});

/** Every Monday at 09:00 in Paris, finds open requests and sends each through a test tool's `notify`, then updates a row. */
const scheduled: WorkflowDef = {
  trigger: { type: "schedule", field: { id: "n_when", key: "monday", type: "schedule", label: "Monday", cron: "0 9 * * 1", timezone: "Europe/Paris" } },
  steps: [
    { id: "n_find", key: "open", type: "data", name: "Open", action: "find-rows", tableId: "tbl_requests", filters: [], limit: 20 },
    {
      id: "n_send",
      key: "send",
      type: "tool",
      name: "Send",
      toolId: "tool_test",
      action: "notify",
      inputs: [
        { param: "channel", source: { type: "value", value: "#ops" } },
        { param: "rows", source: { type: "output", nodeId: "n_find", name: "rows" } },
      ],
    },
    {
      id: "n_mark",
      key: "mark",
      type: "data",
      name: "Mark",
      action: "update-row",
      tableId: "tbl_requests",
      rowId: { type: "value", value: "row_1" },
      inputs: [{ fieldId: "fld_status", source: { type: "value", value: "sent" } }],
    },
  ],
  edges: [
    { from: "n_when", to: "n_find" },
    { from: "n_find", to: "n_send" },
    { from: "n_send", to: "n_mark" },
  ],
};

test("an approved item creates a workflow and a second its next version, as its owner, each call in the Audit", async () => {
  const s = await setup();
  const made = await s.apply([{ tool: "workflows_save", input: { name: "Weekly digest", def: withAgent(s.agent.id) } }]);
  expect(made, JSON.stringify(made)).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }] } });
  const [workflow] = await call(router.workflows.list, undefined, { context: s.context });
  expect(workflow).toMatchObject({ name: "Weekly digest", version: 1 });
  // Read back as the editor reads it, then its next version.
  const read = await s.tool("workflows_get", { id: workflow!.id });
  expect(read).toMatchObject({ ok: true, output: { id: workflow!.id, version: 1, def: withAgent(s.agent.id), schedule: null } });
  const next = await s.apply([
    { tool: "workflows_save", input: { id: workflow!.id, name: "Weekly digest", def: withAgent(s.agent.id, "Summarize, briefly.") } },
  ]);
  expect(next.output.items).toMatchObject([{ outcome: "made" }]);
  expect(await call(router.workflows.get, { id: workflow!.id }, { context: s.context })).toMatchObject({
    version: 2,
    def: withAgent(s.agent.id, "Summarize, briefly."),
  });
  // The workflow's own rows: each version saved by the person who approved it, as the Job's owner.
  const versions = await s.context.db.select().from(workflowVersions).where(eq(workflowVersions.workflowId, workflow!.id));
  expect(versions.map((v) => [v.version, v.ownerId])).toEqual([
    [1, s.context.ownerId],
    [2, s.context.ownerId],
  ]);
  const calls = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "platform.call"), eq(audit.jobId, s.job.runId)));
  expect(calls.filter((r) => (r.details as { tool?: string }).tool === "workflows_save").map((r) => [r.result, r.resourceId])).toEqual([
    ["ok", workflow!.id],
    ["ok", workflow!.id],
  ]);
  // Without an approved item, a save is refused.
  expect(await s.tool("workflows_save", { name: "Direct", def: withAgent(s.agent.id) })).toMatchObject({ ok: false, error: expect.stringMatching(/approval/) });
});

test("an approved save of a workflow someone changed since it was proposed is refused, and keeps their version", async () => {
  const s = await setup();
  const { context } = s;
  const { id } = await call(router.workflows.create, { name: "Refunds" }, { context });
  const save = (name: string, prompt: string) => call(router.workflows.update, { id, name, def: withAgent(s.agent.id, prompt) }, { context });
  await save("Refunds", "Refund.");
  for (const [name, prompt] of [
    ["Refunds", "Never refund more than 50 euros."],
    ["Small refunds", "Never refund more than 50 euros."],
  ] as const) {
    const proposalId = s.idOf(await s.propose([{ tool: "workflows_save", input: { id, name: "Refunds", def: withAgent(s.agent.id, "Refund at once.") } }]));
    // While the Approval waits: a new definition, then a new name alone.
    await save(name, prompt);
    await approveAs(context.db, proposalId, context.ownerId);
    expect(await s.tool("proposal_apply", { proposalId })).toMatchObject({
      output: { items: [{ outcome: "refused", error: expect.stringContaining("changed since") }] },
    });
    expect(await call(router.workflows.get, { id }, { context })).toMatchObject({ name, def: withAgent(s.agent.id, prompt) });
  }
});

test("a proposal saves a workflow once: a second save of it is refused as it is proposed", async () => {
  const s = await setup();
  const { id } = await call(router.workflows.create, { name: "Refunds" }, { context: s.context });
  const other = await call(router.workflows.create, { name: "Returns" }, { context: s.context });
  const save = (prompt: string, of?: string) => ({
    tool: "workflows_save",
    input: { ...(of ? { id: of } : {}), name: "Refunds", def: withAgent(s.agent.id, prompt) },
  });
  expect(await s.propose([save("Refund.", id), save("Refund at once.", id)])).toEqual({
    ok: false,
    error: expect.stringMatching(/^Item 2 \(workflows_save\): item 1 saves this workflow already/),
  });
  // Another workflow's save, and another new one, are each their own.
  const made = await s.apply([save("Refund.", id), save("Return.", other.id), save("Ask."), save("Tell.")]);
  expect(made.output.items.map((i) => i.outcome)).toEqual(["made", "made", "made", "made"]);
});

test("a workflow names the tables and fields the same proposal makes, a new table's Name field too", async () => {
  const s = await setup();
  const def: unknown = {
    trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Start" } },
    steps: [
      {
        id: "n_add",
        key: "add",
        type: "data",
        name: "Add",
        action: "create-row",
        tableId: { $item: 0 },
        inputs: [
          { fieldId: { $item: 0, $field: "Name" }, source: { type: "value", value: "Acme" } },
          { fieldId: { $item: 1 }, source: { type: "value", value: "new" } },
        ],
      },
    ],
    edges: [{ from: "n_start", to: "n_add" }],
  };
  const made = await s.apply([
    { tool: "tables_create", input: { name: "Clients" } },
    { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Status", type: "text" } },
    { tool: "workflows_save", input: { name: "Add a client", def } },
  ]);
  expect(made.output.items, JSON.stringify(made)).toMatchObject([{ outcome: "made" }, { outcome: "made" }, { outcome: "made" }]);
  const [table] = await call(router.tables.list, undefined, { context: s.context });
  const { fields } = await call(router.tables.get, { id: table!.id }, { context: s.context });
  const [workflow] = await call(router.workflows.list, undefined, { context: s.context });
  const saved = await call(router.workflows.get, { id: workflow!.id }, { context: s.context });
  expect(saved.def.steps[0]).toMatchObject({
    tableId: table!.id,
    inputs: [{ fieldId: fields.find((f) => f.name === "Name")!.id }, { fieldId: fields.find((f) => f.name === "Status")!.id }],
  });
  // Only a table's item has a Name field to name.
  const refused = await s.propose([
    { tool: "tables_create", input: { name: "Leads" } },
    { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Stage", type: "text" } },
    { tool: "workflows_save", input: { name: "Wrong", def: JSON.parse(JSON.stringify(def).replace('"$item":0,"$field"', '"$item":1,"$field"')) } },
  ]);
  expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("which makes no table") });
});

test("a broken definition and a bad schedule are refused as the editor refuses them, before anyone is asked", async () => {
  const s = await setup();
  const broken = { ...withAgent(s.agent.id), edges: [{ from: "n_agent", to: "n_gone" }] };
  const badSchedule = { ...scheduled, trigger: { type: "schedule", field: { ...scheduled.trigger.field, cron: "0 9 * *" } } };
  for (const def of [broken, badSchedule]) {
    const { id } = await call(router.workflows.create, { name: "Editor" }, { context: s.context });
    const editor = await call(router.workflows.update, { id, name: "Editor", def: def as WorkflowDef }, { context: s.context }).then(
      () => "saved",
      (e: Error) => e.message,
    );
    const proposed = await s.propose([{ tool: "workflows_save", input: { name: "Agent", def } }]);
    expect(proposed).toMatchObject({ ok: false, error: `Item 1 (workflows_save): ${editor}` });
  }
});

test("a step that sets a field twice is refused naming the field, in the editor and as a proposal, also through a field the proposal makes", async () => {
  const s = await setup();
  const clients = await call(router.tables.create, { name: "Clients" }, { context: s.context });
  const status = await call(router.fields.create, { tableId: clients.id, name: "Status", type: "text" }, { context: s.context });
  const input = { type: "value", value: "new" } as const;
  const def = (tableId: unknown, fieldId: unknown, again: unknown = fieldId): WorkflowDef =>
    ({
      trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Start" } },
      steps: [
        {
          id: "n_add",
          key: "add",
          type: "data",
          name: "Add",
          action: "create-row",
          tableId,
          inputs: [
            { fieldId, source: input },
            { fieldId: again, source: input },
          ],
        },
      ],
      edges: [{ from: "n_start", to: "n_add" }],
    }) as WorkflowDef;
  const { id } = await call(router.workflows.create, { name: "Editor" }, { context: s.context });
  const editor = await call(router.workflows.update, { id, name: "Editor", def: def(clients.id, status.id) }, { context: s.context }).then(
    () => "saved",
    (e: Error) => e.message,
  );
  expect(editor).toBe("“Status” is set twice");
  const proposed = await s.propose([{ tool: "workflows_save", input: { name: "Add", def: def(clients.id, status.id) } }]);
  expect(proposed).toMatchObject({ ok: false, error: `Item 1 (workflows_save): ${editor}` });
  // A field the proposal makes: refused when proposed, not once approved.
  const made = await s.propose([
    { tool: "tables_create", input: { name: "Leads" } },
    { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Stage", type: "text" } },
    { tool: "workflows_save", input: { name: "Add", def: def({ $item: 0 }, { $item: 1 }) } },
  ]);
  expect(made).toMatchObject({ ok: false, error: expect.stringContaining("is set twice") });
});

test("a steered Job's direct save asks; reading a workflow stays free", async () => {
  const s = await setup();
  await s.context.db.transaction((tx) => markSteered(tx, s.job.runId, "consult-answer"));
  expect(await s.tool("workflows_save", { name: "Digest", def: withAgent(s.agent.id) })).toEqual({ ok: false, error: STEERED_NEEDS_PROPOSAL });
  const { id } = await call(router.workflows.create, { name: "Mine" }, { context: s.context });
  expect(await s.tool("workflows_get", { id })).toMatchObject({ ok: true, output: { id } });
});

test("a workflow its Job doesn't reach reads as none, in words that say where to turn", async () => {
  const s = await setup();
  const { id } = await call(router.workflows.create, { name: "Mine" }, { context: s.context });
  // Custom, its person's own: they open it, an agent that neither made it nor started from it doesn't reach it.
  await s.context.db.update(workflows).set({ access: "custom" }).where(eq(workflows.id, id));
  expect(await s.tool("workflows_get", { id })).toEqual({ ok: false, error: CANT_OPEN });
  expect(await s.tool("workflows_get", { id: "wf_none" })).toEqual({ ok: false, error: CANT_OPEN });
});

test("every trigger field type, step type and data action is classified, and an unknown one shows unclassified", () => {
  const fields = Trigger.options.map((o) => o.shape.field).flatMap((f) => ("options" in f ? f.options.map((o) => o.shape.type.value) : [f.shape.type.value]));
  expect(fields.sort()).toEqual(Object.keys(WORKFLOW_EFFECTS.fields).sort());
  // A step type that is itself a union (data by action, wait by what it waits for) is one type: its variants share it.
  const steps = [...new Set(Step.options.flatMap((o) => ("options" in o ? o.options.map((v) => v.shape.type.value) : [o.shape.type.value])))].filter(
    (t) => t !== "data",
  );
  expect(steps.sort()).toEqual(Object.keys(WORKFLOW_EFFECTS.steps).sort());
  expect(DataStep.options.map((o) => o.shape.action.value).sort()).toEqual(Object.keys(WORKFLOW_EFFECTS.data).sort());
  // One nobody classified: never nothing.
  const unknown = { ...scheduled, steps: [{ id: "n_new", type: "webhook" }] } as unknown as WorkflowDef;
  expect(workflowEffects(unknown)).toContainEqual({ kind: "unclassified", nodeId: "n_new" });
  const button = { ...withAgent("a"), trigger: { type: "manual", field: { id: "n_x", key: "x", type: "email", label: "X" } } } as unknown as WorkflowDef;
  expect(workflowEffects(button)).toContainEqual({ kind: "unclassified", nodeId: "n_x" });
});

test("a scheduled workflow sending found rows through a tool runs at its time, with the tool's access and each parameter; its update-row is a loss", () => {
  expect(workflowEffects(scheduled)).toEqual([
    { kind: "running", nodeId: "n_when", schedule: { cron: "0 9 * * 1", timezone: "Europe/Paris" } },
    { kind: "access", nodeId: "n_send", toolId: "tool_test", action: "notify" },
    {
      kind: "information",
      nodeId: "n_send",
      toolId: "tool_test",
      action: "notify",
      params: [
        { param: "channel", source: { type: "value", value: "#ops" } },
        { param: "rows", source: { type: "output", nodeId: "n_find", name: "rows" } },
      ],
    },
    { kind: "loss", nodeId: "n_mark", tableId: "tbl_requests" },
  ]);
  expect(consequencesOf([{ tool: "workflows_save", input: { name: "Digest", def: scheduled } }]).map((c) => c.kind)).toEqual([
    "running",
    "access",
    "information",
    "loss",
  ]);
  // A button alone runs nothing of its own.
  const button = { ...scheduled, trigger: withAgent("a").trigger, steps: [], edges: [] };
  expect(consequencesOf([{ tool: "workflows_save", input: { name: "Nothing", def: button } }])).toEqual([]);
});

test("a chat field names the agent it starts, as an agent step does, on the card", async () => {
  const s = await setup();
  const chat: WorkflowDef = {
    trigger: { type: "manual", field: { id: "n_chat", key: "chat", type: "chat", label: "Ask", agentId: s.agent.id, prompt: "Help." } },
    steps: [],
    edges: [],
  };
  expect(workflowEffects(chat)).toEqual([{ kind: "running", nodeId: "n_chat", agentId: s.agent.id }]);
  const id = s.idOf(await s.propose([{ tool: "workflows_save", input: { name: "Ask", def: chat } }]));
  const view = await proposalView(s.context.db, s.context.ownerId, id);
  expect(view!.consequences).toEqual([{ item: 0, kind: "running" }]);
  expect(view!.names[s.agent.id]).toMatchObject({ kind: "agent", name: "Builder" });
});
