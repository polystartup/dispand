import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { PERMISSIONS, teamMembers, teamPermissions, teams, workspaceMembers } from "../db/schema.ts";
import { ownerContext, personContext } from "../runners/test-support.ts";
import { addBuiltinTeams, can, isAdmin } from "./permissions.ts";

// Who holds which permission: the organization's owner and Admins all of them, Managers and Members what their built-in
// team holds (today's rights at first), anyone what their own teams hold, a Read-only person nothing.

async function setup(builtin = true) {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  await db.delete(teams).where(eq(teams.workspaceId, workspaceId));
  if (builtin) await addBuiltinTeams(db, workspaceId);
  for (const [id, role] of [
    ["mia", "manager"],
    ["pat", "member"],
    ["rae", "reader"],
  ] as const)
    await personContext(owner, id, role);
  const held = async (userId: string) => {
    const has: string[] = [];
    for (const permission of PERMISSIONS) if (await can(db, workspaceId, userId, permission)) has.push(permission);
    return has;
  };
  const team = async (builtin: "admins" | "managers" | "members") =>
    (
      await db
        .select()
        .from(teams)
        .where(and(eq(teams.workspaceId, workspaceId), eq(teams.builtin, builtin)))
    )[0]!.id;
  return { ...owner, held, team };
}

test("permissions › as a workspace starts, its owner and managers hold every permission, members and readers none", async () => {
  for (const builtin of [true, false]) {
    const s = await setup(builtin);
    expect(await s.held(s.ownerId)).toEqual([...PERMISSIONS]);
    expect(await s.held("mia")).toEqual([...PERMISSIONS]);
    expect(await s.held("pat")).toEqual([]);
    expect(await s.held("rae")).toEqual([]);
    expect(await s.held("nobody")).toEqual([]);
  }
});

test("permissions › a team gives what it holds, Managers and Members by role; Admins all; a reader nothing", async () => {
  const s = await setup();
  await s.db.delete(teamPermissions).where(and(eq(teamPermissions.teamId, await s.team("managers")), eq(teamPermissions.permission, "audit")));
  expect(await s.held("mia")).not.toContain("audit");
  await s.db.insert(teamPermissions).values({ teamId: await s.team("members"), permission: "tools" });
  expect(await s.held("pat")).toEqual(["tools"]);
  await s.db.insert(teams).values({ id: "team_fin", workspaceId: s.workspaceId, name: "Finance" });
  await s.db.insert(teamPermissions).values({ teamId: "team_fin", permission: "budgets" });
  await s.db.insert(teamMembers).values([
    { teamId: "team_fin", userId: "pat" },
    { teamId: "team_fin", userId: "rae" },
  ]);
  expect(await s.held("pat")).toEqual(["budgets", "tools"]);
  expect(await s.held("rae")).toEqual([]);
  // Admins: every permission, and the admin rights; the owner is one without a row.
  expect(await isAdmin(s.db, s.workspaceId, "pat")).toBe(false);
  await s.db.insert(teamMembers).values([
    { teamId: await s.team("admins"), userId: "pat" },
    { teamId: await s.team("admins"), userId: "rae" },
  ]);
  expect(await s.held("pat")).toEqual([...PERMISSIONS]);
  expect(await isAdmin(s.db, s.workspaceId, "pat")).toBe(true);
  expect(await isAdmin(s.db, s.workspaceId, s.ownerId)).toBe(true);
  expect(await isAdmin(s.db, s.workspaceId, "rae")).toBe(false);
  expect(await s.held("rae")).toEqual([]);
  // Out of the workspace, nothing is left.
  await s.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "pat"));
  expect(await s.held("pat")).toEqual([]);
  expect(await isAdmin(s.db, s.workspaceId, "pat")).toBe(false);
});
