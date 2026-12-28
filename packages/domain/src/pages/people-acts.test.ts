import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, teamMembers, teams, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { buildPage } from "./build.ts";

// A page with manager rights changes the workspace's teams and removes people, as the manager who has it open, on their click.

test("a page lists people and teams by name, never an email, changes teams and removes someone, only for a manager, on a click", async () => {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  const [pat, rae, mia] = [
    await personContext(owner, "pat", "member"),
    await personContext(owner, "rae", "member"),
    await personContext(owner, "mia", "manager"),
  ];
  const { id } = await owner.db.transaction((tx) =>
    buildPage(tx, {
      workspaceId: owner.workspaceId,
      title: "People",
      code: "<p>People</p>",
      powers: { changeTeams: true, removePeople: true },
      agentId: agent.id,
      approvedBy: owner.ownerId,
    }),
  );
  const use = (name: string, input: Record<string, unknown>, context = mia, clicked = true) =>
    call(router.pages.use, { id, version: 1, call: name, input, ...(clicked ? { clicked: true as const } : {}) }, { context });

  const listed = await use("people_list", {}, mia, false);
  expect(JSON.stringify(listed)).not.toContain("@");
  expect(listed).toEqual(
    expect.arrayContaining([expect.objectContaining({ userId: "pat", role: "member" }), expect.objectContaining({ userId: owner.ownerId, role: "owner" })]),
  );
  await expect(use("teams_add", { name: "Buyers", people: ["pat"] }, pat)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.managersOnly" } });
  await expect(use("teams_add", { name: "Buyers", people: ["pat"] }, mia, false)).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "pages.needsClick" },
  });

  const made = (await use("teams_add", { name: "Buyers", people: ["pat"] })) as { id: string };
  await use("teams_change", { teamId: made.id, name: "Purchasing", add: ["rae"] });
  const overview = (await use("teams_overview", {}, mia, false)) as { teams: { id: string; name: string; people: { userId: string }[] }[] };
  expect(JSON.stringify(overview)).not.toContain("@");
  expect(overview.teams.find((t) => t.id === made.id)).toMatchObject({ name: "Purchasing" });
  expect(
    overview.teams
      .find((t) => t.id === made.id)!
      .people.map((p) => p.userId)
      .sort(),
  ).toEqual(["pat", "rae"]);

  await use("people_remove", { userId: "rae" });
  const left = await owner.db
    .select()
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, owner.workspaceId), eq(workspaceMembers.userId, "rae")));
  expect(left).toEqual([]);
  // Leaving the workspace ends their teams there too.
  expect(await owner.db.select().from(teamMembers).where(eq(teamMembers.userId, "rae"))).toEqual([]);

  await use("teams_remove", { teamId: made.id });
  expect(await owner.db.select().from(teams).where(eq(teams.id, made.id))).toEqual([]);

  const used = await owner.db
    .select({ actor: audit.actor, result: audit.result, details: audit.details })
    .from(audit)
    .where(and(eq(audit.resourceId, id), eq(audit.action, "page.used")))
    .orderBy(audit.at);
  expect(used).toMatchObject([
    { result: "refused" },
    { result: "refused" },
    { actor: { type: "user", userId: "mia" }, result: "ok", details: { tool: "teams_add", teamName: "Buyers" } },
    { result: "ok", details: { tool: "teams_change", teamName: "Buyers" } },
    { result: "ok", details: { tool: "people_remove", userId: "rae" } },
    { result: "ok", details: { tool: "teams_remove", teamName: "Purchasing" } },
  ]);
  void rae;

  // A manager may leave through the page, as through People: their removal takes the rights the check would read.
  await use("people_remove", { userId: "mia" });
  expect(
    await owner.db
      .select()
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, owner.workspaceId), eq(workspaceMembers.userId, "mia"))),
  ).toEqual([]);
});
