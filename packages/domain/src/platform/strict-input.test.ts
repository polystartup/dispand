import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { z } from "zod";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { ALL_TOOLS, callPlatformTool, type JobIdentity } from "./call.ts";
import { procedureOf } from "./tools.ts";

/** The tools that change nothing: they ignore a field they don't have, as saved callers may send one. */
const READS = [
  "agents_get",
  "agents_list",
  "agents_tool_ask",
  "audit_list",
  "harnesses_limits",
  "jobs_def",
  "jobs_get",
  "jobs_list",
  "jobs_show",
  "memory_read",
  "pages_get",
  "pages_list",
  "plugins_discover",
  "plugins_list",
  "plugins_preview",
  "questions_get",
  "questions_list",
  "rows_get",
  "rows_list",
  "setup_readiness",
  "skills_search",
  "spending_agent",
  "spending_job",
  "spending_month",
  "spending_trigger",
  "tables_get",
  "tables_list",
  "tools_catalog",
  "tools_get",
  "tools_list",
  "triggers_get",
  "triggers_list",
  "workflows_get",
  "workflows_list",
  "workspace_checkpoint",
  "workspace_review",
];
const writes = ALL_TOOLS.filter((t) => !READS.includes(t.name));

type Json = { properties?: Record<string, Json>; additionalProperties?: unknown; items?: Json; anyOf?: Json[]; oneOf?: Json[]; allOf?: Json[] };
/** The objects of a tool's input that take a field they don't declare, by where they are. */
function lenient(schema: Json, at: string): string[] {
  const inner = [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])].flatMap((option) => lenient(option, at));
  const values = typeof schema.additionalProperties === "object" ? lenient(schema.additionalProperties as Json, `${at}.*`) : [];
  return [
    ...(schema.properties && schema.additionalProperties !== false ? [at] : []),
    ...Object.entries(schema.properties ?? {}).flatMap(([name, field]) => lenient(field, `${at}.${name}`)),
    ...(schema.items ? lenient(schema.items, `${at}[]`) : []),
    ...inner,
    ...values,
  ];
}

test("every tool that isn't a read refuses a field it doesn't have, by its name, wherever it stands in the input", () => {
  // A tool that changes something is never listed as a read, and a read that is gone leaves the list.
  expect(ALL_TOOLS.filter((t) => READS.includes(t.name) && (t.grant || t.write)).map((t) => t.name)).toEqual([]);
  expect(READS.filter((name) => !ALL_TOOLS.some((t) => t.name === name))).toEqual([]);
  // A new tool that changes something: give it `strictInput(...)`. One that only reads: list it above.
  expect(writes.flatMap((t) => lenient(z.toJSONSchema(t.input, { io: "input" }) as Json, t.name))).toEqual([]);
  for (const tool of writes)
    expect(tool.input.safeParse({ madeUp: 1 }).error?.issues, tool.name).toContainEqual(
      expect.objectContaining({ code: "unrecognized_keys", message: 'Unrecognized key: "madeUp"' }),
    );
});

/** `value` with a made-up field in each of its objects, but in those keyed by what the caller names. */
function withMadeUp(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) return value.map((v) => withMadeUp(v));
  if (value === null || typeof value !== "object") return value;
  const fields = Object.entries(value).map(([k, v]) => [k, withMadeUp(v, k)]);
  return Object.fromEntries(["values", "arguments", "settings"].includes(key) ? fields : [...fields, ["madeUp", 1]]);
}

const ref = { type: "output", nodeId: "n_find", name: "rows" };
const step = { name: "Step", tableId: "tbl_1" };
const SAMPLES: Record<string, object> = {
  rows_create: { tableId: "tbl_1", values: { Name: "Ada" } },
  fields_create: { tableId: "tbl_1", name: "Status", type: "single-select", choices: [{ id: "c_new", label: "New" }] },
  tables_set_primitive: { id: "tbl_1", primitive: true, parent: { tableId: "tbl_2", required: true } },
  agents_create: {
    name: "Clerk",
    harnessId: "hrn_1",
    systemPrompt: "Work.",
    model: null,
    toolIds: ["tool_1"],
    toolPermissions: [{ toolId: "tool_1", unasked: ["search"] }],
    consults: [{ agentId: "agent_1" }],
    escalations: [{ userId: "ada" }],
  },
  triggers_create: {
    agentId: "agent_1",
    name: "Mail",
    config: { kind: "poll", toolId: "tool_1", action: "search", arguments: { q: "x" }, idPath: "id", continuation: { path: "next", argument: "page" } },
  },
  triggers_update: { id: "trg_1", config: { kind: "primitive", tableId: "tbl_1", operations: ["updated"], fields: ["fld_1"] } },
  plugins_install: { marketplaceId: "mkt_1", entryName: "firm", reviewed: "abc", skills: ["intake"] },
  workflows_save: {
    name: "Digest",
    def: {
      trigger: { type: "schedule", field: { id: "n_when", key: "when", type: "schedule", label: "When", cron: "0 9 * * 1", timezone: "UTC" } },
      steps: [
        { ...step, id: "n_find", key: "find", type: "data", action: "find-rows", filters: [{ fieldId: "fld_1", op: "is", value: ref }] },
        { ...step, id: "n_add", key: "add", type: "data", action: "create-row", inputs: [{ fieldId: "fld_1", source: { type: "value", value: "x" } }] },
        { id: "n_if", key: "if", type: "condition", name: "If", value: ref, op: "equals", operand: "1" },
        { id: "n_each", key: "each", type: "loop", name: "Each", list: ref, maxIterations: 5 },
        { id: "n_send", key: "send", type: "tool", name: "Send", toolId: "tool_1", action: "notify", inputs: [{ param: "to", source: ref }] },
      ],
      edges: [{ from: "n_when", to: "n_find" }],
    },
  },
};

test("what a proposal, a manager's step or a workflow already holds is taken as it is: an older version dropped the unknown fields before storing it", () => {
  for (const [name, input] of Object.entries(SAMPLES)) {
    const tool = ALL_TOOLS.find((t) => t.name === name)!;
    // How an item was parsed, then stored, while its tool was lenient.
    const stored = procedureOf(router, tool.path)["~orpc"].inputSchema!.parse(withMadeUp(input));
    expect(JSON.stringify(stored), name).not.toContain("madeUp");
    expect(tool.input.parse(stored), name).toEqual(stored);
    expect(tool.input.safeParse(withMadeUp(input)).success, name).toBe(false);
  }
});

test("an unknown field of a choice between forms is named too", () => {
  const price = ALL_TOOLS.find((t) => t.name === "spending_set_price")!;
  const change = { harnessId: "hrn_1", model: "m", price: { free: true, madeUp: 1 } };
  expect(price.input.safeParse({ change, before: null }).error?.issues).toMatchObject([{ path: ["change", "price"], message: 'Unrecognized key: "madeUp"' }]);
});

test("a call or a proposed item with an unknown field changes nothing and names it; a null for an optional field is that field left out", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure", "data"] }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", rateCap: 7, config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const job: JobIdentity = { runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: agent.id };
  const tool = (name: string, input: unknown) => callPlatformTool(context, job, name, input);
  const propose = (items: unknown[], more = {}) => tool("propose", { outcome: "A desk", difference: "Today none.", items, ...more });

  expect(await tool("tables_create", { name: "Leads", colour: "red" })).toEqual({ ok: false, error: 'input: Unrecognized key: "colour"' });
  expect(await call(router.tables.list, undefined, { context })).toEqual([]);
  const config = { kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" };
  const item = (over: object) => ({ tool: "triggers_create", input: { agentId: agent.id, name: "Weekly", instructions: "Go.", config, ...over } });
  expect(await propose([item({ config: { ...config, everyMinutes: 5 } })])).toEqual({
    ok: false,
    error: 'Item 1 (triggers_create): config: Unrecognized key: "everyMinutes"',
  });
  expect(await propose([item({})], { group: [] })).toEqual({ ok: false, error: 'input: Unrecognized key: "group"' });
  // A read goes on ignoring one.
  expect(await tool("tables_list", { colour: "red" })).toMatchObject({ ok: true });

  // A null keeps what an update leaves out, takes a default, and still means itself where a field takes null.
  const made = await propose([
    { tool: "triggers_update", input: { id: trigger.id, name: "Start", rateCap: null, config: null, takeOver: null } },
    item({ rateCap: null, workspaceKey: null }),
  ]);
  expect(made).toMatchObject({ ok: true });
  const { proposalId } = (made as { output: { proposalId: string } }).output;
  await approveAs(context.db, proposalId, context.ownerId);
  expect(await tool("proposal_apply", { proposalId })).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }, { outcome: "made" }] } });
  const [start, weekly] = await call(router.triggers.list, { agentId: agent.id }, { context });
  expect(start).toMatchObject({ name: "Start", rateCap: 7, config: { kind: "manual" } });
  expect(weekly).toMatchObject({ name: "Weekly", rateCap: 60, config });
  const update = ALL_TOOLS.find((t) => t.name === "agents_update")!;
  const parsed = update.input.parse({ id: "agent_1", name: "Clerk", harnessId: "hrn_1", systemPrompt: "", description: null, model: null });
  expect(parsed).toMatchObject({ model: null });
  expect(parsed).not.toHaveProperty("description");
});
