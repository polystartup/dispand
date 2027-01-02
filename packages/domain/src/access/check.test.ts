import { and, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import {
  accessGrants,
  ACCESS_LEVELS,
  agents,
  harnesses,
  runLimits,
  runners,
  runs,
  skillPackages,
  teamMembers,
  teams,
  user,
  workspaceMembers,
} from "../db/schema.ts";
import { harnessIn, ownerContext, personContext } from "../runners/test-support.ts";
import { ensureBuiltinTeams } from "../workspace/permissions.ts";
import { accessible, type Caller } from "./check.ts";
import { holders } from "./items.ts";
import { everyone, restricted } from "./kinds.ts";
import { itemRow } from "./items.ts";
import { limitsOpen } from "./limits.ts";
import { usedBy, usesOf } from "./missing.ts";

// Who has which level on an item: Workspace gives everyone what its kind gives and its owner the rest, Private its owner
// alone, Custom its owner and its list. Readers stop at View, and a gone owner's open item is the organization owner's.
// No kind may be Custom yet (its column's check), so these tests lift that check to try the list.

async function setup() {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  for (const [id, role] of [
    ["pat", "member"],
    ["sam", "member"],
    ["rae", "reader"],
    ["gus", "member"],
  ] as const)
    await personContext(owner, id, role);
  const { harnessId } = await harnessIn(db, workspaceId, owner.ownerId);
  // Put back as the schema has it, whatever its values: read before it is lifted.
  const { rows: check } = (await db.execute(
    sql`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'agents_access_check'`,
  )) as unknown as {
    rows: { def: string }[];
  };
  await db.execute(sql`alter table agents drop constraint if exists agents_access_check`);
  onTestFinished(async () => {
    await db.execute(sql`update agents set access = 'workspace' where access not in ('private', 'workspace')`);
    await db.execute(sql`alter table agents drop constraint if exists agents_access_check`);
    await db.execute(sql.raw(`alter table agents add constraint agents_access_check ${check[0]!.def}`));
  });
  let n = 0;
  const agent = async (ownerId: string, access: string) => {
    const id = `agent_${++n}`;
    await db.insert(agents).values({ id, workspaceId, ownerId, name: id, harnessId, systemPrompt: "", access: access as never });
    return id;
  };
  let g = 0;
  const grant = (itemId: string, subject: { userId?: string; teamId?: string; everyone?: boolean }, level: (typeof ACCESS_LEVELS)[number]) =>
    db.insert(accessGrants).values({ id: `grant_${++g}`, workspaceId, itemType: "agent", itemId, ...subject, level });
  /** The levels `who` has on `id`. */
  const levels = async (id: string, who: Omit<Caller, "db">) => {
    const has: string[] = [];
    for (const level of ACCESS_LEVELS) {
      const rows = await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, id), accessible("agent", { db, ...who }, level)));
      if (rows.length) has.push(level);
    }
    return has;
  };
  const leave = (userId: string) => db.delete(workspaceMembers).where(eq(workspaceMembers.userId, userId));
  return { ...owner, agent, grant, levels, leave };
}

const ALL = ["view", "edit", "manage"];

test("access check › a Workspace agent gives everyone edit and its owner manage, a reader view", async () => {
  const s = await setup();
  const id = await s.agent("pat", "workspace");
  expect(await s.levels(id, { ownerId: "pat" })).toEqual(ALL);
  expect(await s.levels(id, { ownerId: "sam" })).toEqual(["view", "edit"]);
  expect(await s.levels(id, { ownerId: "rae" })).toEqual(["view"]);
  expect(await s.levels(id, { ownerId: s.ownerId })).toEqual(["view", "edit"]);
});

test("access check › a gone owner's open agent is the organization owner's, read when used; a private one stays closed", async () => {
  const s = await setup();
  const open = await s.agent("gus", "workspace");
  const closed = await s.agent("gus", "private");
  await s.leave("gus");
  expect(await s.levels(open, { ownerId: s.ownerId })).toEqual(ALL);
  expect(await s.levels(open, { ownerId: "pat" })).toEqual(["view", "edit"]);
  // Closed to everyone else; whether its owner may still come in is the workspace's own check, made before this one.
  for (const ownerId of [s.ownerId, "pat"]) expect(await s.levels(closed, { ownerId })).toEqual([]);
  // Back in the workspace, it is theirs again.
  await s.db.insert(workspaceMembers).values({ workspaceId: s.workspaceId, userId: "gus", role: "member" });
  expect(await s.levels(open, { ownerId: s.ownerId })).toEqual(["view", "edit"]);
  expect(await s.levels(open, { ownerId: "gus" })).toEqual(ALL);
});

test("access check › a Private agent is its owner's alone", async () => {
  const s = await setup();
  const id = await s.agent("pat", "private");
  expect(await s.levels(id, { ownerId: "pat" })).toEqual(ALL);
  for (const ownerId of ["sam", "rae", s.ownerId]) expect(await s.levels(id, { ownerId })).toEqual([]);
});

test("access check › a Custom agent gives its list's levels, by name, team or everyone, and its owner manage", async () => {
  const s = await setup();
  const id = await s.agent("pat", "custom");
  expect(await s.levels(id, { ownerId: "pat" })).toEqual(ALL);
  for (const ownerId of ["sam", "rae", "gus", s.ownerId]) expect(await s.levels(id, { ownerId })).toEqual([]);

  await s.grant(id, { userId: "sam" }, "edit");
  expect(await s.levels(id, { ownerId: "sam" })).toEqual(["view", "edit"]);
  await s.db.insert(teams).values({ id: "team_ops", workspaceId: s.workspaceId, name: "Ops" });
  await s.db.insert(teamMembers).values([
    { teamId: "team_ops", userId: "gus" },
    { teamId: "team_ops", userId: "rae" },
  ]);
  await s.grant(id, { teamId: "team_ops" }, "manage");
  expect(await s.levels(id, { ownerId: "gus" })).toEqual(ALL);
  // A reader gets nothing of a Custom agent, whatever the list says: they use no agent (`READ_ONLY_VIEWS`).
  expect(await s.levels(id, { ownerId: "rae" })).toEqual([]);
  await s.grant(id, { everyone: true }, "view");
  expect(await s.levels(id, { ownerId: s.ownerId })).toEqual(["view"]);
  // Someone who can no longer open the workspace gets nothing from it.
  await s.leave("gus");
  expect(await s.levels(id, { ownerId: "gus" })).toEqual([]);
  await s.db
    .update(user)
    .set({ archivedAt: new Date() } as never)
    .where(eq(user.id, "sam"));
  expect(await s.levels(id, { ownerId: "sam" })).toEqual([]);
});

test("access check › a Custom agent whose owner is gone is the organization owner's", async () => {
  const s = await setup();
  const id = await s.agent("gus", "custom");
  expect(await s.levels(id, { ownerId: s.ownerId })).toEqual([]);
  await s.leave("gus");
  expect(await s.levels(id, { ownerId: s.ownerId })).toEqual(ALL);
});

test("access check › a Job has what its person has, read when used", async () => {
  const s = await setup();
  const id = await s.agent("pat", "custom");
  await s.grant(id, { userId: "sam" }, "view");
  const values = {
    workspaceId: s.workspaceId,
    source: "agent" as const,
    version: 1,
    agentName: "Writer",
    status: "running" as const,
    def: { nodes: [] } as never,
    // Its own agent's Job, which reaches it (`REACH`).
    agentId: id,
  };
  await s.db.insert(runs).values({ id: "run_1", ownerId: "sam", ...values });
  const job = { ownerId: "sam", job: { runId: "run_1" } };
  expect(await s.levels(id, job)).toEqual(["view"]);
  await s.db.update(runs).set({ ownerId: "rae" }).where(eq(runs.id, "run_1"));
  expect(await s.levels(id, job)).toEqual([]);
});

test("access check › Stem's Job with nobody chatting with it reads nothing Custom or Private; in its person's own chat it reads what they may", async () => {
  const s = await setup();
  const listed = await s.agent("pat", "custom");
  await s.grant(listed, { userId: "sam" }, "view");
  const own = await s.agent("sam", "private");
  const stem = await s.agent("pat", "workspace");
  await s.db.update(agents).set({ builtIn: "assistant" }).where(eq(agents.id, stem));
  const values = { workspaceId: s.workspaceId, ownerId: "sam", source: "agent" as const, version: 1, agentId: stem, status: "running" as const };
  const chat = { trigger: { type: "manual", field: { id: "tr_chat", key: "trigger", label: "Chat", type: "chat" } }, steps: [], edges: [] } as never;
  const schedule = { trigger: { type: "manual", field: { id: "tr_week", key: "trigger", label: "Weekly", type: "button" } }, steps: [], edges: [] } as never;
  await s.db.insert(runs).values([
    { id: "stem_chat", conversationId: "stem_chat", def: chat, ...values },
    { id: "stem_review", conversationId: null, def: schedule, ...values },
    { id: "stem_consulted", conversationId: "stem_chat", def: chat, ...values },
    // A Private schedule's Job is its own conversation, with nobody in it.
    { id: "stem_own_schedule", conversationId: "stem_own_schedule", def: schedule, ...values },
  ]);
  const as = (runId: string) => ({ ownerId: "sam", job: { runId } });
  expect(await s.levels(listed, as("stem_chat"))).toEqual(["view"]);
  expect(await s.levels(own, as("stem_chat"))).toEqual(ALL);
  for (const runId of ["stem_review", "stem_consulted", "stem_own_schedule"]) {
    expect(await s.levels(listed, as(runId))).toEqual([]);
    expect(await s.levels(own, as(runId))).toEqual([]);
  }
  // A Private skill of theirs too, as any kind.
  await s.db.insert(skillPackages).values({ id: "skill_own", workspaceId: s.workspaceId, ownerId: "sam", name: "own", description: "own", access: "private" });
  const opens = async (runId: string) =>
    (
      await s.db
        .select({ id: skillPackages.id })
        .from(skillPackages)
        .where(and(eq(skillPackages.id, "skill_own"), accessible("skill", { db: s.db, ...as(runId) }, "view")))
    ).length;
  expect(await opens("stem_chat")).toBe(1);
  expect(await opens("stem_review")).toBe(0);
  // Another agent's Job is not Stem's: it keeps what its person has.
  await s.db.update(runs).set({ agentId: listed }).where(eq(runs.id, "stem_review"));
  expect(await s.levels(listed, as("stem_review"))).toEqual(["view"]);
});

test("access check › everyone sees a Workspace agent and a Custom one that lists everyone; the rest is restricted", async () => {
  const s = await setup();
  const [open, closed, listed, named] = [
    await s.agent("pat", "workspace"),
    await s.agent("pat", "private"),
    await s.agent("pat", "custom"),
    await s.agent("pat", "custom"),
  ];
  await s.grant(listed, { everyone: true }, "view");
  await s.grant(named, { userId: "sam" }, "manage");
  const ids = async (where: typeof everyone) => (await s.db.select({ id: agents.id }).from(agents).where(where("agent"))).map((a) => a.id).sort();
  expect(await ids(everyone)).toEqual([listed, open].sort());
  expect(await ids(restricted)).toEqual([closed, named].sort());
});

test("access check › a Workspace runner or harness gives everyone view and its owner the rest; a Private one is its owner's alone", async () => {
  const s = await setup();
  const { db } = s;
  const { runnerId, harnessId } = await harnessIn(db, s.workspaceId, "pat", "harness_pat");
  const levels = async (kind: "runner" | "harness", id: string, ownerId: string) => {
    const table = kind === "runner" ? runners : harnesses;
    const has: string[] = [];
    for (const level of ACCESS_LEVELS)
      if (
        (
          await db
            .select({ id: table.id })
            .from(table)
            .where(and(eq(table.id, id), accessible(kind, { db, ownerId }, level)))
        ).length
      )
        has.push(level);
    return has;
  };
  for (const [kind, id] of [
    ["runner", runnerId],
    ["harness", harnessId],
  ] as const) {
    expect(await levels(kind, id, "pat")).toEqual(ALL);
    for (const ownerId of ["sam", "rae", s.ownerId]) expect(await levels(kind, id, ownerId)).toEqual(["view"]);
  }
  await db.update(runners).set({ access: "private" }).where(eq(runners.id, runnerId));
  await db.update(harnesses).set({ access: "private" }).where(eq(harnesses.id, harnessId));
  for (const [kind, id] of [
    ["runner", runnerId],
    ["harness", harnessId],
  ] as const) {
    expect(await levels(kind, id, "pat")).toEqual(ALL);
    for (const ownerId of ["sam", "rae", s.ownerId]) expect(await levels(kind, id, ownerId)).toEqual([]);
  }
  // A revoked runner is nobody's to open, its owner's neither.
  await db.update(runners).set({ revokedAt: new Date(), tokenHash: null }).where(eq(runners.id, runnerId));
  for (const ownerId of ["pat", s.ownerId]) expect(await itemRow(db, s.workspaceId, { kind: "runner", id: runnerId }, { db, ownerId })).toBeUndefined();
  // A CLI harness uses its runner; the runner is named by its harnesses.
  expect(await usesOf(db, { kind: "harness", id: harnessId })).toEqual([{ kind: "runner", id: runnerId }]);
  expect(await usedBy(db, { kind: "runner", id: runnerId })).toEqual([{ kind: "harness", id: harnessId }]);
  // An agent uses the harnesses its model rule names, beside its own, and they are named by it.
  const other = await harnessIn(db, s.workspaceId, s.ownerId, "harness_other");
  const rule = { v: 1 as const, class: [], provider: [], billing: [], harness: [harnessId, "harness_gone"], effort: null };
  await db.insert(agents).values({
    id: "agent_ruled",
    workspaceId: s.workspaceId,
    ownerId: s.ownerId,
    name: "Ruled",
    harnessId: other.harnessId,
    systemPrompt: "",
    modelRule: rule,
  });
  expect(await usesOf(db, { kind: "agent", id: "agent_ruled" })).toEqual(
    expect.arrayContaining([
      { kind: "harness", id: other.harnessId },
      { kind: "harness", id: harnessId },
    ]),
  );
  expect(await usedBy(db, { kind: "harness", id: harnessId })).toContainEqual({ kind: "agent", id: "agent_ruled" });
  // A deleted one its rule still names is nothing it uses.
  expect(await usesOf(db, { kind: "agent", id: "agent_ruled" })).not.toContainEqual({ kind: "harness", id: "harness_gone" });
  // A run keeps no limit on what it ran on: one there (from an archive) stops nobody.
  await db.insert(runs).values({ id: "run_on", workspaceId: s.workspaceId, ownerId: "pat", source: "agent", version: 1, status: "succeeded" });
  await db.insert(runLimits).values({ runId: "run_on", itemType: "runner", itemId: runnerId });
  const open = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.id, "run_on"), limitsOpen({ db, ownerId: "sam" }, runs, sql`select ${s.workspaceId}`)));
  expect(open).toHaveLength(1);
});

test("access check › a list may name a built-in team: Managers and Members by role, read when used, Admins by its rows and the organization's owner", async () => {
  const s = await setup();
  await personContext(s, "mia", "manager");
  await ensureBuiltinTeams(s.db, s.workspaceId);
  const rows = await s.db.select({ id: teams.id, builtin: teams.builtin }).from(teams).where(eq(teams.workspaceId, s.workspaceId));
  const team = (builtin: string) => rows.find((r) => r.builtin === builtin)!.id;
  const managers = await s.agent("pat", "custom");
  await s.grant(managers, { teamId: team("managers") }, "edit");
  expect(await s.levels(managers, { ownerId: "mia" })).toEqual(["view", "edit"]);
  expect(await s.levels(managers, { ownerId: s.ownerId })).toEqual(["view", "edit"]);
  expect(await s.levels(managers, { ownerId: "sam" })).toEqual([]);
  const members = await s.agent("pat", "custom");
  await s.grant(members, { teamId: team("members") }, "view");
  expect(await s.levels(members, { ownerId: "sam" })).toEqual(["view"]);
  for (const ownerId of ["mia", "rae"]) expect(await s.levels(members, { ownerId })).toEqual([]);
  const admins = await s.agent("pat", "custom");
  await s.grant(admins, { teamId: team("admins") }, "manage");
  expect(await s.levels(admins, { ownerId: s.ownerId })).toEqual(ALL);
  expect(await s.levels(admins, { ownerId: "sam" })).toEqual([]);
  await s.db.insert(teamMembers).values({ teamId: team("admins"), userId: "sam" });
  expect(await s.levels(admins, { ownerId: "sam" })).toEqual(ALL);
  // Who holds a level reads each person's own role, never another's.
  const held = async (id: string, level: "view" | "edit") => (await holders(s.db, s.workspaceId, { kind: "agent", id }, level)).sort();
  expect(await held(managers, "edit")).toEqual(["mia", "pat", s.ownerId].sort());
  expect(await held(members, "view")).toEqual(["gus", "pat", "sam"]);
  // A role changed counts at once: nothing of it was copied.
  await s.db.update(workspaceMembers).set({ role: "manager" }).where(eq(workspaceMembers.userId, "gus"));
  expect(await s.levels(managers, { ownerId: "gus" })).toEqual(["view", "edit"]);
  expect(await s.levels(members, { ownerId: "gus" })).toEqual([]);
});
