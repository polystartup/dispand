import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import {
  accessGrants,
  agentConsults,
  agents,
  agentSkills,
  audit,
  pages,
  proposals,
  runLimits,
  runs,
  skillPackages,
  workflows,
  workflowVersions,
  type AccessLevel,
  ACCESS_LEVELS,
} from "../db/schema.ts";
import { ALL_TOOLS } from "../platform/call.ts";
import { harnessIn, ownerContext, personContext } from "../runners/test-support.ts";
import { CANT_OPEN, notThereFor } from "./cant-open.ts";
import { accessible } from "./check.ts";
import { KINDS } from "./kinds.ts";

// A Job of any agent but Stem reaches a restricted agent, page, workflow or skill only as its conversation reached it: its own agent, one it
// names to consult, one the conversation made, or the page or workflow it started from. Any list or search of the workspace gives it
// nothing else, whatever its person may open; Stem in its person's own chat reads all they may.

const CHAT = { trigger: { type: "manual", field: { id: "tr_chat", key: "trigger", label: "Chat", type: "chat" } }, steps: [], edges: [] } as never;

async function setup() {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  await personContext(owner, "sam", "member");
  const { harnessId } = await harnessIn(db, workspaceId, owner.ownerId);
  const agent = async (id: string, access: "private" | "workspace" | "custom", extra: Partial<typeof agents.$inferInsert> = {}) => {
    await db.insert(agents).values({ id, workspaceId, ownerId: "sam", name: id, harnessId, systemPrompt: "", access, ...extra });
    return id;
  };
  await agent("agent_helper", "workspace");
  await agent("agent_stem", "workspace", { builtIn: "assistant" });
  const run = { workspaceId, ownerId: "sam", source: "agent" as const, version: 1, status: "running" as const, def: CHAT };
  // Sam's own conversation with Helper, one Job after another; and Stem's chat.
  await db.insert(runs).values([
    { ...run, id: "chat_1", conversationId: "chat_1", agentId: "agent_helper" },
    { ...run, id: "chat_2", conversationId: "chat_1", agentId: "agent_helper" },
    { ...run, id: "elsewhere", conversationId: "elsewhere", agentId: "agent_helper" },
    { ...run, id: "stem_chat", conversationId: "stem_chat", agentId: "agent_stem" },
  ]);
  let g = 0;
  /** Sam on the item's list, as its manager: what Sam may open, a Job of Sam's reaches only as `REACH` says. */
  const listed = (kind: "agent" | "page" | "workflow", itemId: string) =>
    db.insert(accessGrants).values({ id: `grant_${++g}`, workspaceId, itemType: kind, itemId, userId: "sam", level: "manage" });
  const levels = async (kind: "agent" | "page" | "workflow" | "skill", id: string, runId: string) => {
    const { table } = KINDS[kind];
    const has: AccessLevel[] = [];
    for (const level of ACCESS_LEVELS) {
      const rows = await db
        .select({ id: table.id })
        .from(table)
        .where(and(eq(table.id, id), accessible(kind, { db, ownerId: "sam", job: { runId } }, level)));
      if (rows.length) has.push(level);
    }
    return has;
  };
  return { ...owner, agent, listed, levels };
}

const ALL = ["view", "edit", "manage"];

test("job reach › an agent reaches a restricted agent as its own, or named on its consult list; Stem in its person's chat reaches all", async () => {
  const s = await setup();
  const mine = await s.agent("agent_mine", "custom");
  await s.listed("agent", mine);
  expect(await s.levels("agent", mine, "chat_2")).toEqual([]);
  expect(await s.levels("agent", mine, "stem_chat")).toEqual(ALL);
  // Its list counts on Whitelist alone: on Auto, every agent everyone may open.
  await s.db.insert(agentConsults).values({ agentId: "agent_helper", consultedId: mine });
  expect(await s.levels("agent", mine, "chat_2")).toEqual([]);
  await s.db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, "agent_helper"));
  expect(await s.levels("agent", mine, "chat_2")).toEqual(ALL);
  // One everyone may open is no restricted one: reached as any.
  const everyone = await s.agent("agent_everyone", "custom");
  await s.db
    .insert(accessGrants)
    .values({ id: "grant_everyone", workspaceId: s.workspaceId, itemType: "agent", itemId: everyone, everyone: true, level: "view" });
  expect(await s.levels("agent", everyone, "elsewhere")).toEqual(ALL);
  // Its own, once restricted, it still reaches.
  await s.db.update(agents).set({ access: "private" }).where(eq(agents.id, "agent_helper"));
  expect(await s.levels("agent", "agent_helper", "chat_1")).toEqual(ALL);
  // Private, it opens only in its person's own conversation, as ever: a later Job there is no such run.
  await s.db.update(agents).set({ access: "private" }).where(eq(agents.id, mine));
  expect(await s.levels("agent", mine, "chat_1")).toEqual(ALL);
  expect(await s.levels("agent", mine, "chat_2")).toEqual([]);
});

test("job reach › a page or an agent the conversation made is reached by its later Jobs, not a change of one there was", async () => {
  const s = await setup();
  await s.db.insert(pages).values([
    { id: "page_made", workspaceId: s.workspaceId, ownerId: "sam", title: "Made", access: "custom" },
    { id: "page_changed", workspaceId: s.workspaceId, ownerId: "sam", title: "Changed", access: "custom" },
  ]);
  const made = await s.agent("agent_made", "custom");
  for (const [kind, id] of [
    ["page", "page_made"],
    ["page", "page_changed"],
    ["agent", made],
  ] as const)
    await s.listed(kind, id);
  const item = (createdId: string, input: object) => ({ tool: "pages_build", input, createdId, usedAt: new Date().toISOString() });
  await s.db.insert(proposals).values({
    id: "prop_1",
    ownerId: "sam",
    runId: "chat_1",
    agentId: "agent_helper",
    items: [
      item("page_made", { artifactId: "art_1" }),
      item("page_changed", { artifactId: "art_2", changes: { pageId: "page_changed", version: 1 } }),
      { tool: "agents_create", input: { name: "agent_made" }, createdId: made, usedAt: new Date().toISOString() },
    ] as never,
  });
  expect(await s.levels("page", "page_made", "chat_2")).toEqual(ALL);
  expect(await s.levels("agent", made, "chat_2")).toEqual(ALL);
  expect(await s.levels("page", "page_changed", "chat_2")).toEqual([]);
  // Another conversation's Job didn't make it.
  expect(await s.levels("page", "page_made", "elsewhere")).toEqual([]);
});

test("job reach › a page or a workflow it started from is reached; a workflow the conversation made, by its save's Audit row", async () => {
  const s = await setup();
  await s.db.insert(pages).values({ id: "page_from", workspaceId: s.workspaceId, ownerId: "sam", title: "From", access: "custom" });
  const flow = (id: string) => ({ id, workspaceId: s.workspaceId, ownerId: "sam", name: id, currentVersion: 1, access: "custom" as const });
  await s.db.insert(workflows).values([flow("wf_from"), flow("wf_made"), flow("wf_changed")]);
  await s.listed("page", "page_from");
  for (const id of ["wf_from", "wf_made", "wf_changed"]) await s.listed("workflow", id);
  expect(await s.levels("page", "page_from", "chat_2")).toEqual([]);
  expect(await s.levels("workflow", "wf_from", "chat_2")).toEqual([]);
  await s.db
    .update(runs)
    .set({ cause: { kind: "page", pageId: "page_from", depth: 0 } })
    .where(eq(runs.id, "chat_1"));
  expect(await s.levels("page", "page_from", "chat_2")).toEqual(ALL);
  await s.db.update(runs).set({ workflowId: "wf_from" }).where(eq(runs.id, "elsewhere"));
  expect(await s.levels("workflow", "wf_from", "elsewhere")).toEqual(ALL);
  expect(await s.levels("workflow", "wf_from", "chat_2")).toEqual([]);
  // A save with no id made it; one with its id changed one there was.
  const save = (input: object) => ({ tool: "workflows_save", input, usedAt: new Date().toISOString() });
  await s.db.insert(proposals).values({
    id: "prop_wf",
    ownerId: "sam",
    runId: "chat_1",
    agentId: "agent_helper",
    items: [save({ name: "New", def: {} }), save({ id: "wf_changed", def: {} })] as never,
  });
  const row = (id: string, resourceId: string, index: number) => ({
    id,
    workspaceId: s.workspaceId,
    ownerId: "sam",
    actor: { type: "job" as const, runId: "chat_1" },
    jobId: "chat_1",
    action: "platform.call" as const,
    resourceType: "workflow" as const,
    resourceId,
    result: "ok" as const,
    details: { tool: "workflows_save", proposalId: "prop_wf", item: index },
  });
  await s.db.insert(audit).values([row("aud_1", "wf_made", 0), row("aud_2", "wf_changed", 1)]);
  // A row that names no item of the proposal made nothing.
  await s.db.insert(workflows).values(flow("wf_unnamed"));
  await s.listed("workflow", "wf_unnamed");
  await s.db
    .insert(audit)
    .values([row("aud_3", "wf_unnamed", 7), { ...row("aud_4", "wf_unnamed", 0), details: { tool: "workflows_save", proposalId: "prop_wf" } }]);
  expect(await s.levels("workflow", "wf_unnamed", "chat_2")).toEqual([]);
  expect(await s.levels("workflow", "wf_made", "chat_2")).toEqual(ALL);
  expect(await s.levels("workflow", "wf_changed", "chat_2")).toEqual([]);
});

test("job reach › a private skill is reached as its agent carries it, as its conversation holds it, or as the conversation made it", async () => {
  const s = await setup();
  const skill = async (id: string) => {
    await s.db.insert(skillPackages).values({ id, workspaceId: s.workspaceId, ownerId: "sam", name: id, description: id, access: "private" });
    return id;
  };
  const carried = await skill("skill_carried");
  expect(await s.levels("skill", carried, "chat_1")).toEqual([]);
  expect(await s.levels("skill", carried, "stem_chat")).toEqual(ALL);
  await s.db.insert(agentSkills).values({ agentId: "agent_helper", packageId: carried });
  expect(await s.levels("skill", carried, "chat_1")).toEqual(ALL);
  // Invoked by its person, or read by a Job of it: a limit of the conversation.
  const invoked = await skill("skill_invoked");
  await s.db.insert(runLimits).values({ runId: "chat_1", itemType: "skill", itemId: invoked });
  expect(await s.levels("skill", invoked, "chat_1")).toEqual(ALL);
  expect(await s.levels("skill", invoked, "elsewhere")).toEqual([]);
  // A skill's write records what it made in its Audit row alone.
  const made = await skill("skill_made");
  await s.db.insert(audit).values({
    id: "audit_skill",
    workspaceId: s.workspaceId,
    ownerId: "sam",
    actor: { type: "job" as const, runId: "chat_1" },
    jobId: "chat_1",
    action: "skill.created" as const,
    resourceType: "skill" as const,
    resourceId: made,
    result: "ok" as const,
    details: {},
  });
  expect(await s.levels("skill", made, "chat_1")).toEqual(ALL);
  expect(await s.levels("skill", made, "elsewhere")).toEqual([]);
});

test("job reach › one it doesn't reach is told where to turn, but Stem's", async () => {
  const s = await setup();
  const job = { workspaceId: s.workspaceId, agentId: "agent_helper" };
  expect(await notThereFor(s.db, job, "Not found")).toBe(CANT_OPEN);
  expect(await notThereFor(s.db, { ...job, agentId: "agent_stem" }, "Not found")).toBe("Not found");
});

test("job reach › a workflow's save reads the tables of its current version only of one the Job reaches", async () => {
  const s = await setup();
  await s.db.insert(workflows).values({ id: "wf_x", workspaceId: s.workspaceId, ownerId: "sam", name: "X", currentVersion: 1, access: "custom" });
  await s.listed("workflow", "wf_x");
  const def = (tableId: string) =>
    ({
      trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Start" } },
      steps: [{ id: "n_find", key: "find", type: "data", name: "Find", action: "find-rows", tableId, filters: [], limit: 1 }],
      edges: [{ from: "n_start", to: "n_find" }],
    }) as never;
  await s.db.insert(workflowVersions).values({ workflowId: "wf_x", version: 1, ownerId: "sam", def: def("tbl_then") });
  const save = ALL_TOOLS.find((t) => t.name === "workflows_save")!;
  const tables = () => save.tables(s.db, s.workspaceId, { id: "wf_x", def: def("tbl_now") }, { db: s.db, ownerId: "sam", job: { runId: "chat_2" } });
  expect(await tables()).toEqual(["tbl_now"]);
  await s.db.update(runs).set({ workflowId: "wf_x" }).where(eq(runs.id, "chat_1"));
  expect(await tables()).toEqual(["tbl_now", "tbl_then"]);
});
