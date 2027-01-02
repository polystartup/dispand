import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { z } from "zod";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { say, stored } from "../messages/index.ts";
import { AuditListInput } from "../audit/list.ts";
import { ALL_TOOLS } from "./call.ts";
import { proposable } from "./proposals.ts";
import { type Permission, PERMISSIONS } from "../db/schema.ts";
import { jobPermitted, manager, permitted } from "../rpc/context.ts";
import { englishSetup, englishStored, NOT_TOOLS, PLATFORM_TOOLS, procedureOf, procedurePaths } from "./tools.ts";

const toolPaths = PLATFORM_TOOLS.map((t) => t.path);

test("every procedure of the router is a tool or declared not a tool, never both", () => {
  const paths = procedurePaths(router);
  const declared = [...toolPaths, ...NOT_TOOLS];
  // A procedure in neither list: declare it in platform/tools.ts, as a tool of a bundle or in NOT_TOOLS.
  expect(paths.filter((p) => !declared.includes(p))).toEqual([]);
  // A stale entry: the procedure is gone or was renamed.
  expect(declared.filter((p) => !paths.includes(p))).toEqual([]);
  expect(toolPaths.filter((p) => NOT_TOOLS.includes(p))).toEqual([]);
  expect(new Set(declared).size).toBe(declared.length);
});

test("a procedure nobody declared fails the walk", () => {
  const paths = procedurePaths({ ...router, extra: { thing: router.tables.list } });
  expect(paths).toContain("extra.thing");
  expect([...toolPaths, ...NOT_TOOLS]).not.toContain("extra.thing");
});

/** An input as an agent reads it, whether or not it takes a field it doesn't have. */
const openJson = (input: z.ZodType) =>
  JSON.parse(JSON.stringify(z.toJSONSchema(input, { io: "input" })), (key, value: unknown) =>
    key === "additionalProperties" && value === false ? undefined : value,
  ) as unknown;

test("tool names are unique, at most 64 characters, and their input is the procedure's own schema, a write's refusing unknown fields", () => {
  expect(new Set(PLATFORM_TOOLS.map((t) => t.name)).size).toBe(PLATFORM_TOOLS.length);
  for (const tool of PLATFORM_TOOLS) {
    expect(tool.name).toBe(tool.path.replace(".", "_").replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`));
    expect(tool.name).toMatch(/^[a-z_]{1,64}$/);
    expect(tool.description.length).toBeGreaterThan(10);
    const own = (procedureOf(router, tool.path) as unknown as { "~orpc": { inputSchema?: unknown } })["~orpc"].inputSchema;
    // A procedure without input takes an empty object as a tool.
    // What a person's page names is no agent's to give.
    // Nor who may open an agent.
    const kept = tool.path === "agents.create" ? "access" : "accounts";
    const given = own instanceof z.ZodObject && kept in own.shape ? own.omit({ [kept]: true } as never) : own;
    // A write's, but that it refuses a field it doesn't have (`strictInput`).
    // The Audit's person filter is people's alone (`audit/download.test.ts`).
    if (tool.name === "audit_list") expect(tool.input).toBe(AuditListInput);
    else if (own && (tool.write || tool.grant)) expect(openJson(tool.input), tool.name).toEqual(openJson(given as z.ZodType));
    else if (own) expect(tool.input).toBe(own);
    else expect(tool.input.safeParse({}).success).toBe(true);
  }
});

test("the tools are exactly the data and configure ones, on tables, fields, rows, agents, harness limits, triggers, tools, plugins, Jobs, workflows, the checkpoint, spending, the review, Audit and the ready-made setups only", () => {
  const of = (bundle: string) =>
    PLATFORM_TOOLS.filter((t) => t.bundle === bundle)
      .map((t) => t.name)
      .sort();
  expect(of("data")).toEqual([
    "rows_create",
    "rows_delete",
    "rows_get",
    "rows_import_file",
    "rows_list",
    "rows_summary",
    "rows_update",
    "tables_get",
    "tables_list",
  ]);
  expect(of("configure")).toEqual([
    "agents_create",
    "agents_create_from_template",
    "agents_delete",
    "agents_draft",
    "agents_duplicate",
    "agents_get",
    "agents_list",
    "agents_record",
    "agents_set_tool_permission",
    "agents_tool_ask",
    "agents_unlink",
    "agents_update",
    "audit_list",
    "fields_create",
    "fields_delete",
    "fields_reorder",
    "fields_retype",
    "fields_update",
    "harnesses_limits",
    "harnesses_set_limit",
    "jobs_def",
    "jobs_did",
    "jobs_get",
    "jobs_list",
    "marketplaces_add",
    "plugins_discover",
    "plugins_install",
    "plugins_list",
    "plugins_preview",
    "spending_agent",
    "spending_job",
    "spending_month",
    "spending_trigger",
    "starters_get",
    "tables_create",
    "tables_delete",
    "tables_rename",
    "tables_set_primitive",
    "tools_add",
    "tools_add_from_catalog",
    "tools_catalog",
    "tools_delete",
    "tools_get",
    "tools_list",
    "triggers_create",
    "triggers_delete",
    "triggers_get",
    "triggers_hold",
    "triggers_list",
    "triggers_release",
    "triggers_update",
    "workflows_get",
    "workflows_list",
    "workflows_save",
    "workspace_checkpoint",
    "workspace_create_team",
    "workspace_delete_team",
    "workspace_review",
    "workspace_set_checkpoint",
    "workspace_teams",
    "workspace_update_team",
  ]);
  expect(PLATFORM_TOOLS).toHaveLength(70);
  expect(
    PLATFORM_TOOLS.every((t) =>
      [
        "tables",
        "fields",
        "rows",
        "agents",
        "harnesses",
        "triggers",
        "tools",
        "workspace",
        "jobs",
        "workflows",
        "audit",
        "plugins",
        "marketplaces",
        "spending",
        "starters",
      ].includes(t.path.split(".")[0]!),
    ),
  ).toBe(true);
  // Of Jobs and workflows, only reads: an agent never starts, stops or answers one through these.
  expect(
    PLATFORM_TOOLS.filter((t) => t.path.startsWith("jobs.") || t.path.startsWith("workflows."))
      .map((t) => t.path)
      .sort(),
  ).toEqual(["jobs.def", "jobs.did", "jobs.get", "jobs.list", "workflows.get", "workflows.list", "workflows.save"]);
  // Of harnesses, only their limits (with what each is, never its key): an agent never changes a harness's runner, model or key.
  expect(PLATFORM_TOOLS.filter((t) => t.path.startsWith("harnesses.")).map((t) => t.path)).toEqual(["harnesses.limits", "harnesses.setLimit"]);
  // Of spending's procedures, only these reads: an agent writes none, and changes what the workspace may spend through `SPENDING_PROPOSALS` alone.
  expect(
    PLATFORM_TOOLS.filter((t) => t.path.startsWith("spending."))
      .map((t) => [t.path, !!(t.grant || t.write)])
      .sort(),
  ).toEqual([
    ["spending.agent", false],
    ["spending.job", false],
    ["spending.month", false],
    ["spending.trigger", false],
  ]);
  // What changes what agents may do is marked: it runs only on a proposal a person approved.
  expect(
    PLATFORM_TOOLS.filter((t) => t.grant)
      .map((t) => t.name)
      .sort(),
  ).toEqual([
    "agents_create",
    "agents_create_from_template",
    "agents_delete",
    "agents_draft",
    "agents_duplicate",
    "agents_set_tool_permission",
    "agents_unlink",
    "agents_update",
    "fields_delete",
    "fields_retype",
    "harnesses_set_limit",
    "marketplaces_add",
    "plugins_install",
    "tables_delete",
    "tools_add",
    "tools_add_from_catalog",
    "tools_delete",
    "triggers_create",
    "triggers_delete",
    "triggers_hold",
    "triggers_release",
    "triggers_update",
    "workflows_save",
    "workspace_create_team",
    "workspace_delete_team",
    "workspace_set_checkpoint",
    "workspace_update_team",
  ]);
  // What needs a person, and what agents never touch, are named as not tools. Audit retention is
  // the owner's only, not even a grant: shortening it erases the trail of what agents did.
  for (const path of [
    "auth.setup",
    "auth.resetPassword",
    "runners.approvePairing",
    "tools.create",
    "tools.update",
    "tools.refresh",
    "jobs.start",
    "jobs.consults",
    "runs.get",
    "runs.list",
    "questions.list",
    "questions.answer",
    "files.upload",
    "audit.traceUrl",
    "audit.download",
    "organization.retention",
    "organization.setRetention",
    "organization.disableTwoFactor",
    "workspace.strictPermissions",
    "workspace.setStrictPermissions",
  ]) {
    expect(NOT_TOOLS).toContain(path);
  }
});

test("tables of a call: a row id gives its table, several rows every table, tables.create none", async () => {
  const context = await ownerContext();
  const t1 = await call(router.tables.create, { name: "Clients" }, { context });
  const t2 = await call(router.tables.create, { name: "Matters" }, { context });
  const r1 = await call(router.rows.create, { tableId: t1.id }, { context });
  const r2 = await call(router.rows.create, { tableId: t2.id }, { context });
  const field = await call(router.fields.create, { tableId: t2.id, name: "Title", type: "text" }, { context });
  const tablesOf = (name: string, input: unknown) => PLATFORM_TOOLS.find((t) => t.name === name)!.tables(context.db, context.workspaceId, input);

  expect(await tablesOf("rows_get", { id: r1.id })).toEqual([t1.id]);
  expect(await tablesOf("rows_update", { id: r2.id, values: {} })).toEqual([t2.id]);
  expect((await tablesOf("rows_delete", { ids: [r1.id, r2.id] })).sort()).toEqual([t1.id, t2.id].sort());
  expect(await tablesOf("rows_list", { tableId: t1.id })).toEqual([t1.id]);
  expect(await tablesOf("rows_summary", { tableId: t1.id })).toEqual([t1.id]);
  expect(await tablesOf("rows_create", { tableId: t2.id })).toEqual([t2.id]);
  expect(await tablesOf("tables_get", { id: t1.id })).toEqual([t1.id]);
  expect(await tablesOf("tables_rename", { id: t1.id, name: "X" })).toEqual([t1.id]);
  expect(await tablesOf("fields_create", { tableId: t2.id, name: "N", type: "text" })).toEqual([t2.id]);
  expect(await tablesOf("fields_update", { id: field.id, name: "Name" })).toEqual([t2.id]);
  expect(await tablesOf("fields_reorder", { tableId: t2.id, fieldIds: [field.id] })).toEqual([t2.id]);
  expect(await tablesOf("tables_create", { name: "New" })).toEqual([]);
  expect(await tablesOf("tables_list", {})).toEqual([]);
  // An id that names nothing (or another workspace's row) names an unknown table: never "no table".
  expect(await tablesOf("rows_get", { id: "row_nobody" })).toEqual([null]);
  expect(await tablesOf("rows_delete", { ids: [r1.id, "row_nobody"] })).toContain(null);
  expect(await tablesOf("fields_update", { id: "field_nobody" })).toEqual([null]);
});

test('tables.list\'s filter keeps only the tables in scope; "all" keeps everything', () => {
  const list = PLATFORM_TOOLS.find((t) => t.name === "tables_list")!;
  const output = [
    { id: "t1", name: "A" },
    { id: "t2", name: "B" },
  ];
  expect(list.filter!(output, ["t2"])).toEqual([{ id: "t2", name: "B" }]);
  expect(list.filter!(output, "all")).toEqual(output);
  expect(list.filter!(output, [])).toEqual([]);
});

test("every tool's input has a JSON Schema an MCP client or a model can read", () => {
  for (const tool of ALL_TOOLS) {
    const schema = z.toJSONSchema(tool.input, { io: "input" });
    expect(schema, tool.name).toMatchObject({ type: "object" });
    // A pattern of Unicode properties: OpenAI refuses the whole call, whatever tool the model would use. Such a check is a `refine`.
    expect(JSON.stringify(schema), tool.name).not.toContain("\\\\p{");
  }
});

test("plugins_install tells an agent its setup report in English sentences, never keys, and is filtered by that tool", () => {
  const report = {
    pluginId: "plugin_1",
    setup: {
      outcomes: [
        { $item: 0, tool: "tables_create", outcome: "refused", error: say("plugins.setup.noRef") },
        { $item: 1, tool: "agents_create", outcome: "refused", error: { text: "As it came" } },
        { $item: 2, tool: "x", outcome: "made" },
      ],
      waiting: [{ definition: "tool:a", reason: say("plugins.setup.waiting.noTool", { tool: "a" }) }],
    },
  };
  expect(PLATFORM_TOOLS.find((t) => t.path === "plugins.install")!.filter).toBe(englishSetup);
  expect(englishSetup(report)).toEqual({
    pluginId: "plugin_1",
    setup: {
      outcomes: [
        { $item: 0, tool: "tables_create", outcome: "refused", error: "It names an item that created nothing." },
        { $item: 1, tool: "agents_create", outcome: "refused", error: "As it came" },
        { $item: 2, tool: "x", outcome: "made" },
      ],
      waiting: [
        { definition: "tool:a", reason: "“a” isn't added as a tool yet: the agent is made without it, and gets it at the next update after you add it." },
      ],
    },
  });
  expect(englishSetup({ pluginId: "plugin_1" })).toEqual({ pluginId: "plugin_1" });
});

test("what an agent reads of a stored failure or a returned message is its English sentence, the tools that carry them filtered", () => {
  const out = [
    {
      error: stored("engine.fail.stopped"),
      reason: say("marketplaceFile.source.repo"),
      note: "As it came",
      at: new Date(0),
      nested: { actionsError: stored("tools.fail.timeout", { host: "a.example" }) },
    },
  ];
  expect(englishStored(out)).toEqual([
    {
      error: "Stopped.",
      reason: "Its GitHub repository isn't owner/name.",
      note: "As it came",
      at: new Date(0),
      nested: { actionsError: "a.example didn't answer in time." },
    },
  ]);
  // A transcript's text or a schema that looks like a message stays as it is; a stored value that isn't one reads as it was stored.
  const quoted = {
    text: stored("engine.fail.stopped"),
    schema: { key: "engine.fail.stopped" },
    error: '{"key":"tools.fail.timeout","values":null}',
    old: { error: "Plain words" },
  };
  expect(englishStored(quoted)).toEqual(quoted);
  for (const path of [
    "triggers.list",
    "triggers.get",
    "jobs.list",
    "jobs.get",
    "tools.list",
    "tools.get",
    "tools.add",
    "tools.addFromCatalog",
    "plugins.discover",
  ])
    expect(PLATFORM_TOOLS.find((t) => t.path === path)!.filter, path).toBe(englishStored);
});

test("every item tool names the permission its procedure takes, as the procedure's own middleware says", () => {
  const middlewares = (path: string) => (procedureOf(router, path) as unknown as { "~orpc": { middlewares: unknown[] } })["~orpc"].middlewares;
  const items = ALL_TOOLS.filter(proposable);
  expect(items.length).toBeGreaterThan(10);
  // The item tools that run here, no procedure, each classified by hand: a new one fails until it is. A spending change
  // takes budgets (it checks its approver at apply); a page (by its powers, `pagePermissions`), a memory write and a skill take any approver.
  const RUN_HERE: Record<string, Permission | undefined> = {
    memory_add: undefined,
    memory_update: undefined,
    memory_remove: undefined,
    pages_build: undefined,
    // Any member may edit a skill today: any approver.
    skills_write: undefined,
    spending_set_budget: "budgets",
    spending_set_job_limit: "budgets",
    spending_set_price: "budgets",
    spending_set_time_zone: "budgets",
    spending_set_runner_plan_limit: "budgets",
    // Its subscriber's alone, manager or not: checked at apply too.
    spending_set_plan_limit: undefined,
  };
  expect(items.filter((tool) => tool.run).map((tool) => tool.name)).toEqual(Object.keys(RUN_HERE));
  // No item's procedure is on the manager gate: each takes a permission, or none.
  expect(items.filter((tool) => !tool.run && middlewares(tool.path).includes(manager)).map((tool) => tool.name)).toEqual([]);
  // A Job's gate alone counts too: its procedure lets a person change their own items, never a Job past the permission.
  const gate = (path: string) => PERMISSIONS.find((p) => middlewares(path).includes(permitted[p]) || middlewares(path).includes(jobPermitted[p]));
  const needs = (tool: (typeof items)[number]) => (tool.run ? RUN_HERE[tool.name] : gate(tool.path));
  expect(items.filter((tool) => tool.permission !== needs(tool)).map((tool) => tool.name)).toEqual([]);
});
