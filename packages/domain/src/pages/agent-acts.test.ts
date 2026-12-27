import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, audit } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { buildPage } from "./build.ts";
import type { Powers } from "./powers.ts";

// A page with manager rights makes, changes and deletes the workspace's agents, as the manager who has it open, on their click.

async function setup(powers: Powers = { changeAgents: true, deleteAgents: true }) {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Order drafter", harnessId: harness.id, systemPrompt: "Draft orders." }, { context: owner });
  const [pat, mia] = [await personContext(owner, "pat", "member"), await personContext(owner, "mia", "manager")];
  const { id } = await owner.db.transaction((tx) =>
    buildPage(tx, { workspaceId: owner.workspaceId, title: "Console", code: "<p>Console</p>", powers, agentId: agent.id, approvedBy: owner.ownerId }),
  );
  const use = (name: string, input: Record<string, unknown>, context = mia, clicked = true) =>
    call(router.pages.use, { id, version: 1, call: name, input, ...(clicked ? { clicked: true as const } : {}) }, { context });
  const row = async (agentId: string) => (await owner.db.select().from(agents).where(eq(agents.id, agentId)))[0];
  return { owner, harness, agent, pat, mia, id, use, row };
}

test("a page with manager rights lists the workspace's agents and changes one's name, model and instructions, nothing else", async () => {
  const s = await setup();
  const mine = await call(router.agents.create, { name: "Mine", harnessId: s.harness.id, systemPrompt: "", access: "private" }, { context: s.mia });
  // Never a private agent, its opener's own included.
  const overview = (await s.use("agents_overview", {}, s.mia, false)) as {
    agents: { id: string; name: string; instructions: string }[];
    harnesses: { id: string }[];
  };
  expect(overview.agents.map((a) => a.id)).toEqual([s.agent.id]);
  expect(overview.agents[0]).toMatchObject({ name: "Order drafter", instructions: "Draft orders.", harnessName: "Claude" });
  expect(overview.harnesses.map((h) => h.id)).toEqual([s.harness.id]);
  const before = await s.row(s.agent.id);
  const was = { name: "Order drafter", model: null, instructions: "Draft orders." };
  // What the page showed is checked: a change made since, here its instructions, is never written over.
  await expect(s.use("agents_change", { agentId: s.agent.id, name: "Order writer", was: { ...was, name: "Drafter" } })).rejects.toMatchObject({
    code: "CONFLICT",
    data: { key: "agent.changedSinceRead" },
  });
  await s.use("agents_change", { agentId: s.agent.id, name: "Order writer", instructions: "Write orders.", was });
  const after = await s.row(s.agent.id);
  expect(after).toMatchObject({
    name: "Order writer",
    systemPrompt: "Write orders.",
    model: before!.model,
    allTables: before!.allTables,
    bundles: before!.bundles,
  });
  await expect(s.use("agents_change", { agentId: mine.id, name: "Taken", was })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // The stale change's refusal, its row with what it changed, then the private agent's refusal.
  const used = await s.owner.db
    .select({ actor: audit.actor, result: audit.result, details: audit.details })
    .from(audit)
    .where(and(eq(audit.resourceId, s.id), eq(audit.action, "page.used")))
    .orderBy(audit.at);
  expect(used).toMatchObject([
    { result: "refused", details: { tool: "agents_change" } },
    { actor: { type: "user", userId: "mia" }, result: "ok", details: { tool: "agents_change", agentId: s.agent.id, fields: 2 } },
    { result: "refused", details: { tool: "agents_change" } },
  ]);
});

test("a new agent from a page has no table, tool or skill; it is deleted as Dispand deletes one; only for an opener who manages, on a click", async () => {
  const s = await setup();
  await expect(s.use("agents_add", { name: "Clerk", harnessId: s.harness.id, instructions: "File." }, s.pat)).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "pages.managersOnly" },
  });
  await expect(s.use("agents_add", { name: "Clerk", harnessId: s.harness.id, instructions: "File." }, s.mia, false)).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "pages.needsClick" },
  });
  const made = (await s.use("agents_add", { name: "Clerk", harnessId: s.harness.id, instructions: "File." })) as { id: string };
  expect(await s.row(made.id)).toMatchObject({ name: "Clerk", access: "workspace", allTables: false, bundles: [], systemPrompt: "File." });
  const got = await call(router.agents.get, { id: made.id }, { context: s.owner });
  expect([got.dataTables, got.tools, got.skills]).toEqual([[], [], []]);
  await s.use("agents_remove", { agentId: made.id });
  expect(await s.row(made.id)).toBeUndefined();
  await expect(s.use("agents_remove", { agentId: made.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("an agent that picks its model by tags keeps it: a page changes its name, never its model", async () => {
  const s = await setup();
  await s.owner.db
    .update(agents)
    .set({ modelRule: { tags: [] } as never })
    .where(eq(agents.id, s.agent.id));
  const overview = (await s.use("agents_overview", {}, s.mia, false)) as { agents: { matchesTags: boolean }[] };
  expect(overview.agents[0]!.matchesTags).toBe(true);
  const was = { name: "Order drafter", model: null, instructions: "Draft orders." };
  await expect(s.use("agents_change", { agentId: s.agent.id, model: "opus", was })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "pages.agentModelByTags" },
  });
});

test("a page that may only change agents deletes none", async () => {
  const s = await setup({ changeAgents: true });
  await expect(s.use("agents_remove", { agentId: s.agent.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await s.row(s.agent.id)).toBeDefined();
});
