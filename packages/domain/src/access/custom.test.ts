import { and, type Column, eq, exists, getTableName, inArray, not, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { expect, onTestFinished, test } from "vitest";
import type { Db, Tx } from "../db/client.ts";
import {
  ACCESS_LEVELS,
  accessGrants,
  type AccessKind,
  type AccessLevel,
  agents,
  harnesses,
  organizationMembers,
  pages,
  runners,
  runs,
  skillPackages,
  teamMembers,
  teams,
  tools,
  triggers,
  user,
  workflows,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { harnessIn, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { canRead, hasRole } from "../workspace/authorize.ts";
import { ensureBuiltinTeams } from "../workspace/permissions.ts";
import { privatePerson } from "../workspace/private-person.ts";
import { accessible, type Caller } from "./check.ts";
import { type CheckedKind, KINDS, READ_ONLY_VIEWS } from "./kinds.ts";

// The Custom branch of `accessible` reads the person's standing in the workspace once, so that the planner plans it once. It must answer
// exactly as the rule read piece by piece (`ownsNow`, `canRead`, the list by name, team, built-in team and everyone), kept below as it was
// written, for every kind, item access, item owner, list, level and reader, people and Jobs, to the same true, false or null.

// ---- `accessible` as it was before the Custom branch was read in one subquery: the reference, never used outside this test.

const above = (level: AccessLevel, than: AccessLevel) => ACCESS_LEVELS.indexOf(level) > ACCESS_LEVELS.indexOf(than);

function accessibleBefore(kind: CheckedKind, caller: Caller, level: AccessLevel): SQL {
  const { table, workspaceId, gives } = KINDS[kind];
  const { db } = caller;
  const person = caller.job ? sql`(select ${runs.ownerId} from ${runs} where ${runs.id} = ${caller.job.runId})` : caller.ownerId;
  const owns = ownsNow(db, table.ownerId, person, workspaceId);
  return and(
    above(level, "view") ? or(hasRole(db, person, workspaceId), not(canRead(db, person, workspaceId))) : undefined,
    or(
      and(eq(table.access, "workspace"), above(level, gives) ? owns : undefined),
      and(eq(table.access, "private"), privateOwner(table.ownerId, caller)),
      and(
        sql`${table.access} = 'custom'`,
        // Read-only people get nothing of a Custom item of a kind they never use.
        READ_ONLY_VIEWS.includes(kind) ? undefined : or(hasRole(db, person, workspaceId), not(canRead(db, person, workspaceId))),
        or(owns, granted(db, person, { kind, id: table.id, workspaceId }, level)),
      ),
    ),
  )!;
}

function privateOwner(ownerId: Column, { db, ownerId: asker, job, approvedBy }: Caller): SQL {
  const theirs = job ? sql`${ownerId} = (${privatePerson(db, job.runId)})` : sql`${ownerId} = ${asker}`;
  return and(theirs, job && approvedBy !== undefined ? eq(ownerId, approvedBy) : undefined)!;
}

const isOrganizationOwner = (db: Db | Tx, person: string | Column | SQL, workspaceId: Column | SQL | string) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(workspaces)
      .innerJoin(organizationMembers, eq(organizationMembers.organizationId, workspaces.organizationId))
      .where(and(eq(workspaces.id, workspaceId), eq(organizationMembers.userId, person), eq(organizationMembers.role, "owner"))),
  );

function ownsNow(db: Db | Tx, ownerId: Column, person: string | Column | SQL, workspaceId: Column | SQL): SQL {
  return or(eq(ownerId, person), and(not(hasRole(db, ownerId, workspaceId)), isOrganizationOwner(db, person, workspaceId)))!;
}

function granted(
  db: Db | Tx,
  person: string | Column | SQL,
  item: { kind: AccessKind; id: Column | string; workspaceId: Column | SQL | string },
  level: AccessLevel,
): SQL {
  const theirTeams = db
    .select({ id: teamMembers.teamId })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(and(eq(teamMembers.userId, person), eq(teams.workspaceId, item.workspaceId)));
  const roleOf = alias(workspaceMembers, "role_of");
  const owner = isOrganizationOwner(db, person, item.workspaceId);
  const byRole = db
    .select({ id: teams.id })
    .from(teams)
    .leftJoin(roleOf, and(eq(roleOf.userId, person), eq(roleOf.workspaceId, teams.workspaceId)))
    .where(
      and(
        eq(teams.workspaceId, item.workspaceId),
        sql`case when ${owner} then ${teams.builtin} in ('managers', 'admins') else ${teams.builtin} = ${roleOf.role} || 's' end`,
      ),
    );
  return and(
    canRead(db, person, item.workspaceId),
    exists(
      db
        .select({ one: sql`1` })
        .from(accessGrants)
        .where(
          and(
            eq(accessGrants.workspaceId, item.workspaceId),
            eq(accessGrants.itemType, item.kind),
            eq(accessGrants.itemId, item.id),
            inArray(accessGrants.level, ACCESS_LEVELS.slice(ACCESS_LEVELS.indexOf(level))),
            or(
              eq(accessGrants.userId, person),
              eq(accessGrants.everyone, true),
              inArray(accessGrants.teamId, theirTeams),
              inArray(accessGrants.teamId, byRole),
            ),
          ),
        ),
    ),
  )!;
}

// ---- The fixture: one workspace's people in every standing, and items of every kind, access, owner and list.

/** Who reads, and who owns: the organization's owner, a manager, members, a Read-only member, and three who can no longer open the workspace. */
const ROLES = { mia: "manager", pat: "member", sam: "member", rae: "reader", lew: "member", leo: "member", arc: "member" } as const;

async function fixture() {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  for (const [id, role] of Object.entries(ROLES)) await personContext(owner, id, role);
  await secondWorkspace(owner, "ws_other");
  await ensureBuiltinTeams(db, workspaceId);
  await ensureBuiltinTeams(db, "ws_other");
  const builtin = async (ws: string, name: string) =>
    (
      await db
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.workspaceId, ws), eq(teams.builtin, name as never)))
    )[0]!.id;
  await db.insert(teams).values([
    { id: "team_ops", workspaceId, name: "Ops" },
    { id: "team_away", workspaceId: "ws_other", name: "Away" },
  ]);
  await db.insert(teamMembers).values([
    { teamId: "team_ops", userId: "pat" },
    { teamId: "team_ops", userId: "rae" },
    { teamId: "team_ops", userId: "lew" },
    { teamId: "team_ops", userId: "arc" },
    { teamId: "team_away", userId: "sam" },
    { teamId: await builtin(workspaceId, "admins"), userId: "pat" },
    { teamId: await builtin(workspaceId, "admins"), userId: "lew" },
    { teamId: await builtin("ws_other", "admins"), userId: "sam" },
  ]);
  // Gone, three ways: left the workspace, left the organization (its workspace row kept), archived.
  await db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "lew"));
  await db.delete(organizationMembers).where(eq(organizationMembers.userId, "leo"));
  await db
    .update(user)
    .set({ archivedAt: new Date() } as never)
    .where(eq(user.id, "arc"));

  const people = [owner.ownerId, ...Object.keys(ROLES)];
  // No kind may be Custom yet (its column's check): lifted, to try the list.
  const names = Object.values(KINDS).map(({ table }) => `${getTableName(table)}_access_check`);
  const { rows: lifted } = (await db.execute(
    sql`select conrelid::regclass::text as tbl, conname, pg_get_constraintdef(oid) as def from pg_constraint where conname in ${names}`,
  )) as unknown as { rows: { tbl: string; conname: string; def: string }[] };
  for (const c of lifted) await db.execute(sql.raw(`alter table ${c.tbl} drop constraint ${c.conname}`));
  // Each put back as it was, for the tests after this one: its rows Workspace first where they break it, since a check must hold for every row.
  onTestFinished(async () => {
    for (const c of lifted) {
      await db.execute(sql.raw(`update ${c.tbl} set access = 'workspace' where not ${c.def.replace(/^CHECK /, "")}`));
      await db.execute(sql.raw(`alter table ${c.tbl} add constraint ${c.conname} ${c.def}`));
    }
  });
  const base = await harnessIn(db, workspaceId, owner.ownerId);
  // Stem: the Jobs below are its chats, which read what their person may, as the rule compared here has it.
  await db
    .insert(agents)
    .values({ id: "agent_base", workspaceId, ownerId: owner.ownerId, name: "base", harnessId: base.harnessId, systemPrompt: "", builtIn: "assistant" });

  type Subject = { userId?: string; teamId?: string; everyone?: boolean; workspaceId?: string };
  const lists: { subject: Subject; level: AccessLevel }[][] = [[]];
  const subjects: Subject[] = [
    ...people.map((userId) => ({ userId })),
    { teamId: "team_ops" },
    { teamId: "team_away" },
    { teamId: await builtin(workspaceId, "managers") },
    { teamId: await builtin(workspaceId, "members") },
    { teamId: await builtin(workspaceId, "admins") },
    { teamId: await builtin("ws_other", "managers") },
    { everyone: true },
  ];
  for (const subject of subjects) for (const level of ACCESS_LEVELS) lists.push([{ subject, level }]);
  // A grant kept in another workspace than its item's gives nothing; two grants at once, one of them below the level asked.
  lists.push([{ subject: { everyone: true, workspaceId: "ws_other" }, level: "manage" }]);
  lists.push([
    { subject: { userId: "sam" }, level: "view" },
    { subject: { teamId: "team_ops" }, level: "manage" },
  ]);

  const owners = [...people, null];
  let n = 0;
  let g = 0;
  for (const kind of Object.keys(KINDS) as CheckedKind[]) {
    const items: { access: string; ownerId: string | null; list: (typeof lists)[number] }[] = [];
    for (const ownerId of owners) {
      items.push({ access: "workspace", ownerId, list: [] }, { access: "private", ownerId, list: [] });
      for (const list of lists) items.push({ access: "custom", ownerId, list });
    }
    for (const { access, ownerId, list } of items) {
      const id = `${kind}_${++n}`;
      const common = { id, ownerId, access: access as never };
      // One per kind: a kind added to the check fails to compile here until the test makes its items.
      const insert: Record<CheckedKind, () => Promise<unknown>> = {
        agent: () => db.insert(agents).values({ ...common, workspaceId, name: id, harnessId: base.harnessId, systemPrompt: "" }),
        trigger: () =>
          db.insert(triggers).values({ ...common, agentId: "agent_base", kind: "manual", name: id, config: { kind: "manual", placement: "button" } as never }),
        page: () => db.insert(pages).values({ ...common, workspaceId, title: id }),
        // Every fifth runner revoked: in no workspace, nobody's to open.
        runner: () =>
          db
            .insert(runners)
            .values({ ...common, name: id, openSessions: {}, ...(n % 5 ? { workspaceId } : { workspaceId: null, revokedAt: new Date(), tokenHash: null }) }),
        harness: () =>
          db.insert(harnesses).values({ ...common, workspaceId, name: id, runnerId: base.runnerId, kind: "claude-code", permissionMode: "default" }),
        account: () =>
          db.insert(tools).values({ ...common, workspaceId, name: id, kind: "http", url: `https://${id}.example.com/mcp`, transport: "streamable-http" }),
        workflow: () => db.insert(workflows).values({ ...common, workspaceId, name: id, currentVersion: 1 }),
        skill: () => db.insert(skillPackages).values({ ...common, workspaceId, name: id, description: id }),
      };
      await insert[kind]();
      for (const { subject, level } of list)
        await db.insert(accessGrants).values({ id: `grant_${++g}`, workspaceId, itemType: kind, itemId: id, ...subject, level });
    }
  }

  // Each person's own unshared conversation, and a shared one: what a Job reads as their person differs.
  const chat = { trigger: { type: "manual", field: { id: "tr_chat", key: "trigger", label: "Chat", type: "chat" } }, steps: [], edges: [] } as never;
  const run = { workspaceId, source: "agent" as const, version: 1, agentName: "Writer", status: "running" as const, agentId: "agent_base", def: chat };
  for (const ownerId of people) {
    await db.insert(runs).values({ ...run, id: `own_${ownerId}`, ownerId, conversationId: `own_${ownerId}` });
    await db.insert(runs).values({ ...run, id: `shared_${ownerId}`, ownerId, conversationId: `shared_${ownerId}`, sharedAt: new Date() });
  }
  const callers: Omit<Caller, "db">[] = people.flatMap((ownerId) => [
    { ownerId },
    { ownerId, job: { runId: `own_${ownerId}` } },
    { ownerId, job: { runId: `shared_${ownerId}` } },
    { ownerId, job: { runId: `own_${ownerId}` }, approvedBy: "sam" },
    { ownerId, job: { runId: `own_${ownerId}` }, approvedBy: ownerId },
  ]);
  // A Job whose run is gone: its person is null.
  callers.push({ ownerId: "pat", job: { runId: "run_gone" } });
  return { db, callers, people };
}

test(
  "access check › the Custom branch read in one subquery answers as the rule read piece by piece, for every kind, item, level and reader",
  { timeout: 600_000 },
  async () => {
    const { db, callers } = await fixture();
    const differ: string[] = [];
    const seen: Record<string, number> = {};
    let combinations = 0;
    const compare = (label: string, rows: { id: string; before: string | null; after: string | null }[]) => {
      for (const { id, before, after } of rows) {
        combinations++;
        seen[String(before)] = (seen[String(before)] ?? 0) + 1;
        if (before !== after) differ.push(`${label} ${id}: ${before} → ${after}`);
      }
    };
    for (const kind of Object.keys(KINDS) as CheckedKind[]) {
      const { table } = KINDS[kind];
      for (const level of ACCESS_LEVELS) {
        for (const who of callers) {
          const caller = { db, ...who };
          const rows = await db
            .select({
              id: table.id,
              before: sql<string | null>`(${accessibleBefore(kind, caller, level)})::text`,
              after: sql<string | null>`(${accessible(kind, caller, level)})::text`,
            })
            .from(table);
          compare(`${kind} ${level} ${JSON.stringify(who)}`, rows);
        }
        // The person may be the outer statement's own column, as `holders` gives it: each membership row asks for its own person.
        const caller = { db, ownerId: workspaceMembers.userId };
        const rows = await db
          .select({
            id: sql<string>`${table.id} || ' for ' || ${workspaceMembers.userId}`,
            before: sql<string | null>`(${accessibleBefore(kind, caller, level)})::text`,
            after: sql<string | null>`(${accessible(kind, caller, level)})::text`,
          })
          .from(workspaceMembers)
          .innerJoin(table, sql`true`);
        compare(`${kind} ${level} holders`, rows);
      }
    }
    expect(differ).toEqual([]);
    // The comparison is not empty: every answer occurs, and many of each.
    expect(combinations).toBeGreaterThan(100_000);
    for (const value of ["true", "false", "null"]) expect(seen[value]).toBeGreaterThan(100);
  },
);
