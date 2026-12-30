import { permissionsOf } from "./test-support.ts";
import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { agents as agentsTable, agentTools, runners as runnersTable, tables as tablesTable, tools, user, organizations, workspaces } from "../db/schema.ts";
import { PLATFORM_TOOLS } from "../platform/tools.ts";
import { refreshActions } from "../tools/store.ts";
import { router } from "../rpc/router.ts";
import { forced } from "../db/test-support.ts";
import { addRunner, runnerWithClis, asCli, harnessIn, ownerContext, recordingDb } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";

async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  return { context, harness };
}

test("agent create, get, list, update, delete", async () => {
  const { context, harness } = await setup();
  const created = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "Be brief." }, { context });
  expect(created).toEqual({
    id: expect.stringMatching(/^agent_/),
    ownerId: context.ownerId,
    access: "workspace",
    name: "Writer",
    extraInstructions: "",
    template: null,
    description: "",
    harnessId: harness.id,
    modelRule: null,
    systemPrompt: "Be brief.",
    bundles: [],
    dataTables: "all",
    selfLearning: [],
    consultMode: "disabled",
    escalateMode: "disabled",
    preferAgents: false,
    canWait: true,
    pushDefaultBranch: false,
    keepsOwnSettings: false,
    plugin: null,
  });
  expect(await call(router.agents.get, { id: created.id }, { context })).toEqual({
    ...created,
    skills: [],
    tools: [],
    consults: [],
    escalations: [],
    edits: true,
  });
  expect(await call(router.agents.list, undefined, { context })).toEqual([created]);

  const updated = await call(router.agents.update, { id: created.id, name: "Editor", harnessId: harness.id, systemPrompt: "Be kind." }, { context });
  expect(updated).toEqual({ ...created, name: "Editor", systemPrompt: "Be kind." });
  expect(await call(router.agents.get, { id: created.id }, { context })).toEqual({
    ...updated,
    skills: [],
    tools: [],
    consults: [],
    escalations: [],
    edits: true,
  });

  const withModel = await call(router.agents.update, { ...updated, model: " sonnet " }, { context });
  expect(withModel).toEqual({ ...updated, model: "sonnet" });
  expect(await call(router.agents.get, { id: created.id }, { context })).toEqual({
    ...withModel,
    skills: [],
    tools: [],
    consults: [],
    escalations: [],
    edits: true,
  });
  const { id, name, harnessId, systemPrompt } = withModel;
  // Left out, the model stays; null clears it.
  expect(await call(router.agents.update, { id, name, harnessId, systemPrompt }, { context })).toEqual(withModel);
  expect(await call(router.agents.update, { id, name, harnessId, systemPrompt, model: null }, { context })).toEqual(updated);

  await call(router.agents.delete, { id: created.id }, { context });
  expect(await call(router.agents.list, undefined, { context })).toEqual([]);
  await expect(call(router.agents.get, { id: created.id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("additional instructions belong to an agent made from a template: one of its own has one text, never a second unseen one", async () => {
  const { context, harness } = await setup();
  const base = { name: "Writer", harnessId: harness.id, systemPrompt: "Be brief." };
  await expect(call(router.agents.create, { ...base, extraInstructions: "Sign as the firm." }, { context })).rejects.toThrow(/made from a template/);
  const created = await call(router.agents.create, base, { context });
  await expect(call(router.agents.update, { ...base, id: created.id, extraInstructions: "Sign as the firm." }, { context })).rejects.toThrow(
    /made from a template/,
  );
  // Empty is no second text: a save that sends it as it is goes through.
  await call(router.agents.update, { ...base, id: created.id, extraInstructions: "" }, { context });
});

test("an agent retains its effort across unrelated edits and clears it when switching to a harness without effort", async () => {
  const { context, harness } = await setup();
  const fields = { name: "Writer", harnessId: harness.id, systemPrompt: "" };
  const agent = await call(router.agents.create, { ...fields, effort: "medium" }, { context });
  const edit = { ...fields, id: agent.id, name: "Editor" };
  expect((await call(router.agents.update, edit, { context })).effort).toBe("medium");

  const endpoint = await call(
    router.harnesses.create,
    {
      type: "cloud",
      kind: "openai-compatible",
      name: "Endpoint",
      baseUrl: "https://llm.test/v1",
      model: "m",
      systemPrompt: "",
    },
    { context },
  );
  await expect(call(router.agents.update, { ...edit, harnessId: endpoint.id, effort: "high" }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect((await call(router.agents.update, { ...edit, harnessId: endpoint.id }, { context })).effort).toBeUndefined();
});

test("an agent keeps its model across edits that leave it out, and loses it with its harness", async () => {
  const { context, harness } = await setup();
  const fields = { name: "Writer", harnessId: harness.id, systemPrompt: "" };
  const agent = await call(router.agents.create, { ...fields, model: "haiku" }, { context });
  expect((await call(router.agents.update, { ...fields, id: agent.id, systemPrompt: "New" }, { context })).model).toBe("haiku");
  const other = asCli(
    await call(router.harnesses.create, { name: "Other", runnerId: harness.runnerId, kind: "claude-code", permissionMode: "default" }, { context }),
  );
  expect((await call(router.agents.update, { ...fields, id: agent.id, harnessId: other.id }, { context })).model).toBeUndefined();
});

test("a save names the values it was made from: one whose field moved since is refused, the fields it leaves out stay", async () => {
  const { context, harness } = await setup();
  const fields = { name: "Writer", harnessId: harness.id, systemPrompt: "Old" };
  const agent = await call(router.agents.create, { ...fields, bundles: ["data", "configure"] }, { context });
  // An approval meanwhile: new instructions, configure taken away.
  await call(router.agents.update, { ...fields, id: agent.id, systemPrompt: "Approved", bundles: ["data"] }, { context });
  // The page opened before it: its instructions as read are refused; leaving the rights out keeps them.
  const stale = { ...fields, id: agent.id, description: "New", read: { systemPrompt: "Old", description: "" } };
  await expect(call(router.agents.update, stale, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  const read = { name: "Writer", harnessId: harness.id, systemPrompt: "Approved", description: "", skillPackageIds: [], toolIds: [] };
  const saved = await call(router.agents.update, { ...read, id: agent.id, description: "New", read }, { context });
  expect(saved).toMatchObject({ description: "New", systemPrompt: "Approved", bundles: ["data"] });
  // Who it may ask, as read before someone was taken off, is refused too.
  await call(router.agents.update, { ...read, id: agent.id, escalations: [{ userId: context.ownerId }] }, { context });
  await call(router.agents.update, { ...read, id: agent.id, escalations: [] }, { context });
  const back = { ...read, id: agent.id, escalations: [{ userId: context.ownerId }], read: { escalations: [{ userId: context.ownerId }] } };
  await expect(call(router.agents.update, back, { context })).rejects.toMatchObject({ code: "CONFLICT" });
});

test("two people who change the same agent's tags from one read: the second save is refused, not written over the first", async () => {
  const { context, harness } = await setup();
  const fields = { name: "Writer", harnessId: harness.id, systemPrompt: "" };
  const agent = await call(router.agents.create, { ...fields, modelRule: { v: 1, class: ["economy"] } }, { context });
  const read = { modelRule: agent.modelRule };
  const first = await call(router.agents.update, { ...fields, id: agent.id, modelRule: { v: 1, class: ["frontier"] }, read }, { context });
  const second = call(router.agents.update, { ...fields, id: agent.id, modelRule: { v: 1, class: ["premium"] }, read }, { context });
  await expect(second).rejects.toMatchObject({ code: "CONFLICT" });
  // Switching to Fixed from the rule as read is refused too.
  await expect(call(router.agents.update, { ...fields, id: agent.id, modelRule: null, read }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await call(router.agents.get, { id: agent.id }, { context })).modelRule).toEqual(first.modelRule);
});

test("a save from an agent with no rule (Fixed) read as none goes through", async () => {
  const { context, harness } = await setup();
  const fields = { name: "Writer", harnessId: harness.id, systemPrompt: "" };
  const agent = await call(router.agents.create, { ...fields, modelRule: null }, { context });
  const saved = await call(router.agents.update, { ...fields, id: agent.id, modelRule: { v: 1, class: ["economy"] }, read: { modelRule: null } }, { context });
  expect(saved.modelRule).toMatchObject({ class: ["economy"] });
});

test("cannot reference another workspace's harness", async () => {
  const { context, harness } = await setup();
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await harnessIn(context.db, "ws_other", "user_other", "harness_other");
  await expect(call(router.agents.create, { name: "A", harnessId: "harness_other", systemPrompt: "" }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  const agent = await call(router.agents.create, { name: "A", harnessId: harness.id, systemPrompt: "" }, { context });
  await expect(call(router.agents.update, { id: agent.id, name: "A", harnessId: "harness_other", systemPrompt: "" }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

test("a harness on a runner unpaired since is no agent's", async () => {
  const { context, harness } = await setup();
  await context.db.update(runnersTable).set({ revokedAt: new Date() }).where(eq(runnersTable.id, harness.runnerId));
  await expect(call(router.agents.create, { name: "A", harnessId: harness.id, systemPrompt: "" }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

test("agent names are required", async () => {
  const { context, harness } = await setup();
  await expect(call(router.agents.create, { name: "  ", harnessId: harness.id, systemPrompt: "" }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("agent models are validated like the harness's", async () => {
  const { context, harness } = await setup();
  for (const model of ["", "  ", "x".repeat(101), "op\u0000us"]) {
    await expect(call(router.agents.create, { name: "A", harnessId: harness.id, systemPrompt: "", model }, { context })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  }
});

test("agent procedures require the owner's session", async () => {
  const context = { ...(await ownerContext()), headers: new Headers() };
  for (const procedure of [
    call(router.agents.list, undefined, { context }),
    call(router.agents.get, { id: "x" }, { context }),
    call(router.agents.create, { name: "A", harnessId: "x", systemPrompt: "" }, { context }),
    call(router.agents.update, { id: "x", name: "A", harnessId: "x", systemPrompt: "" }, { context }),
    call(router.agents.delete, { id: "x" }, { context }),
  ]) {
    await expect(procedure).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  }
});

/** Two HTTP tools of the owner, inserted as rows (no server needed to attach them). */
async function withTools(context: Awaited<ReturnType<typeof ownerContext>>) {
  for (const [id, name] of [
    ["tool_gh", "GitHub"],
    ["tool_fc", "Firecrawl"],
  ]) {
    await context.db.insert(tools).values({
      id: id!,
      ownerId: context.ownerId,
      workspaceId: context.workspaceId,
      name: name!,
      kind: "http",
      url: "https://example.com/mcp",
      transport: "streamable-http",
    });
  }
}

async function skill(context: Awaited<ReturnType<typeof ownerContext>>, name: string, requiredToolIds: string[]) {
  const { packageId } = await call(router.skills.create, { name, description: `Does ${name}.`, instructions: "x", requiredToolIds }, { context });
  return packageId;
}

test("adding a skill adds its required tools, locked; removing the skill removes them", async () => {
  const { context, harness } = await setup();
  await withTools(context);
  const review = await skill(context, "review", ["tool_gh"]);
  const agent = await call(router.agents.create, { name: "Reviewer", harnessId: harness.id, systemPrompt: "", skillPackageIds: [review] }, { context });
  const got = await call(router.agents.get, { id: agent.id }, { context });
  expect(got.skills).toEqual([{ packageId: review, name: "review" }]);
  expect(got.tools).toEqual([{ toolId: "tool_gh", name: "GitHub", kind: "http", explicit: false, lockedBy: ["review"] }]);

  const { id, name, harnessId, systemPrompt } = agent;
  await call(router.agents.update, { id, name, harnessId, systemPrompt, skillPackageIds: [] }, { context });
  expect(await call(router.agents.get, { id }, { context })).toMatchObject({ skills: [], tools: [], consults: [], escalations: [], edits: true });
});

test("a tool both explicit and required stays after the skill is removed", async () => {
  const { context, harness } = await setup();
  await withTools(context);
  const review = await skill(context, "review", ["tool_gh"]);
  const agent = await call(
    router.agents.create,
    { name: "Reviewer", harnessId: harness.id, systemPrompt: "", skillPackageIds: [review], toolIds: ["tool_gh", "tool_fc"] },
    { context },
  );
  expect((await call(router.agents.get, { id: agent.id }, { context })).tools).toEqual([
    { toolId: "tool_fc", name: "Firecrawl", kind: "http", explicit: true, lockedBy: [] },
    { toolId: "tool_gh", name: "GitHub", kind: "http", explicit: true, lockedBy: ["review"] },
  ]);
  const { id, name, harnessId, systemPrompt } = agent;
  await call(router.agents.update, { id, name, harnessId, systemPrompt, toolIds: ["tool_gh"] }, { context });
  const got = await call(router.agents.get, { id }, { context });
  expect(got.skills).toEqual([]);
  expect(got.tools).toEqual([{ toolId: "tool_gh", name: "GitHub", kind: "http", explicit: true, lockedBy: [] }]);
});

test("a skill's new required tool reaches the agents that have the skill", async () => {
  const { context, harness } = await setup();
  await withTools(context);
  const review = await skill(context, "review", []);
  const agent = await call(router.agents.create, { name: "Reviewer", harnessId: harness.id, systemPrompt: "", skillPackageIds: [review] }, { context });
  await call(
    router.skills.update,
    { packageId: review, name: "review", description: "Does review.", instructions: "x", requiredToolIds: ["tool_fc"] },
    { context },
  );
  expect((await call(router.agents.get, { id: agent.id }, { context })).tools).toEqual([
    { toolId: "tool_fc", name: "Firecrawl", kind: "http", explicit: false, lockedBy: ["review"] },
  ]);
});

test("another workspace's (or an unknown) skill or tool is NOT_FOUND, and nothing is saved", async () => {
  const { context, harness } = await setup();
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await context.db.insert(tools).values({
    id: "tool_eve",
    ownerId: "user_other",
    workspaceId: "ws_other",
    name: "Eve's",
    kind: "http",
    url: "https://example.com/mcp",
    transport: "streamable-http",
  });
  const base = { name: "A", harnessId: harness.id, systemPrompt: "" };
  for (const extra of [{ toolIds: ["tool_eve"] }, { toolIds: ["tool_missing"] }, { skillPackageIds: ["skillpkg_missing"] }]) {
    await expect(call(router.agents.create, { ...base, ...extra }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  expect(await call(router.agents.list, undefined, { context })).toEqual([]);
  const agent = await call(router.agents.create, base, { context });
  await expect(call(router.agents.update, { ...base, id: agent.id, name: "B", toolIds: ["tool_eve"] }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  expect(await call(router.agents.get, { id: agent.id }, { context })).toMatchObject({ name: "A", tools: [] });
});

test("tools.delete and skills.delete refused while an agent uses them", async () => {
  const { context, harness } = await setup();
  await withTools(context);
  const review = await skill(context, "review", ["tool_gh"]);
  const agent = await call(
    router.agents.create,
    { name: "Reviewer", harnessId: harness.id, systemPrompt: "", skillPackageIds: [review], toolIds: ["tool_fc"] },
    { context },
  );
  await expect(call(router.skills.delete, { packageId: review }, { context })).rejects.toMatchObject({
    code: "CONFLICT",
    message: "The agent “Reviewer” uses this skill.",
  });
  await expect(call(router.tools.delete, { id: "tool_fc" }, { context })).rejects.toMatchObject({
    code: "CONFLICT",
    message: "The agent “Reviewer” uses this tool.",
  });
  // Required by a skill: every agent with the skill gets it.
  await expect(call(router.tools.delete, { id: "tool_gh" }, { context })).rejects.toMatchObject({
    code: "CONFLICT",
    message: "The skill “review” requires this tool.",
  });

  await call(router.agents.delete, { id: agent.id }, { context });
  await call(router.skills.delete, { packageId: review }, { context });
  await call(router.tools.delete, { id: "tool_gh" }, { context });
  await call(router.tools.delete, { id: "tool_fc" }, { context });
  expect(await call(router.tools.list, undefined, { context })).toEqual([]);
});

test("runner tool on a cloud harness, or on another runner than the harness's, refused; a skill's required ones too", async () => {
  const { context, harness } = await setup();
  const { runnerId: other } = await addRunner(context, "Laptop");
  for (const [id, runnerId] of [
    ["tool_here", harness.runnerId],
    ["tool_there", other],
  ]) {
    await context.db
      .insert(tools)
      .values({ id: id!, ownerId: context.ownerId, workspaceId: context.workspaceId, name: id!, kind: "runner", runnerId, runnerTool: "fetch" });
  }
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context },
  );
  const agent = (harnessId: string, extra: { toolIds?: string[]; skillPackageIds?: string[] }) =>
    call(router.agents.create, { name: "A", harnessId, systemPrompt: "", ...extra }, { context });

  expect(await agent(harness.id, { toolIds: ["tool_here"] })).toMatchObject({ harnessId: harness.id });
  await expect(agent(cloud.id, { toolIds: ["tool_here"] })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "Runner tools only work with CLI harnesses: “tool_here” runs on a runner.",
  });
  await expect(agent(harness.id, { toolIds: ["tool_there"] })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "The tool “tool_there” runs on another runner than the agent's harness.",
  });
  const fetcher = await skill(context, "fetcher", ["tool_there"]);
  await expect(agent(harness.id, { skillPackageIds: [fetcher] })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "The tool “tool_there” runs on another runner than the agent's harness.",
  });
  // Update too.
  const plain = await agent(cloud.id, {});
  await expect(call(router.agents.update, { ...plain, toolIds: ["tool_here"] }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("an agent keeps its bundles and its tables; another workspace's table is never granted", async () => {
  const { context, harness } = await setup();
  const table = await call(router.tables.create, { name: "Clients" }, { context });
  const base = { name: "Clerk", harnessId: harness.id, systemPrompt: "" };
  const created = await call(router.agents.create, { ...base, bundles: ["data", "data"], dataTables: [table.id] }, { context });
  expect(created).toMatchObject({ bundles: ["data"], dataTables: [table.id] });

  const widened = await call(router.agents.update, { ...base, id: created.id, bundles: ["data", "configure"], dataTables: "all" }, { context });
  expect(widened).toMatchObject({ bundles: ["data", "configure"], dataTables: "all" });
  // An update that doesn't name them keeps them (the editor of an older client, a plugin update).
  expect(await call(router.agents.update, { ...base, id: created.id, name: "Renamed" }, { context })).toMatchObject({
    name: "Renamed",
    bundles: ["data", "configure"],
    dataTables: "all",
  });
  expect(await call(router.agents.get, { id: created.id }, { context })).toMatchObject({ bundles: ["data", "configure"], dataTables: "all" });

  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await context.db.insert(tablesTable).values({ id: "table_other", ownerId: "user_other", workspaceId: "ws_other", name: "Eve's" });
  // A table that isn't the owner's is never granted: it is left out, as a table deleted since is,
  // so an agent whose list names a deleted table can still be saved.
  expect(await call(router.agents.update, { ...base, id: created.id, dataTables: ["table_other", table.id, "table_nobody"] }, { context })).toMatchObject({
    dataTables: [table.id],
  });
  expect(await call(router.agents.create, { ...base, name: "Other", dataTables: ["table_nobody"] }, { context })).toMatchObject({ dataTables: [] });
  await expect(call(router.agents.create, { ...base, bundles: ["admin"] as never }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("a tool added to an agent starts with its read-only actions unasked, and only a person's change moves that", async () => {
  const { context, harness } = await setup();
  await withTools(context);
  const action = (name: string, readOnly?: true) => ({ name, description: "", inputSchema: { type: "object" }, ...(readOnly ? { readOnly } : {}) });
  await context.db
    .update(tools)
    .set({ actions: [action("search", true), action("send")] })
    .where(eq(tools.id, "tool_gh"));
  const agent = await call(router.agents.create, { name: "Reviewer", harnessId: harness.id, systemPrompt: "", toolIds: ["tool_gh"] }, { context });
  const unasked = async (toolId: string) => (await permissionsOf(context.db, agent.id, toolId)).unasked;
  expect(await unasked("tool_gh")).toEqual(["search"]);

  // The owner's list is kept when the agent is saved again, and a tool added then starts on its own.
  await call(router.agents.setToolPermission, { agentId: agent.id, toolId: "tool_gh", action: "search", permission: "ask" }, { context });
  const { id, name, harnessId, systemPrompt } = agent;
  await call(router.agents.update, { id, name, harnessId, systemPrompt, toolIds: ["tool_gh", "tool_fc"] }, { context });
  expect(await unasked("tool_gh")).toEqual([]);
  expect(await unasked("tool_fc")).toEqual([]);

  // The tool's server now calls `send` read-only: its claim grants nothing on an agent that has the tool.
  await context.db
    .update(tools)
    .set({ actions: [action("search", true), action("send", true)] })
    .where(eq(tools.id, "tool_gh"));
  await call(router.agents.update, { id, name, harnessId, systemPrompt, toolIds: ["tool_gh"] }, { context });
  expect(await unasked("tool_gh")).toEqual([]);
});

test("the owner takes an action off the asking ones and puts it back; nothing else can", async () => {
  const { context, harness } = await setup();
  await withTools(context);
  const action = (name: string, readOnly?: true) => ({ name, description: `Does ${name}`, inputSchema: { type: "object" }, ...(readOnly ? { readOnly } : {}) });
  await context.db
    .update(tools)
    .set({ actions: [action("search", true), action("send")] })
    .where(eq(tools.id, "tool_gh"));
  const review = await skill(context, "review", ["tool_fc"]);
  const agent = await call(
    router.agents.create,
    { name: "Reviewer", harnessId: harness.id, systemPrompt: "", skillPackageIds: [review], toolIds: ["tool_gh"] },
    { context },
  );
  const asks = async () => (await call(router.agents.toolAsk, { id: agent.id }, { context })).find((t) => t.toolId === "tool_gh")!.actions;
  const last30Days = { asked: 0, allowed: 0, declined: 0, people: 0, ran: 0 };
  const limits = { runWhen: [], neverWhen: [], ended: null, arguments: [], schema: expect.stringMatching(/^[0-9a-f]{64}$/) };
  expect(await asks()).toEqual([
    { name: "search", description: "Does search", readOnly: true, permission: "run", last30Days, limits },
    { name: "send", description: "Does send", readOnly: false, permission: "ask", last30Days, limits },
  ]);

  await call(router.agents.setToolPermission, { agentId: agent.id, toolId: "tool_gh", action: "send", permission: "run" }, { context });
  expect((await asks()).map((a) => a.permission)).toEqual(["run", "run"]);
  await call(router.agents.setToolPermission, { agentId: agent.id, toolId: "tool_gh", action: "search", permission: "ask" }, { context });
  expect((await asks()).map((a) => a.permission)).toEqual(["ask", "run"]);

  // An action the tool doesn't list, a tool that only comes with a skill, a tool the agent doesn't have, another owner's agent.
  for (const input of [
    { agentId: agent.id, toolId: "tool_gh", action: "delete" },
    { agentId: agent.id, toolId: "tool_fc", action: "search" },
    { agentId: agent.id, toolId: "tool_missing", action: "search" },
  ]) {
    await expect(call(router.agents.setToolPermission, { ...input, permission: "run" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  const { harnessId: eveHarness } = await harnessIn(context.db, "ws_other", "user_other");
  await context.db
    .insert(agentsTable)
    .values({ workspaceId: "ws_other", id: "agent_eve", ownerId: "user_other", name: "Eve's", harnessId: eveHarness, systemPrompt: "" });
  await context.db.insert(tools).values({
    id: "tool_eve",
    ownerId: "user_other",
    workspaceId: "ws_other",
    name: "Eve's GitHub",
    kind: "http",
    url: "https://example.com/mcp",
    transport: "streamable-http",
    actions: [action("search", true)],
  });
  await context.db.insert(agentTools).values({ agentId: "agent_eve", toolId: "tool_eve" });
  await expect(
    call(router.agents.setToolPermission, { agentId: "agent_eve", toolId: "tool_eve", action: "search", permission: "run" }, { context }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.agents.toolAsk, { id: "agent_eve" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });

  // An action the tool no longer lists grants nothing, and its Run ends with the listing.
  const [tool] = await context.db.select().from(tools).where(eq(tools.id, "tool_gh"));
  await refreshActions(context.db, context.secrets, { ...context.tools, listActions: async () => [action("search", true)] }, tool!);
  expect(await asks()).toEqual([{ name: "search", description: "Does search", readOnly: true, permission: "ask", last30Days, limits }]);
  await call(router.agents.setToolPermission, { agentId: agent.id, toolId: "tool_gh", action: "search", permission: "run" }, { context });
  expect((await permissionsOf(context.db, agent.id, "tool_gh")).unasked).toEqual(["search"]);
});

test("a Job changes the asking flags only on a proposal a person approved: the write is marked as a grant", () => {
  expect(PLATFORM_TOOLS.find((t) => t.path === "agents.setToolPermission")).toMatchObject({ bundle: "configure", grant: true });
  expect(PLATFORM_TOOLS.find((t) => t.path === "agents.toolAsk")?.grant).toBeUndefined();
});

test("a runner's catalog tool keeps its defaults when its server lists its actions later", async () => {
  const { context, harness } = await setup();
  await context.db.insert(tools).values({
    id: "mail",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "Mail",
    kind: "runner",
    catalogId: "gmail-runner",
    runnerId: harness.runnerId,
    runnerTool: "gmail",
  });
  const agent = await call(router.agents.create, { name: "Drafter", harnessId: harness.id, systemPrompt: "", toolIds: ["mail"] }, { context });
  expect((await permissionsOf(context.db, agent.id, "mail")).unasked).toContain("draft_email");
  await context.db
    .update(tools)
    .set({ actions: ["draft_email", "send_email"].map((name) => ({ name, description: "", inputSchema: { type: "object" } })) })
    .where(eq(tools.id, "mail"));
  const listed = await call(router.agents.toolAsk, { id: agent.id }, { context });
  expect(listed.find((t) => t.toolId === "mail")!.actions.map((a) => a.permission)).toEqual(["run", "ask"]);
});

test("an action can be off, ask, or run; re-enabling an off read-only action asks", async () => {
  const { context, harness } = await setup();
  await withTools(context);
  await context.db
    .update(tools)
    .set({ actions: [{ name: "read", description: "Read", inputSchema: {}, readOnly: true }] })
    .where(eq(tools.id, "tool_gh"));
  const agent = await call(router.agents.create, { name: "Reader", harnessId: harness.id, systemPrompt: "", toolIds: ["tool_gh"] }, { context });
  const change = (permission: "run" | "ask" | "off") =>
    call(router.agents.setToolPermission, { agentId: agent.id, toolId: "tool_gh", action: "read", permission }, { context });
  const read = async () => (await call(router.agents.toolAsk, { id: agent.id }, { context }))[0]!.actions[0]!.permission;
  expect(await read()).toBe("run");
  await change("off");
  expect(await read()).toBe("off");
  const { rememberAllowedAction } = await import("./tool-ask.ts");
  expect(await rememberAllowedAction(context.db, context.workspaceId, { agentId: agent.id, toolId: "tool_gh", action: "read" })).toBeNull();
  expect(await read()).toBe("off");
  await change("ask");
  expect(await read()).toBe("ask");
  await change("run");
  expect(await read()).toBe("run");
});

test("unrelated agent updates preserve off actions and cannot restore them through unasked lists", async () => {
  const { context, harness } = await setup();
  await withTools(context);
  await context.db
    .update(tools)
    .set({ actions: ["read", "send"].map((name) => ({ name, description: name, inputSchema: {} })) })
    .where(eq(tools.id, "tool_gh"));
  const fields = { name: "Mail", harnessId: harness.id, systemPrompt: "", toolIds: ["tool_gh"] };
  const agent = await call(router.agents.create, { ...fields, toolPermissions: [{ toolId: "tool_gh", unasked: ["read"] }] }, { context });
  await call(router.agents.setToolPermission, { agentId: agent.id, toolId: "tool_gh", action: "send", permission: "off" }, { context });
  await call(router.agents.update, { ...fields, id: agent.id, name: "Renamed", systemPrompt: "Updated" }, { context });
  const saved = () => permissionsOf(context.db, agent.id, "tool_gh");
  expect(await saved()).toMatchObject({ unasked: ["read"], denied: ["send"] });
  await expect(
    call(router.agents.update, { ...fields, id: agent.id, toolPermissions: [{ toolId: "tool_gh", unasked: ["send"] }] }, { context }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await saved()).toMatchObject({ unasked: ["read"], denied: ["send"] });
});

test("Off survives a missing discovery action while another permission changes", async () => {
  const { context, harness } = await setup();
  await withTools(context);
  const listed = ["read", "send"].map((name) => ({ name, description: name, inputSchema: {} }));
  await context.db.update(tools).set({ actions: listed }).where(eq(tools.id, "tool_gh"));
  const fields = { name: "Mail", harnessId: harness.id, systemPrompt: "", toolIds: ["tool_gh"] };
  const agent = await call(router.agents.create, fields, { context });
  const change = (action: string, permission: "run" | "ask" | "off") =>
    call(router.agents.setToolPermission, { agentId: agent.id, toolId: "tool_gh", action, permission }, { context });
  await change("send", "off");
  await context.db
    .update(tools)
    .set({ actions: listed.slice(0, 1) })
    .where(eq(tools.id, "tool_gh"));
  await change("read", "run");
  await call(router.agents.update, { ...fields, id: agent.id, name: "Renamed" }, { context });
  await context.db.update(tools).set({ actions: listed }).where(eq(tools.id, "tool_gh"));
  expect((await call(router.agents.toolAsk, { id: agent.id }, { context }))[0]!.actions.find((a) => a.name === "send")!.permission).toBe("off");
});

// A trigger created while its agent is being deleted, then started: on Postgres, the delete and
// the start would deadlock if they locked the trigger and the agent in opposite orders. Record the
// statements and check both lock `agents` before `triggers`.
test(
  "a trigger created and started during its agent's deletion: the start and the delete lock the agent before the trigger",
  { tags: ["pglite-only"] },
  async () => {
    // First: it empties the database, which the context below shares.
    const recording = await recordingDb();
    const { context, harness } = await setup();
    const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "Be brief." }, { context });
    recording.statements.length = 0;
    const locked = () =>
      recording.statements.splice(0).flatMap((q) => {
        const row = /^select .* from "(\w+)".* for (update|share)/s.exec(q);
        return row && (row[1] === "triggers" || row[1] === "agents") ? [row[1]] : [];
      });
    // Created after the delete read the agent's triggers: the delete never saw it.
    const trigger = await call(
      router.triggers.create,
      { agentId: agent.id, name: "Go", instructions: "Do it.", config: { kind: "manual", placement: "button" } },
      { context: { ...context, db: recording.db } },
    );
    // One insert, locking nothing first: it can't hold a row while it waits on another.
    expect(recording.statements.some((q) => q.startsWith('insert into "triggers"'))).toBe(true);
    expect(locked()).toEqual([]);
    await recording.db.transaction((tx) =>
      context.engine.createJob(tx, {
        ownerId: context.ownerId,
        agentId: agent.id,
        triggerId: trigger.id,
        cause: { kind: "user", depth: 0 },
        firing: { type: "manual" },
      }),
    );
    expect(locked()).toEqual(["agents", "triggers"]);
    await recording.db.transaction((tx) =>
      context.engine.deleteAgents(
        tx,
        { workspaceId: context.workspaceId, ownerId: context.ownerId, actor: { type: "user", userId: context.ownerId }, jobId: null },
        [agent.id],
      ),
    );
    expect(locked()).toEqual(["agents", "triggers"]);
    // Once the delete is through, the trigger went with its agent: starting it finds nothing.
    await expect(call(router.jobs.start, { triggerId: trigger.id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  },
);

test("deleting an agent with a Job going locks the agent before the Job's run, as every other writer of both does", { tags: ["pglite-only"] }, async () => {
  // First: it empties the database, which the context below shares.
  const recording = await recordingDb();
  const { context, harness } = await setup();
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "Be brief." }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Do it.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  await call(router.jobs.start, { triggerId: trigger.id }, { context });
  recording.statements.length = 0;
  await recording.db.transaction((tx) =>
    context.engine.deleteAgents(
      tx,
      { workspaceId: context.workspaceId, ownerId: context.ownerId, actor: { type: "user", userId: context.ownerId }, jobId: null },
      [agent.id],
    ),
  );
  const at = (table: string) => recording.statements.findIndex((q) => new RegExp(`^select .* from "${table}".* for (no key )?update`, "s").test(q));
  expect(at("agents")).toBeGreaterThanOrEqual(0);
  expect(at("agents")).toBeLessThan(at("runs"));
});

test(
  "an agent's save key-shares the tables it lists in one sorted statement, after the consult lock and before its row",
  { tags: ["pglite-only"] },
  async () => {
    // First: it empties the database, which the context below shares.
    const recording = await recordingDb();
    const { context, harness } = await setup();
    const ids = [];
    for (const name of ["Clients", "Orders"]) ids.push((await call(router.tables.create, { name }, { context })).id);
    const inRecording = { context: { ...context, db: recording.db } };
    const fields = { name: "Clerk", harnessId: harness.id, systemPrompt: "", dataTables: ids.toReversed() };
    const tablesLock = (q: string) => /^select .* from "tables" .* collate "C" for key share$/s.test(q);
    recording.statements.length = 0;
    const agent = await call(router.agents.create, fields, inRecording);
    expect(recording.statements.findIndex(tablesLock)).toBeGreaterThanOrEqual(0);
    expect(recording.statements.findIndex(tablesLock)).toBeLessThan(recording.statements.findIndex((q) => q.startsWith('insert into "agents"')));
    recording.statements.length = 0;
    await call(router.agents.update, { ...fields, id: agent.id }, inRecording);
    const at = (match: (q: string) => boolean) => recording.statements.findIndex(match);
    expect(recording.statements.filter(tablesLock)).toHaveLength(1);
    expect(at((q) => q.includes("pg_advisory_xact_lock"))).toBeLessThan(at(tablesLock));
    expect(at(tablesLock)).toBeLessThan(at((q) => q.startsWith('update "agents"')));
  },
);

// On PostgreSQL behind a pool only: PGlite's one connection never interleaves two transactions.
test.skipIf(!onPostgres)(
  "an agent saved with a table while it is deleted never keeps it, in either order, and neither waits on the other in a cycle",
  async () => {
    const { context, harness } = await setup();
    for (const saveFirst of [true, false]) {
      const table = await call(router.tables.create, { name: saveFirst ? "First" : "Second" }, { context });
      const fields = { name: saveFirst ? "First" : "Second", harnessId: harness.id, systemPrompt: "", dataTables: [table.id] };
      const agent = await call(router.agents.create, fields, { context });
      const save = () => call(router.agents.update, { ...fields, id: agent.id }, { context });
      const remove = () => call(router.tables.delete, { id: table.id }, { context });
      // Held, the table's row makes both wait at their lock of it: whichever comes first takes it next, and the
      // second waits for that one to end. The delete takes no agent.
      const results = await forced(
        context.db,
        (tx) => tx.select({ id: tablesTable.id }).from(tablesTable).where(eq(tablesTable.id, table.id)).for("update"),
        saveFirst ? save : remove,
        saveFirst ? remove : save,
      );
      expect(results).toEqual([null, null]);
      expect((await call(router.agents.get, { id: agent.id }, { context })).dataTables).toEqual([]);
    }
  },
);

test("saving an agent past a CLI session's 20 runner tools names the ones that will be left out; a cloud agent gets no warning", async () => {
  const { context, harness } = await setup();
  // Named so their order is the name order: "Tool 01" … "Tool 21".
  const ids = Array.from({ length: 21 }, (_, i) => `tool_${String(i + 1).padStart(2, "0")}`);
  await context.db.insert(tools).values(
    ids.map((id, i) => ({
      id,
      ownerId: context.ownerId,
      workspaceId: context.workspaceId,
      name: `Tool ${String(i + 1).padStart(2, "0")}`,
      kind: "runner" as const,
      runnerId: harness.runnerId,
      runnerTool: "fetch",
    })),
  );
  const fields = { name: "Busy", harnessId: harness.id, systemPrompt: "Be brief." };
  const fits = await call(router.agents.create, { ...fields, toolIds: ids.slice(0, 20) }, { context });
  expect(fits).not.toHaveProperty("leftOut");
  const past = await call(router.agents.update, { ...fields, id: fits.id, toolIds: ids }, { context });
  expect(past).toMatchObject({ leftOut: { skills: { max: 50, names: [] }, runnerTools: { max: 20, names: ["Tool 21"] } } });
  // The agent page reads it too.
  expect(await call(router.agents.get, { id: fits.id }, { context })).toMatchObject({
    leftOut: { skills: { max: 50, names: [] }, runnerTools: { max: 20, names: ["Tool 21"] } },
  });
  // A tool moved to another runner since doesn't reach its sessions: it isn't counted.
  const { runnerId: other } = await addRunner(context, "Laptop");
  await context.db.update(tools).set({ runnerId: other }).where(eq(tools.id, ids[0]!));
  expect(await call(router.agents.get, { id: fits.id }, { context })).not.toHaveProperty("leftOut");
  // A cloud harness gets no runner tool and no CLI session: nothing to warn about.
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  const plain = await call(router.agents.create, { ...fields, name: "Cloud", harnessId: cloud.id }, { context });
  expect(plain).not.toHaveProperty("leftOut");
});

test("an agent may have as many tools as a plugin's install gives it, and is still saved with them", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const ids = Array.from({ length: 101 }, (_, i) => `tool_${i}`);
  await context.db.insert(tools).values(
    ids.map((id) => ({
      id,
      ownerId: context.ownerId,
      workspaceId: context.workspaceId,
      name: id,
      kind: "http" as const,
      url: `https://${id.replace("_", "-")}.example.com/mcp`,
      transport: "streamable-http" as const,
    })),
  );
  const save = (toolIds: string[]) => call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds }, { context });
  await expect(save(ids)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const { id } = await save(ids.slice(0, 100));
  expect(await context.db.select().from(agentTools).where(eq(agentTools.agentId, id))).toHaveLength(100);
});
