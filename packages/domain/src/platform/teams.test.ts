import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, proposals, teams as teamsTable, workspaceMembers } from "../db/schema.ts";
import { forced } from "../db/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { ensureBuiltinTeams } from "../workspace/permissions.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { ALL_TOOLS, callPlatformTool, type JobIdentity } from "./call.ts";
import { managerStepTitle } from "./manager-items.ts";
import { proposalView } from "./proposals.ts";

// An agent with `configure` reads the workspace's teams, and changes them only as items someone who manages the
// workspace approved.

/** Mia manages the workspace, Lea is a member; Builder, an agent with `configure`, has a Job Mia started. */
async function setup() {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "manager");
  const lea = await personContext(owner, "lea", "member");
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const builder = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context: mia });
  const trigger = await call(
    router.triggers.create,
    { agentId: builder.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: mia },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: mia });
  /** A Job of Builder that Lea, a member, started, with no chat. */
  const leas = async (): Promise<JobIdentity> => ({
    ...job,
    runId: (await call(router.jobs.start, { triggerId: trigger.id }, { context: lea })).runId,
    ownerId: "lea",
  });
  const job: JobIdentity = { runId, ownerId: "mia", workspaceId: owner.workspaceId, agentId: builder.id };
  const tool = (name: string, input: unknown) => callPlatformTool(owner, job, name, input);
  /** A proposal of the Job's, approved by `by`: its id. */
  const approved = async (items: unknown[], by = "mia") => {
    const made = await tool("propose", { outcome: "Set it up", difference: "It works once approved.", items });
    expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
    const id = (made as { output: { proposalId: string } }).output.proposalId;
    await approveAs(owner.db, id, by);
    return id;
  };
  const teams = () => call(router.workspace.teams, undefined, { context: mia });
  return { owner, mia, job, leas, tool, approved, teams };
}

const WRITES = ["workspace_create_team", "workspace_update_team", "workspace_delete_team"];

test("teams › the read is a configure tool, the writes are manager items, and each says it isn't Microsoft Teams", () => {
  const found = ALL_TOOLS.filter((t) => t.name === "workspace_teams" || WRITES.includes(t.name));
  expect(found.map(({ name, bundle, grant, permission }) => ({ name, bundle, grant, permission }))).toEqual([
    { name: "workspace_teams", bundle: "configure", grant: undefined, permission: undefined },
    ...WRITES.map((name) => ({ name, bundle: "configure", grant: true, permission: "teams" })),
  ]);
  for (const t of found) expect(t.description).toMatch(/^Dispand workspace teams: named groups of this workspace's people, not Microsoft Teams\. /);
  expect(managerStepTitle(WRITES.map((tool) => ({ tool, input: {} })))).toBe(
    "A manager adds a workspace team, a workspace team's change, a workspace team's removal",
  );
});

test("teams › an agent reads ids and names, never an e-mail", async () => {
  const s = await setup();
  const { id } = await call(router.workspace.createTeam, { name: "Support", people: ["lea"] }, { context: s.mia });
  const read = await s.tool("workspace_teams", {});
  expect(read).toEqual({ ok: true, output: [{ id, name: "Support", description: null, permissions: [], people: [{ userId: "lea", name: "lea" }] }] });
  expect(JSON.stringify(read)).not.toContain("@");
});

test("teams › without an item a manager approved, no agent writes one, whoever started its Job", async () => {
  const s = await setup();
  const { id } = await call(router.workspace.createTeam, { name: "Support", people: [] }, { context: s.mia });
  const inputs = [{ name: "Finance", people: ["lea"] }, { id, add: ["lea"] }, { id }];
  for (const [i, name] of WRITES.entries())
    expect(await s.tool(name, inputs[i])).toMatchObject({ ok: false, error: expect.stringMatching(/needs the owner's approval/) });
  // The procedure as a Job's call reaches it: its person manages, but no item is being made; nor is a member's approval enough.
  const as = (approvedBy?: string) => ({ context: { ...s.owner, job: s.job, approvedBy, headers: new Headers(), resHeaders: new Headers() } as never });
  for (const by of [undefined, "lea"]) {
    await expect(call(router.workspace.createTeam, { name: "Finance", people: [] }, as(by))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(call(router.workspace.updateTeam, { id, add: ["lea"] }, as(by))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(call(router.workspace.deleteTeam, { id }, as(by))).rejects.toMatchObject({ code: "FORBIDDEN" });
  }
  expect(await s.teams()).toEqual([{ id, name: "Support", description: null, permissions: [], people: [] }]);
});

test("teams › an approved item applies what its card names, with the team's Audit row by the Job", async () => {
  const s = await setup();
  const create = { name: "Support", people: ["lea"] };
  await s.approved([{ tool: "workspace_create_team", input: create }]);
  const made = (await s.tool("workspace_create_team", create)) as { output: { id: string } };
  const { id } = made.output;
  const update = { id, name: "Care", add: ["mia"], remove: ["lea"] };
  const proposal = await s.approved([
    { tool: "workspace_update_team", input: update },
    { tool: "workspace_delete_team", input: { id } },
  ]);
  const view = await proposalView(s.owner.db, "mia", proposal);
  expect(view).toMatchObject({
    items: [{ refs: ["id", "add", "remove"] }, { refs: ["id"] }],
    names: { [id]: { kind: "team", name: "Support" }, mia: { kind: "person", name: "mia" }, lea: { kind: "person", name: "lea" } },
    consequences: [{ item: 1, kind: "loss" }],
  });
  expect(await s.tool("workspace_update_team", update)).toMatchObject({ ok: true });
  expect(await s.teams()).toEqual([{ id, name: "Care", description: null, permissions: [], people: [{ userId: "mia", name: "mia" }] }]);
  expect(await s.tool("workspace_delete_team", { id })).toMatchObject({ ok: true });
  expect(await s.teams()).toEqual([]);
  const rows = await s.owner.db
    .select({ action: audit.action, actor: audit.actor, resourceId: audit.resourceId })
    .from(audit)
    .where(and(eq(audit.jobId, s.job.runId), eq(audit.resourceType, "team")));
  const by = { actor: { type: "job", runId: s.job.runId }, resourceId: id };
  // Each write's own row, and its call's.
  for (const action of ["team.created", "team.updated", "team.deleted", "platform.call"] as const) expect(rows).toContainEqual({ ...by, action });
});

test("teams › a built-in team's name is refused when proposed, before anyone is asked", async () => {
  const s = await setup();
  const { id } = await call(router.workspace.createTeam, { name: "Support", people: [] }, { context: s.mia });
  for (const item of [
    { tool: "workspace_create_team", input: { name: "Managers", people: [] } },
    { tool: "workspace_update_team", input: { id, name: " lecture seule " } },
  ]) {
    const told = await s.tool("propose", { outcome: "Set it up", difference: "It works.", items: [item] });
    expect(told, item.tool).toMatchObject({ ok: false, error: expect.stringContaining("This name is kept for a built-in team.") });
  }
  expect(await s.owner.db.select().from(proposals)).toEqual([]);
});

test("teams › a card names a Read-only person a team item adds", async () => {
  const s = await setup();
  await personContext(s.owner, "rae", "reader");
  const proposal = await s.approved([{ tool: "workspace_create_team", input: { name: "Support", people: ["rae"] } }]);
  expect((await proposalView(s.owner.db, "mia", proposal))?.names).toMatchObject({ rae: { kind: "person", name: "rae" } });
});

test("teams › a member's Job with no chat: refused when proposed, the agent told who can approve", async () => {
  const s = await setup();
  const { id } = await call(router.workspace.createTeam, { name: "Support", people: [] }, { context: s.mia });
  const leas = await s.leas();
  const inputs = [{ name: "Finance", people: [] }, { id, add: ["lea"] }, { id }];
  for (const [i, tool] of WRITES.entries()) {
    const told = await callPlatformTool(s.owner, leas, "propose", { outcome: "Set it up", difference: "It works.", items: [{ tool, input: inputs[i] }] });
    expect(told, tool).toMatchObject({ ok: false, error: expect.stringContaining("Tell them who can: Ada, mia.") });
    expect(JSON.stringify(told)).not.toContain("spend");
  }
  expect(await s.owner.db.select().from(proposals)).toEqual([]);
});

test("teams › an approval by someone who no longer manages applies nothing", async () => {
  const s = await setup();
  const input = { name: "Support", people: [] };
  await s.approved([{ tool: "workspace_create_team", input }], s.owner.ownerId);
  const other = { name: "Finance", people: [] };
  await s.approved([{ tool: "workspace_create_team", input: other }]);
  await s.owner.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "mia"));
  expect(await s.tool("workspace_create_team", other)).toMatchObject({ ok: false });
  expect(await s.tool("workspace_create_team", input)).toMatchObject({ ok: true });
  expect((await s.teams()).map((t) => t.name)).toEqual(["Support"]);
});

const HAS_PERMISSIONS = "This team has permissions, so only a person can change it, in Teams and permissions.";

test("teams › a team that holds a permission is changed by no Job, approved item or page, whoever approves; a plain one is", async () => {
  const s = await setup();
  const { id: finance } = await call(router.workspace.createTeam, { name: "Finance", people: ["lea"] }, { context: s.mia });
  const { id: plain } = await call(router.workspace.createTeam, { name: "Support", people: [] }, { context: s.mia });
  await call(router.workspace.setTeamPermission, { team: finance, permission: "budgets", held: true }, { context: s.owner });
  const { teams: built } = await call(router.workspace.builtinTeams, undefined, { context: s.mia });
  const managers = built[1]!.id!;
  const items = (id: string) => [
    { tool: "workspace_update_team", input: { id, name: "Renamed" } },
    { tool: "workspace_update_team", input: { id, add: ["mia"] } },
    { tool: "workspace_update_team", input: { id, description: "Pays" } },
    { tool: "workspace_delete_team", input: { id } },
  ];
  // Approved by the organization's owner, an Admin: still refused.
  for (const item of items(finance)) {
    await s.approved([item], s.owner.ownerId);
    expect(await s.tool(item.tool, item.input), item.tool).toMatchObject({ ok: false, error: expect.stringContaining(HAS_PERMISSIONS) });
  }
  // A built-in team is none an agent finds.
  const named = { tool: "workspace_update_team", input: { id: managers, name: "Renamed" } };
  await s.approved([named], s.owner.ownerId);
  expect(await s.tool(named.tool, named.input)).toMatchObject({ ok: false, error: "Not found" });
  // A page's call, and the change a page asked that a person approved.
  const pages = [{ fromPage: "page_x" }, { pageApprover: { by: s.owner.ownerId } }, { pageAct: async () => {} }];
  for (const extra of pages) {
    const context = { ...s.owner, ...extra } as never;
    for (const [procedure, input] of [
      [router.workspace.updateTeam, { id: finance, name: "Renamed" }],
      [router.workspace.deleteTeam, { id: finance }],
      [router.workspace.updateTeam, { id: managers, name: "Renamed" }],
    ] as const)
      await expect(call(procedure as never, input as never, { context }), JSON.stringify(extra)).rejects.toMatchObject({
        code: expect.stringMatching(/^(FORBIDDEN|NOT_FOUND)$/),
      });
    await call(router.workspace.updateTeam, { id: plain, description: "Helps" }, { context });
  }
  // A plain team, through an approved item.
  const add = { id: plain, add: ["lea"] };
  await s.approved([{ tool: "workspace_update_team", input: add }]);
  expect(await s.tool("workspace_update_team", add)).toMatchObject({ ok: true });
  expect((await s.teams()).map(({ name, description, people }) => ({ name, description, people: people.map((p) => p.userId) }))).toEqual([
    { name: "Finance", description: null, people: ["lea"] },
    { name: "Support", description: "Helps", people: ["lea"] },
  ]);
  // By hand, the person changes it.
  await call(router.workspace.updateTeam, { id: finance, name: "Money" }, { context: s.owner });
});

test("teams › an item approved while its team was plain applies nothing once the team holds a permission", async () => {
  const s = await setup();
  const { id } = await call(router.workspace.createTeam, { name: "Support", people: [] }, { context: s.mia });
  const add = { id, add: ["lea"] };
  await s.approved([{ tool: "workspace_update_team", input: add }]);
  await call(router.workspace.setTeamPermission, { team: id, permission: "audit", held: true }, { context: s.owner });
  expect(await s.tool("workspace_update_team", add)).toMatchObject({ ok: false, error: expect.stringContaining(HAS_PERMISSIONS) });
  expect((await s.teams())[0]!.people).toEqual([]);
});

test.skipIf(!onPostgres)("teams › a permission given while an approved item waits on the team's row: the item applies nothing", async () => {
  const s = await setup();
  const { id } = await call(router.workspace.createTeam, { name: "Support", people: [] }, { context: s.mia });
  await ensureBuiltinTeams(s.owner.db, s.owner.workspaceId);
  const add = { id, add: ["lea"] };
  await s.approved([{ tool: "workspace_update_team", input: add }]);
  let applied: unknown;
  const [given] = await forced(
    s.owner.db,
    (tx) => tx.select().from(teamsTable).where(eq(teamsTable.id, id)).for("update"),
    () => call(router.workspace.setTeamPermission, { team: id, permission: "audit", held: true }, { context: s.owner }),
    async () => (applied = await s.tool("workspace_update_team", add)),
  );
  expect(given).toBeNull();
  expect(applied).toMatchObject({ ok: false, error: expect.stringContaining(HAS_PERMISSIONS) });
  expect((await s.teams())[0]!.people).toEqual([]);
});
