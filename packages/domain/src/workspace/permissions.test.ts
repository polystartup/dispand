import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { PERMISSIONS, teamMembers, teamPermissions, teams, workspaceMembers } from "../db/schema.ts";
import { call } from "@orpc/server";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext } from "../runners/test-support.ts";
import { can, ensureBuiltinTeams, isAdmin, mayGive, permissionsOf, permissionsOfEach } from "./permissions.ts";

// Who holds which permission: the organization's owner and Admins all of them, Managers and Members what their built-in
// team holds (today's rights at first), anyone what their own teams hold, a Read-only person nothing.

async function setup(builtin = true) {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  await db.delete(teams).where(eq(teams.workspaceId, workspaceId));
  if (builtin) await ensureBuiltinTeams(db, workspaceId);
  const as: Record<string, Awaited<ReturnType<typeof personContext>>> = {};
  for (const [id, role] of [
    ["mia", "manager"],
    ["pat", "member"],
    ["rae", "reader"],
  ] as const)
    as[id] = await personContext(owner, id, role);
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
  return { ...owner, held, team, as };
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

test("permissions › read for several people at once, each holds what they hold read alone", async () => {
  const s = await setup();
  await s.db.delete(teamPermissions).where(and(eq(teamPermissions.teamId, await s.team("managers")), eq(teamPermissions.permission, "audit")));
  await s.db.insert(teamPermissions).values({ teamId: await s.team("members"), permission: "tools" });
  await s.db.insert(teams).values({ id: "team_fin", workspaceId: s.workspaceId, name: "Finance" });
  await s.db.insert(teamPermissions).values({ teamId: "team_fin", permission: "budgets" });
  await s.db.insert(teamMembers).values([
    { teamId: "team_fin", userId: "pat" },
    { teamId: "team_fin", userId: "rae" },
    { teamId: await s.team("admins"), userId: "mia" },
  ]);
  const people = [
    { userId: s.ownerId, role: "owner" },
    { userId: "mia", role: "manager" },
    { userId: "pat", role: "member" },
    { userId: "rae", role: "reader" },
    { userId: "nobody", role: null },
  ] as const;
  const each = await permissionsOfEach(s.db, s.workspaceId, people);
  for (const { userId } of people) expect(each.get(userId), userId).toEqual(await permissionsOf(s.db, s.workspaceId, userId));
  expect(each.get("pat")).toEqual(PERMISSIONS.filter((p) => p === "budgets" || p === "tools"));
  expect(each.get("mia")).toEqual([...PERMISSIONS]);
  expect(each.get("rae")).toEqual([]);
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

test("permissions › nobody gives a role whose permissions they don't hold, and a Manager is made by a Manager or an Admin alone", async () => {
  for (const builtin of [true, false]) {
    const s = await setup(builtin);
    const gives = async (userId: string) => {
      const out: string[] = [];
      for (const role of ["manager", "member", "reader"] as const) if (await mayGive(s.db, s.workspaceId, userId, role)) out.push(role);
      return out;
    };
    expect(await gives(s.ownerId)).toEqual(["manager", "member", "reader"]);
    expect(await gives("mia")).toEqual(["manager", "member", "reader"]);
    // As a workspace starts, Members hold nothing: giving the role gives nothing past the floor.
    expect(await gives("pat")).toEqual(["member", "reader"]);
    expect(await gives("nobody")).toEqual([]);
  }
  const s = await setup();
  // Members holding Tools that Managers lost: a manager makes nobody a Member, still a Manager, whose team holds no more than they do.
  await s.db.insert(teamPermissions).values({ teamId: await s.team("members"), permission: "tools" });
  await s.db.delete(teamPermissions).where(and(eq(teamPermissions.teamId, await s.team("managers")), eq(teamPermissions.permission, "tools")));
  expect(await mayGive(s.db, s.workspaceId, "mia", "member")).toBe(false);
  expect(await mayGive(s.db, s.workspaceId, "mia", "manager")).toBe(true);
  expect(await mayGive(s.db, s.workspaceId, "mia", "reader")).toBe(true);
  // A member in Admins holds all, and makes a Manager.
  await s.db.insert(teamMembers).values({ teamId: await s.team("admins"), userId: "pat" });
  expect(await mayGive(s.db, s.workspaceId, "pat", "manager")).toBe(true);
});

test("permissions › permissionsOf answers in one read what can() answers one permission at a time", async () => {
  const s = await setup();
  await s.db.delete(teamPermissions).where(and(eq(teamPermissions.teamId, await s.team("managers")), eq(teamPermissions.permission, "audit")));
  await s.db.insert(teamPermissions).values({ teamId: await s.team("members"), permission: "tools" });
  for (const userId of [s.ownerId, "mia", "pat", "rae", "nobody"]) expect(await permissionsOf(s.db, s.workspaceId, userId)).toEqual(await s.held(userId));
  expect(await permissionsOf(s.db, s.workspaceId, "pat", "reader")).toEqual([]);
  expect(await permissionsOf(s.db, s.workspaceId, null)).toEqual([]);
});

test("permissions › workspace.mine gives each workspace the person's permissions as their teams hold them, not the starting ones", async () => {
  const s = await setup();
  await s.db.delete(teamPermissions).where(and(eq(teamPermissions.teamId, await s.team("managers")), eq(teamPermissions.permission, "audit")));
  await s.db.insert(teamPermissions).values({ teamId: await s.team("members"), permission: "tools" });
  const mine = async (userId: string) => (await call(router.workspace.mine, undefined, { context: s.as[userId] ?? s })).map((w) => w.permissions);
  expect(await mine(s.ownerId)).toEqual([[...PERMISSIONS]]);
  expect(await mine("mia")).toEqual([PERMISSIONS.filter((p) => p !== "audit")]);
  expect(await mine("pat")).toEqual([["tools"]]);
  expect(await mine("rae")).toEqual([[]]);
});

test("what a team holds is named by the importer, the setup export, the built-in teams' start and the Admins' own procedures alone", () => {
  const src = join(import.meta.dirname, "..");
  const naming = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.ts$/.test(file) && !/(\.test|test-support|test-fixture)[^/]*\.ts$/.test(file))
    .filter((file) => /\bteamPermissions\b/.test(readFileSync(join(src, file), "utf8")))
    .sort();
  expect(naming).toEqual(["db/schema.ts", "exports/setup.ts", "imports/write.ts", "workspace/permissions.ts", "workspace/teams.ts"]);
});
