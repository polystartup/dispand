import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import type { ServerToRunner } from "@dispand/runner-protocol";
import { agentSkills, audit, runLimits, runs, skillPackages, skills, user } from "../db/schema.ts";
import { checked, setAccess } from "../access/test-support.ts";
import { addStep, type AgentStep } from "../workflows/model.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { toolingOf } from "../engine/tooling.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, ownerContext, personContext, recordingHub, runnerWithClis, stemOf } from "../runners/test-support.ts";
import { RESTRICTED_ITEM } from "../audit/list.ts";

// Who may open a skill is the shared check's (`access/check.ts`): Workspace, or Private to its owner. A Private skill is
// its owner's alone everywhere a skill is listed, read, given to an agent, run or invoked; one Stem carries is managed
// as Stem is.

async function setup() {
  const base = await ownerContext();
  const { runnerId } = await runnerWithClis(base);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: base }));
  const stem = await stemOf(base, harness.id);
  const sent: ServerToRunner[] = [];
  const engine = new Engine(base.db, new CliHarnessAdapter(base.db, recordingHub(sent), base.secrets), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const owner = { ...base, engine };
  const pat = { ...(await personContext(base, "pat", "member")), engine };
  const sam = { ...(await personContext(base, "sam", "member")), engine };
  type Context = typeof owner | typeof pat;
  const skill = async (by: Context, name: string) =>
    (await call(router.skills.create, { name, description: name, instructions: `Use ${name}.`, requiredToolIds: [] }, { context: by })).packageId;
  const setAccess = async (by: Context, id: string, access: "private" | "workspace") =>
    call(router.access.set, await checked(by, { kind: "skill", id, access, grants: [] }), { context: by });
  const listed = async (by: Context) => (await call(router.skills.list, undefined, { context: by })).map((s) => s.name);
  const agent = (by: Context, name: string, extra: object = {}) =>
    call(router.agents.create, { name, harnessId: harness.id, systemPrompt: "Be brief.", ...extra }, { context: by });
  const fields = (id: string, name: string) => ({ id, name, harnessId: harness.id, systemPrompt: "Be brief." });
  const trigger = async (by: Context, agentId: string) =>
    (await call(router.triggers.create, { agentId, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } }, { context: by })).id;
  /** Puts `ids` on Stem, as whoever holds Change workspace settings. */
  const onStem = async (ids: string[]) => {
    await owner.db.delete(agentSkills).where(eq(agentSkills.agentId, stem.agentId));
    if (ids.length) await owner.db.insert(agentSkills).values(ids.map((packageId) => ({ agentId: stem.agentId, packageId })));
  };
  return { owner, pat, sam, harness, stem, engine, sent, skill, setAccess, listed, agent, fields, trigger, onStem };
}

const notFound = { code: "NOT_FOUND" };

test("skills access › made Private, a skill leaves everyone else's list, page, search and commands; its owner keeps it", async () => {
  const s = await setup();
  const id = await s.skill(s.pat, "ledger");
  expect(await s.listed(s.sam)).toContain("ledger");
  await s.setAccess(s.pat, id, "private");
  expect(await s.listed(s.sam)).not.toContain("ledger");
  expect(await s.listed(s.owner)).not.toContain("ledger");
  await expect(call(router.skills.get, { packageId: id }, { context: s.sam })).rejects.toMatchObject(notFound);
  await expect(
    call(router.skills.update, { packageId: id, name: "ledger", description: "x", instructions: "x", requiredToolIds: [] }, { context: s.sam }),
  ).rejects.toMatchObject(notFound);
  expect((await call(router.search.resources, { query: "ledger" }, { context: s.sam })).skills).toEqual([]);
  expect((await call(router.search.resources, { query: "ledger" }, { context: s.pat })).skills.map((k) => k.name)).toEqual(["ledger"]);
  expect((await call(router.skills.list, undefined, { context: s.pat })).find((k) => k.name === "ledger")).toMatchObject({ access: "private" });
  expect(await call(router.access.get, { kind: "skill", id }, { context: s.pat })).toMatchObject({
    access: "private",
    settings: ["private", "workspace"],
    manage: true,
  });
  await expect(call(router.access.get, { kind: "skill", id }, { context: s.sam })).rejects.toMatchObject(notFound);
  // A change of who opens it is one row of the Audit; its name reads as a restricted item to whoever can't open it.
  const rows = await s.owner.db.select({ actor: audit.actor, details: audit.details }).from(audit).where(eq(audit.action, "skill.accessChanged"));
  expect(rows).toMatchObject([{ actor: { type: "user", userId: "pat" }, details: { access: "private" } }]);
  const listedAudit = await call(router.audit.list, { resourceType: "skill", resourceId: id }, { context: s.owner });
  expect(listedAudit.rows).toHaveLength(2);
  expect(JSON.stringify(listedAudit.rows)).not.toContain("ledger");
});

test("skills access › a skill Stem carries can't be made Private, and its access, like Stem's skills, takes Change workspace settings", async () => {
  const s = await setup();
  const id = await s.skill(s.pat, "ledger");
  await s.onStem([id]);
  expect(await call(router.access.get, { kind: "skill", id }, { context: s.owner })).toMatchObject({ settings: ["workspace"], manage: true });
  // Its owner, without the permission, doesn't manage it.
  expect(await call(router.access.get, { kind: "skill", id }, { context: s.pat })).toMatchObject({ manage: false });
  await expect(s.setAccess(s.owner, id, "private")).rejects.toMatchObject({ data: { key: "access.onStem" } });
  // Nor may they take it off Stem, by deleting it or by saving Stem.
  await expect(call(router.skills.delete, { packageId: id }, { context: s.pat })).rejects.toMatchObject({ data: { key: "skills.onStem" } });
  const edit = { packageId: id, name: "ledger", description: "x", instructions: "Changed.", requiredToolIds: [] };
  await expect(call(router.skills.update, edit, { context: s.pat })).rejects.toMatchObject({ data: { key: "skills.onStem" } });
  const stem = await call(router.agents.get, { id: s.stem.agentId }, { context: s.owner });
  const save = (context: typeof s.pat, skillPackageIds: string[]) =>
    call(router.agents.update, { id: stem.id, name: stem.name, harnessId: s.harness.id, systemPrompt: stem.systemPrompt, skillPackageIds }, { context });
  await expect(save(s.pat, [])).rejects.toMatchObject({ code: "FORBIDDEN" });
  const other = await s.skill(s.pat, "notes");
  await expect(save(s.pat, [id, other])).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await s.owner.db.select({ id: agentSkills.packageId }).from(agentSkills).where(eq(agentSkills.agentId, s.stem.agentId))).toEqual([{ id }]);
  await save(s.owner, [id, other]);
  expect((await s.owner.db.select({ id: agentSkills.packageId }).from(agentSkills).where(eq(agentSkills.agentId, s.stem.agentId))).length).toBe(2);
  // A private skill never goes on Stem, whoever the workspace holds now: it is refused as such, not for who can't open it.
  const mine = await s.skill(s.owner, "mine");
  await s.setAccess(s.owner, mine, "private");
  await expect(save(s.owner, [id, other, mine])).rejects.toMatchObject({ data: { key: "skills.notOnStem" } });
});

test("skills access › a Private skill goes only on what its owner alone opens; a colleague's agent masks it and doesn't start", async () => {
  const s = await setup();
  const id = await s.skill(s.pat, "ledger");
  await s.setAccess(s.pat, id, "private");
  // Not on a colleague's agent, nor on one the workspace opens.
  await expect(s.agent(s.sam, "Sam's", { skillPackageIds: [id] })).rejects.toMatchObject({ data: { key: "agent.skillNotFound" } });
  await expect(s.agent(s.pat, "Shared", { skillPackageIds: [id] })).rejects.toMatchObject({ data: { key: "skills.notForAll" } });
  const mine = await s.agent(s.pat, "Mine", { access: "private", skillPackageIds: [id] });
  const theirs = await s.trigger(s.pat, mine.id);
  expect(await call(router.jobs.start, { triggerId: theirs }, { context: s.pat })).toMatchObject({ runId: expect.any(String) });

  // One the workspace opens carries it while it is Workspace; made Private, colleagues read it masked and their Jobs don't start.
  const open = await s.skill(s.pat, "notes");
  const shared = await s.agent(s.pat, "Shared", { skillPackageIds: [open] });
  const go = await s.trigger(s.pat, shared.id);
  const { runId: before } = await call(router.jobs.start, { triggerId: go }, { context: s.pat });
  const sessionOf = async (runId: string) => {
    const [run] = await s.owner.db.select().from(runs).where(eq(runs.id, runId));
    return (await toolingOf(s.owner.db, run!, shared.id)).skills.map((k) => k.packageId);
  };
  expect(await sessionOf(before)).toEqual([open]);
  await s.setAccess(s.pat, open, "private");
  // A Job of its owner's that started while it was Workspace holds no limit of it: others may read that Job, so its sessions no longer get it.
  expect(await sessionOf(before)).toEqual([]);
  const seen = await call(router.agents.get, { id: shared.id }, { context: s.sam });
  expect(seen.skills).toMatchObject([{ packageId: open, name: RESTRICTED_ITEM, restricted: true }]);
  await expect(call(router.jobs.start, { triggerId: go }, { context: s.sam })).rejects.toMatchObject({ data: { key: "skills.closed" } });
  // Its owner's own Jobs still run, limited by the skill: who may read one must be able to open it.
  const { runId } = await call(router.jobs.start, { triggerId: go }, { context: s.pat });
  expect(await s.owner.db.select({ type: runLimits.itemType, id: runLimits.itemId }).from(runLimits).where(eq(runLimits.runId, runId))).toContainEqual({
    type: "skill",
    id: open,
  });
  expect(await sessionOf(runId)).toEqual([open]);
  // A colleague saving the agent keeps the masked skill they sent back, and may take it off.
  await call(router.agents.update, { ...s.fields(shared.id, "Shared"), skillPackageIds: [open] }, { context: s.sam });
  expect(await s.owner.db.select({ id: agentSkills.packageId }).from(agentSkills).where(eq(agentSkills.agentId, shared.id))).toEqual([{ id: open }]);
  await call(router.agents.update, { ...s.fields(shared.id, "Shared"), skillPackageIds: [] }, { context: s.sam });
  expect(await s.owner.db.select({ id: agentSkills.packageId }).from(agentSkills).where(eq(agentSkills.agentId, shared.id))).toEqual([]);
});

test("skills access › its owner invokes a Private skill only in a conversation only they read, which then can't be shared", async () => {
  const s = await setup();
  const id = await s.skill(s.pat, "ledger");
  await s.setAccess(s.pat, id, "private");
  const [{ id: skillId }] = (await s.owner.db.select({ id: skills.id }).from(skills).where(eq(skills.packageId, id))) as [{ id: string }];
  const { runId } = await call(router.jobs.start, { triggerId: s.stem.triggerId, skillId }, { context: s.pat });
  expect(await s.owner.db.select({ type: runLimits.itemType, id: runLimits.itemId }).from(runLimits).where(eq(runLimits.runId, runId))).toContainEqual({
    type: "skill",
    id,
  });
  await expect(call(router.runs.share, { runId, version: 0 }, { context: s.pat })).rejects.toMatchObject({ code: "CONFLICT" });
  // Nobody else invokes it.
  await expect(call(router.jobs.start, { triggerId: s.stem.triggerId, skillId }, { context: s.sam })).rejects.toMatchObject({});
  // Nor its owner in a conversation others read.
  const { runId: open } = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.pat });
  await call(router.runs.share, { runId: open, version: 0 }, { context: s.pat });
  await vi.waitFor(() => expect(s.sent.some((m) => m.type === "session.start")).toBe(true));
  await expect(call(router.runs.sendChat, { runId: open, text: "/ledger", skillId }, { context: s.pat })).rejects.toMatchObject({
    data: { key: "skills.privateHere" },
  });
});

test("skills access › a Job reads its person's Private skill only in their own conversation, which it then limits", async () => {
  const s = await setup();
  // The owner's own: the runner the Job runs on is theirs, and may hold it.
  const id = await s.skill(s.owner, "ledger");
  await s.setAccess(s.owner, id, "private");
  const jobIn = async (share: boolean): Promise<JobIdentity> => {
    const { runId } = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.owner });
    if (share) await call(router.runs.share, { runId, version: 0 }, { context: s.owner });
    return { runId, ownerId: s.owner.ownerId, workspaceId: s.owner.workspaceId, agentId: s.stem.agentId };
  };
  const shared = await jobIn(true);
  expect(await callPlatformTool(s.owner, shared, "skills_read", { name: "ledger" })).toMatchObject({
    ok: false,
    error: expect.stringContaining("no skill named"),
  });
  const own = await jobIn(false);
  expect(await callPlatformTool(s.owner, own, "skills_read", { name: "ledger" })).toMatchObject({ ok: true });
  expect(await s.owner.db.select({ type: runLimits.itemType, id: runLimits.itemId }).from(runLimits).where(eq(runLimits.runId, own.runId))).toContainEqual({
    type: "skill",
    id,
  });
});

test("skills access › a purged person's Private skills go with them, their names with them from the Audit; a Workspace one stays with no owner", async () => {
  const s = await setup();
  const kept = await s.skill(s.pat, "notes");
  const gone = await s.skill(s.pat, "ledger");
  await s.setAccess(s.pat, gone, "private");
  await s.agent(s.pat, "Mine", { access: "private", skillPackageIds: [gone, kept] });
  await s.owner.db.delete(user).where(eq(user.id, "pat"));
  expect(await s.owner.db.select({ id: skillPackages.id, ownerId: skillPackages.ownerId }).from(skillPackages).where(eq(skillPackages.ownerId, "pat"))).toEqual(
    [],
  );
  expect(await s.owner.db.select({ id: skillPackages.id }).from(skillPackages).where(eq(skillPackages.id, gone))).toEqual([]);
  expect(await s.owner.db.select({ ownerId: skillPackages.ownerId }).from(skillPackages).where(eq(skillPackages.id, kept))).toEqual([{ ownerId: null }]);
  expect(await s.owner.db.select().from(agentSkills).where(eq(agentSkills.packageId, gone))).toEqual([]);
  // Its earlier rows name it to nobody; the Workspace one's still name it.
  const read = async (resourceId: string) => JSON.stringify(await call(router.audit.list, { resourceType: "skill", resourceId }, { context: s.owner }));
  expect(await read(gone)).not.toContain("ledger");
  expect(await read(gone)).toContain('"access":"private"');
  expect(await read(kept)).toContain("notes");
});

test("skills access › whoever oversees private items is told a Private skill is there and whose, and deletes it without reading its name; a colleague can't", async () => {
  const s = await setup();
  const id = await s.skill(s.pat, "ledger");
  await s.setAccess(s.pat, id, "private");
  await expect(call(router.skills.delete, { packageId: id }, { context: s.sam })).rejects.toMatchObject(notFound);
  // Who oversees is told that it is there and whose, never its name; nobody else is, and its owner reads it as their own.
  expect(await call(router.skills.closed, undefined, { context: s.owner })).toEqual([{ id, owner: { name: "pat" }, createdAt: expect.any(Date) }]);
  await expect(call(router.skills.closed, undefined, { context: s.sam })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await call(router.skills.delete, { packageId: id }, { context: s.owner });
  expect(await call(router.skills.closed, undefined, { context: s.owner })).toEqual([]);
  const [row] = await s.owner.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "skill.deleted"), eq(audit.resourceId, id)));
  expect(row).toEqual({ details: { skillName: RESTRICTED_ITEM, access: "private" } });
  // Its earlier rows keep reading as a restricted item to whoever wasn't its owner.
  const mia = await personContext(s.owner, "mia", "manager");
  const listed = await call(router.audit.list, { resourceType: "skill", resourceId: id }, { context: mia });
  expect(JSON.stringify(listed.rows)).not.toContain("ledger");
});

const proposalOf = (error: string) => /proposal: "(prop_[^"]+)"/.exec(error)?.[1];

test("skills access › a Job that used a restricted item writes a new skill Private to its person, only for an agent they alone open, and changes no Workspace skill", async () => {
  const s = await setup();
  const held = await s.skill(s.owner, "quoting");
  // The owner's own private agent: restricted, yet the runner the Job runs on holds it.
  const theirs = await s.agent(s.owner, "Theirs", { access: "private" });
  /** A Job of the owner's on `agentId` that used their private agent. */
  const jobOn = async (agentId: string): Promise<JobIdentity> => {
    const { runId } = await call(router.jobs.start, { triggerId: await s.trigger(s.owner, agentId) }, { context: s.owner });
    await s.owner.db.insert(runLimits).values({ runId, itemType: "agent", itemId: theirs.id });
    return { runId, ownerId: s.owner.ownerId, workspaceId: s.owner.workspaceId, agentId };
  };
  const NEW = { kind: "create", name: "layout", description: "The layout", instructions: "Logo top left." };
  // Not on an agent others use.
  const shared = await jobOn((await s.agent(s.owner, "Quotes", { skillPackageIds: [held] })).id);
  expect(await callPlatformTool(s.owner, shared, "skills_write", NEW)).toMatchObject({ ok: false, error: expect.stringContaining("works for others") });
  const job = await jobOn((await s.agent(s.owner, "Mine", { access: "private", skillPackageIds: [held] })).id);
  const tool = (name: string, input: unknown) => callPlatformTool(s.owner, job, name, input);
  const asked = await tool("skills_write", NEW);
  const proposalId = proposalOf((asked as { error: string }).error)!;
  await approveAs(s.owner.db, proposalId, s.owner.ownerId);
  expect(await tool("skills_write", NEW)).toMatchObject({ ok: true });
  const [made] = await s.owner.db.select().from(skillPackages).where(eq(skillPackages.name, "layout"));
  expect(made).toMatchObject({ ownerId: s.owner.ownerId, access: "private" });
  const change = { kind: "change", name: "quoting", description: "quoting", instructions: "Round down." };
  expect(await tool("skills_write", change)).toMatchObject({ ok: false, error: expect.stringContaining("restricted item") });
});

test("skills access › an approved change of a skill Stem carries saves only for whoever holds Change workspace settings", async () => {
  const s = await setup();
  const shared = await s.skill(s.owner, "quoting");
  await s.onStem([shared]);
  const worker = await s.agent(s.owner, "Quotes", { skillPackageIds: [shared] });
  const { runId } = await call(router.jobs.start, { triggerId: await s.trigger(s.owner, worker.id) }, { context: s.owner });
  const job: JobIdentity = { runId, ownerId: s.owner.ownerId, workspaceId: s.owner.workspaceId, agentId: worker.id };
  const change = { kind: "change", name: "quoting", description: "quoting", instructions: "Round down." };
  const asked = await callPlatformTool(s.owner, job, "skills_write", change);
  const proposalId = proposalOf((asked as { error: string }).error)!;
  // Pat may edit the skill, but can't change the workspace's settings.
  await approveAs(s.owner.db, proposalId, "pat");
  expect(await callPlatformTool(s.owner, job, "skills_write", change)).toMatchObject({ ok: false, error: expect.stringContaining("Stem carries this skill") });
  expect((await call(router.skills.get, { packageId: shared }, { context: s.owner })).instructions).toBe("Use quoting.\n");
});

test("skills access › a Private workflow's run keeps the restricted skills its steps' agents carry that its person may open, and only those", async () => {
  const s = await setup();
  const mine = await s.skill(s.pat, "mine");
  const theirs = await s.skill(s.sam, "theirs");
  const agent = await s.agent(s.pat, "Writer", { access: "private", skillPackageIds: [mine] });
  await s.owner.db.insert(agentSkills).values({ agentId: agent.id, packageId: theirs });
  await s.setAccess(s.pat, mine, "private");
  await s.setAccess(s.sam, theirs, "private");
  const created = await call(router.workflows.create, { name: "Ship" }, { context: s.pat });
  await setAccess(s.pat, "workflow", created.id, "private");
  const def = addStep(created.def, { after: created.def.trigger.field.id }, "n_step", "agent");
  Object.assign(def.steps[0] as AgentStep, { agentId: agent.id, prompt: "Write." });
  await call(router.workflows.update, { id: created.id, name: "Ship", def }, { context: s.pat });
  const { runId } = await call(router.runs.start, { workflowId: created.id }, { context: s.pat });
  const limits = await s.owner.db.select({ itemType: runLimits.itemType, itemId: runLimits.itemId }).from(runLimits).where(eq(runLimits.runId, runId));
  expect(limits).toContainEqual({ itemType: "skill", itemId: mine });
  // Sam's, closed to its person, never reaches its sessions and limits nothing: the run stays theirs to read.
  expect(limits).not.toContainEqual({ itemType: "skill", itemId: theirs });
  expect(await call(router.runs.get, { runId }, { context: s.pat })).toMatchObject({});
});
