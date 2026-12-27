import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { buildPage } from "./build.ts";

// A page with manager rights sets the workspace's budgets and limits per Job, as the manager who has it open, on their click.

async function setup() {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Order drafter", harnessId: harness.id, systemPrompt: "Draft orders." }, { context: owner });
  const [pat, mia] = [await personContext(owner, "pat", "member"), await personContext(owner, "mia", "manager")];
  const { id } = await owner.db.transaction((tx) =>
    buildPage(tx, {
      workspaceId: owner.workspaceId,
      title: "Budgets",
      code: "<p>Budgets</p>",
      powers: { setBudgets: true },
      agentId: agent.id,
      approvedBy: owner.ownerId,
    }),
  );
  const use = (name: string, input: Record<string, unknown>, context = mia, clicked = true) =>
    call(router.pages.use, { id, version: 1, call: name, input, ...(clicked ? { clicked: true as const } : {}) }, { context });
  type Overview = {
    timeZone: string;
    budget: { period: string; cents: number } | null;
    jobLimitCents: number;
    agents: { id: string; name: string; budget: { period: string; cents: number } | null; jobLimitCents: number | null }[];
  };
  const overview = async () => (await use("budgets_overview", {}, mia, false)) as Overview;
  const rows = () =>
    owner.db
      .select({ actor: audit.actor, result: audit.result, details: audit.details })
      .from(audit)
      .where(and(eq(audit.resourceId, id), eq(audit.action, "page.used")))
      .orderBy(audit.at);
  return { owner, harness, agent, pat, mia, use, overview, rows };
}

test("a page sets the workspace's budget and an agent's as the setting it read, never a private agent's, and refuses one changed since", async () => {
  const s = await setup();
  const mine = await call(router.agents.create, { name: "Mine", harnessId: s.harness.id, systemPrompt: "", access: "private" }, { context: s.mia });
  const read = await s.overview();
  // Never a private agent, its opener's own included.
  expect(read.agents).toEqual([{ id: s.agent.id, name: "Order drafter", budget: null, jobLimitCents: null }]);
  const month = { period: "month", cents: 6100 };
  await s.use("budgets_set", { change: { scope: "workspace", cents: 6100 }, before: read.budget });
  expect((await s.overview()).budget).toMatchObject({ cents: 6100 });
  // What the page read is checked in the write: a change made since is never written over, and nothing is written.
  await expect(s.use("budgets_set", { change: { scope: "workspace", cents: 7000 }, before: read.budget })).rejects.toMatchObject({
    code: "CONFLICT",
    data: { key: "pages.spendingMoved" },
  });
  expect((await s.overview()).budget).toMatchObject({ cents: 6100 });
  await s.use("budgets_set", { change: { scope: "agent", agentId: s.agent.id, budget: { period: "day", cents: 300 } }, before: null });
  expect((await s.overview()).agents[0]!.budget).toEqual({ period: "day", cents: 300 });
  await expect(s.use("budgets_set", { change: { scope: "agent", agentId: mine.id, budget: month }, before: null })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  expect(await s.rows()).toMatchObject([
    { actor: { type: "user", userId: "mia" }, result: "ok", details: { tool: "budgets_set", setting: "budget" } },
    { result: "refused", details: { tool: "budgets_set" } },
    { result: "ok", details: { tool: "budgets_set", setting: "budget", agentId: s.agent.id } },
    { result: "refused", details: { tool: "budgets_set" } },
  ]);
  // Settings › Spending's own row, as the manager's change.
  const set = await s.owner.db.select({ ownerId: audit.ownerId }).from(audit).where(eq(audit.action, "budget.set"));
  expect(set.map((r) => r.ownerId)).toEqual(["mia", "mia"]);
});

test("a page sets limits per Job and the time zone only for an opener who manages, on a click, and never a trigger's", async () => {
  const s = await setup();
  const read = await s.overview();
  await expect(s.use("job_limits_set", { change: { scope: "workspace", cents: 200 }, before: read.jobLimitCents }, s.pat)).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "pages.managersOnly" },
  });
  await expect(s.use("job_limits_set", { change: { scope: "workspace", cents: 200 }, before: read.jobLimitCents }, s.mia, false)).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "pages.needsClick" },
  });
  await s.use("job_limits_set", { change: { scope: "agent", agentId: s.agent.id, cents: 150 }, before: null });
  await s.use("time_zone_set", { timeZone: "Europe/Paris", before: read.timeZone });
  const after = await s.overview();
  expect(after.agents[0]!.jobLimitCents).toBe(150);
  expect(after.timeZone).toBe("Europe/Paris");
  await expect(s.use("job_limits_set", { change: { scope: "trigger", triggerId: "t", cents: 1 }, before: null })).rejects.toThrow();
});
