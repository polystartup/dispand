import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { usedBy, usesOf } from "../access/missing.ts";
import { accessGrants, audit, pageVersions, pages, runLimits, runners, teams, triggers, user, widgets } from "../db/schema.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { checked } from "../access/test-support.ts";
import { approveAs, asCli, ownerContext, personContext, runnerWithClis, stemOf } from "../runners/test-support.ts";
import { ensureBuiltinTeams } from "../workspace/permissions.ts";

// Who may see and change a page is the shared check's (`access/check.ts`): a page an agent built is its Job's person's,
// open to the workspace until they make it Private; a person's own page is Private until they open it to the workspace.

const CODE = `<p>Stock</p>`;

async function setup() {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "member");
  const sam = await personContext(owner, "sam", "member");
  const rae = await personContext(owner, "rae", "reader");
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const stem = await stemOf(owner, harness.id);
  const start = async (context: typeof owner): Promise<JobIdentity> => ({
    runId: (await call(router.jobs.start, { triggerId: stem.triggerId }, { context })).runId,
    ownerId: context.ownerId,
    workspaceId: owner.workspaceId,
    agentId: stem.agentId,
  });
  /** A page a Job of `by` (the owner's by default) builds, once they approved it. */
  const build = async (title: string, by = owner) => {
    const job = await start(by);
    const tool = (name: string, input: unknown) => callPlatformTool(owner, job, name, input);
    const { artifactId } = ((await tool("artifact_show", { title, format: "html", code: CODE })) as { output: { artifactId: string } }).output;
    const proposed = await tool("propose", { outcome: "A page", difference: "A page.", items: [{ tool: "pages_build", input: { artifactId, title } }] });
    const { proposalId } = (proposed as { output: { proposalId: string } }).output;
    await approveAs(owner.db, proposalId, by.ownerId);
    const applied = await tool("proposal_apply", { proposalId });
    expect(applied, JSON.stringify(applied)).toMatchObject({ ok: true });
    return (applied as { output: { items: { id: string }[] } }).output.items[0]!.id;
  };
  /** Sets who has access to a page, as `context`. */
  const setAccess = async (context: typeof owner, id: string, access: "private" | "workspace" | "custom") => {
    return call(router.access.set, await checked(context, { kind: "page", id, access, grants: [] }), { context });
  };
  const listed = async (context: typeof owner) => (await call(router.pages.list, undefined, { context })).map((p) => p.title);
  const found = async (context: typeof owner, query: string) => (await call(router.search.resources, { query }, { context })).pages.map((p) => p.name);
  return { owner, pat, sam, rae, stem, start, build, setAccess, listed, found };
}

const notFound = { code: "NOT_FOUND", data: { key: "pages.notFound" } };

test("pages access › a built page is its Job's person's; made Private, it leaves everyone else's list, search, page and Jobs", async () => {
  const s = await setup();
  const id = await s.build("Stock");
  expect((await s.owner.db.select({ ownerId: pages.ownerId, access: pages.access }).from(pages).where(eq(pages.id, id)))[0]).toEqual({
    ownerId: s.owner.ownerId,
    access: "workspace",
  });
  const patJob = await s.start(s.pat);
  const jobList = async () => ((await callPlatformTool(s.owner, patJob, "pages_list", {})) as { output: { id: string }[] }).output.map((p) => p.id);
  expect(await s.listed(s.pat)).toContain("Stock");
  expect(await s.found(s.pat, "Stock")).toEqual(["Stock"]);
  expect(await jobList()).toEqual([id]);

  expect(await s.setAccess(s.owner, id, "private")).toMatchObject({ version: expect.any(String) });
  expect(await s.listed(s.pat)).not.toContain("Stock");
  expect(await s.found(s.pat, "Stock")).toEqual([]);
  await expect(call(router.pages.get, { id }, { context: s.pat })).rejects.toMatchObject(notFound);
  expect(await jobList()).toEqual([]);
  expect(await callPlatformTool(s.owner, patJob, "pages_get", { id })).toMatchObject({ ok: false });
  // Its owner still has it.
  expect(await s.listed(s.owner)).toContain("Stock");
});

test("pages access › a person's own page opened to the workspace is everyone's to see and open", async () => {
  const s = await setup();
  const { id } = await call(router.pages.create, { title: "Desk" }, { context: s.pat });
  expect(await s.listed(s.sam)).not.toContain("Desk");
  await expect(call(router.pages.get, { id }, { context: s.sam })).rejects.toMatchObject(notFound);

  await s.setAccess(s.pat, id, "workspace");
  expect(await s.listed(s.sam)).toContain("Desk");
  expect(await call(router.pages.get, { id }, { context: s.sam })).toMatchObject({ id, title: "Desk", built: null, widgets: [] });
});

test("pages access › the dialog reads a page by its title, and a page may be Private, Workspace or Custom", async () => {
  const s = await setup();
  const { id } = await call(router.pages.create, { title: "Desk" }, { context: s.pat });
  expect(await call(router.access.get, { kind: "page", id }, { context: s.pat })).toMatchObject({
    name: "Desk",
    owner: { userId: "pat" },
    access: "private",
    manage: true,
    settings: ["private", "workspace", "custom"],
  });
  await s.setAccess(s.pat, id, "custom");
  expect((await s.owner.db.select({ access: pages.access }).from(pages).where(eq(pages.id, id)))[0]!.access).toBe("custom");
  // One save changes a page once: the same page again as its second item is refused.
  const { version } = await call(router.access.get, { kind: "page", id }, { context: s.pat });
  const save = { kind: "page" as const, id, grants: [], version };
  await expect(call(router.access.set, { ...save, access: "workspace", with: { ...save, access: "private" } }, { context: s.pat })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
});

test("pages access › a reader sees the pages open to the workspace", async () => {
  const s = await setup();
  await s.build("Stock");
  const closed = await s.build("Payroll");
  await s.setAccess(s.owner, closed, "private");
  const { id: desk } = await call(router.pages.create, { title: "Desk" }, { context: s.pat });
  await s.setAccess(s.pat, desk, "workspace");
  expect(await s.listed(s.rae)).toEqual(["Stock", "Desk"]);
  expect(await s.found(s.rae, "o")).toEqual(["Stock"]);
  expect(await s.found(s.rae, "Desk")).toEqual(["Desk"]);
  expect(await call(router.pages.get, { id: desk }, { context: s.rae })).toMatchObject({ id: desk, title: "Desk" });
  expect(await s.found(s.rae, "Payroll")).toEqual([]);
});

test("pages access › a purged person's Private pages go with them; their Workspace pages stay with no owner, and a Private one with none opens for nobody", async () => {
  const s = await setup();
  await call(router.pages.create, { title: "Notes" }, { context: s.pat });
  const shared = await call(router.pages.create, { title: "Board" }, { context: s.pat });
  await s.setAccess(s.pat, shared.id, "workspace");
  const built = await s.build("Stock", s.pat);
  const hidden = await s.build("Payroll", s.pat);
  await s.setAccess(s.pat, hidden, "private");
  // A widget Pat added to the page the workspace opens stays on it.
  const at = { x: 0, y: 0, w: 4, h: 3 };
  const { id: tableId } = await call(router.tables.create, { name: "Orders" }, { context: s.owner });
  await s.owner.db.insert(widgets).values({
    id: "widget_pat",
    ownerId: "pat",
    pageId: shared.id,
    tableId,
    type: "number",
    title: "Count",
    layout: { lg: at, md: at, sm: at },
    config: {},
  } as never);
  await s.owner.db.delete(user).where(eq(user.id, "pat"));
  expect(await s.owner.db.select({ id: widgets.id, ownerId: widgets.ownerId }).from(widgets)).toEqual([{ id: "widget_pat", ownerId: null }]);
  const left = await s.owner.db.select({ id: pages.id, ownerId: pages.ownerId, access: pages.access }).from(pages).orderBy(pages.title);
  expect(left).toEqual([
    { id: shared.id, ownerId: null, access: "workspace" },
    { id: built, ownerId: null, access: "workspace" },
  ]);
  expect((await s.listed(s.sam)).sort()).toEqual(["Board", "Stock"]);

  // Private with no owner: nobody's, the organization's owner included.
  await s.owner.db.update(pages).set({ access: "private" }).where(eq(pages.id, shared.id));
  for (const context of [s.sam, s.owner]) {
    expect(await s.listed(context)).toEqual(["Stock"]);
    await expect(call(router.pages.get, { id: shared.id }, { context })).rejects.toMatchObject(notFound);
  }
  // Made Private by whoever owns it now, the organization's owner, it becomes theirs, and opens for them alone.
  await s.setAccess(s.owner, built, "private");
  expect((await s.owner.db.select({ ownerId: pages.ownerId }).from(pages).where(eq(pages.id, built)))[0]).toEqual({ ownerId: s.owner.ownerId });
  expect(await s.listed(s.owner)).toEqual(["Stock"]);
  expect(await s.listed(s.sam)).toEqual([]);
});

test("pages access › a page opened to the workspace is refused while some of it can't open a trigger its form starts", async () => {
  const s = await setup();
  const page = await call(router.pages.create, { title: "Desk" }, { context: s.owner });
  const trigger = { ownerId: s.owner.ownerId, agentId: s.stem.agentId, kind: "manual", instructions: "Go.", enabled: true, access: "private" };
  await s.owner.db.insert(triggers).values({ ...trigger, id: "trg_own", name: "Mine", config: { kind: "manual", placement: "button" } } as never);
  const at = { x: 0, y: 0, w: 4, h: 3 };
  await s.owner.db.insert(widgets).values({
    id: "widget_form",
    ownerId: s.owner.ownerId,
    pageId: page.id,
    triggerId: "trg_own",
    type: "trigger-form",
    title: "Go",
    layout: { lg: at, md: at, sm: at },
    config: null,
  } as never);
  const refused = await s.setAccess(s.owner, page.id, "workspace");
  expect(refused).toMatchObject({ refused: { items: [{ kind: "trigger", id: "trg_own", name: "Mine" }] } });
  expect(await s.listed(s.sam)).toEqual([]);
  // Opened without it, the form can't be added after.
  await s.owner.db.delete(widgets).where(eq(widgets.id, "widget_form"));
  expect(await s.setAccess(s.owner, page.id, "workspace")).toEqual({ version: expect.any(String) });
  await expect(call(router.widgets.create, { type: "trigger-form", pageId: page.id, triggerId: "trg_own" }, { context: s.owner })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "pages.triggerFormClosed" },
  });
  expect(await s.owner.db.select().from(widgets)).toEqual([]);
});

test("pages access › what a page's latest version presses or switches names the page back; an older version's doesn't", async () => {
  const s = await setup();
  const page = await call(router.pages.create, { title: "Desk" }, { context: s.owner });
  const trigger = { ownerId: s.owner.ownerId, agentId: s.stem.agentId, kind: "manual", instructions: "Go.", enabled: true, access: "private" };
  await s.owner.db.insert(triggers).values([
    { ...trigger, id: "trg_old", name: "Old", config: { kind: "manual", placement: "button" } },
    { ...trigger, id: "trg_new", name: "New", config: { kind: "manual", placement: "button" } },
  ] as never);
  await s.owner.db.insert(pageVersions).values([
    { pageId: page.id, version: 1, code: CODE, powers: { startAgents: ["trg_old"] } },
    { pageId: page.id, version: 2, code: CODE, powers: { startAgents: ["trg_new"], switchTriggers: { agents: [s.stem.agentId], triggers: [] } } },
  ] as never);
  const asPage = { kind: "page" as const, id: page.id };
  expect(await usedBy(s.owner.db, { kind: "trigger", id: "trg_new" })).toContainEqual(asPage);
  expect(await usedBy(s.owner.db, { kind: "trigger", id: "trg_old" })).not.toContainEqual(asPage);
  expect(await usedBy(s.owner.db, { kind: "agent", id: s.stem.agentId })).toContainEqual(asPage);
  expect(await usedBy(s.owner.db, asPage)).toEqual([]);
  expect(await usesOf(s.owner.db, asPage)).toEqual(
    expect.arrayContaining([
      { kind: "trigger", id: "trg_new" },
      { kind: "agent", id: s.stem.agentId },
    ]),
  );
});

test("pages access › a change of who opens a page is in the Audit, as who made it; a refused one isn't", async () => {
  const s = await setup();
  const page = await call(router.pages.create, { title: "Plan" }, { context: s.pat });
  await s.setAccess(s.pat, page.id, "workspace");
  const rows = () =>
    s.owner.db.select({ actor: audit.actor, resource: audit.resourceId, details: audit.details }).from(audit).where(eq(audit.action, "page.accessChanged"));
  expect(await rows()).toMatchObject([{ actor: { type: "user", userId: "pat" }, resource: page.id, details: { access: "workspace" } }]);
  // Refused: someone it lets in can't open the trigger its form starts. Nothing is recorded.
  const desk = await call(router.pages.create, { title: "Desk" }, { context: s.owner });
  const trigger = { ownerId: s.owner.ownerId, agentId: s.stem.agentId, kind: "manual", instructions: "Go.", enabled: true, access: "private" };
  await s.owner.db.insert(triggers).values({ ...trigger, id: "trg_mine", name: "Mine", config: { kind: "manual", placement: "button" } } as never);
  const at = { x: 0, y: 0, w: 4, h: 3 };
  await s.owner.db.insert(widgets).values({
    id: "widget_mine",
    ownerId: s.owner.ownerId,
    pageId: desk.id,
    triggerId: "trg_mine",
    type: "trigger-form",
    title: "Go",
    layout: { lg: at, md: at, sm: at },
    config: null,
  } as never);
  expect(await s.setAccess(s.owner, desk.id, "workspace")).toMatchObject({ refused: {} });
  expect(await rows()).toHaveLength(1);
});

test("pages access › a Job that reads a page keeps who may open it: its run is read and shared as the page allows, and a deleted page holds it as a deleted agent does", async () => {
  const s = await setup();
  const id = await s.build("Ledger", s.pat);
  expect(await s.setAccess(s.pat, id, "private")).toEqual({ version: expect.any(String) });
  // On Pat's runner: Pat's private page goes only to a runner whose registrant may open it (`holdsRun`).
  await s.owner.db.update(runners).set({ ownerId: "pat" });
  const job = await s.start(s.pat);
  expect(await callPlatformTool(s.owner, job, "pages_get", { id })).toMatchObject({ ok: true });
  expect((await s.owner.db.select().from(runLimits).where(eq(runLimits.runId, job.runId))).map((l) => `${l.itemType}:${l.itemId}`)).toContain(`page:${id}`);
  const read = (context: typeof s.owner) => call(router.runs.get, { runId: job.runId }, { context });
  const share = () => call(router.runs.share, { runId: job.runId, version: 0 }, { context: s.pat });
  // Its person can't share it with everyone, and is told which page holds it back.
  await expect(share()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("Ledger") });
  // Opened to the workspace, it is shared, and everyone reads it.
  await s.setAccess(s.pat, id, "workspace");
  await share();
  await expect(read(s.sam)).resolves.toBeTruthy();
  // Private again, only who may open the page reads it; deleted, its own person alone.
  await s.setAccess(s.pat, id, "private");
  await expect(read(s.sam)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await call(router.pages.delete, { id }, { context: s.pat });
  await expect(read(s.sam)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(read(s.pat)).resolves.toBeTruthy();
});

test("pages access › a Job that reads a Custom page open to everyone keeps it: once its list narrows, its run is read by the list alone", async () => {
  const s = await setup();
  const id = await s.build("Ledger", s.pat);
  const list = async (grants: { subject: { userId: string } | { everyone: true }; level: "view" }[]) =>
    call(router.access.set, await checked(s.pat, { kind: "page", id, access: "custom", grants }), { context: s.pat });
  await list([{ subject: { everyone: true }, level: "view" }]);
  const job = await s.start(s.pat);
  expect(await callPlatformTool(s.owner, job, "pages_get", { id })).toMatchObject({ ok: true });
  // Open to everyone, the page holds nobody back: its person shares the run.
  await call(router.runs.share, { runId: job.runId, version: 0 }, { context: s.pat });
  const read = (context: typeof s.owner) => call(router.runs.get, { runId: job.runId }, { context });
  await expect(read(s.sam)).resolves.toBeTruthy();
  await list([{ subject: { userId: "sam" }, level: "view" }]);
  await expect(read(s.sam)).resolves.toBeTruthy();
  const mia = await personContext(s.owner, "mia", "member");
  await expect(read(mia)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("pages access › whoever oversees private items sees that another person's Private page is there, never its title, and deletes it, in the Audit by its id", async () => {
  const s = await setup();
  const { id } = await call(router.pages.create, { title: "Desk" }, { context: s.pat });
  const shared = await s.build("Stock");
  expect(await call(router.pages.closed, undefined, { context: s.owner })).toEqual([
    { id, access: "private", built: false, owner: { name: expect.any(String) }, createdAt: expect.any(Date) },
  ]);
  expect(await s.listed(s.owner)).toEqual(["Stock"]);
  await expect(call(router.pages.get, { id }, { context: s.owner })).rejects.toMatchObject(notFound);

  // Without the permission: nothing listed, nothing deleted.
  await expect(call(router.pages.closed, undefined, { context: s.sam })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(call(router.pages.delete, { id }, { context: s.sam })).rejects.toMatchObject(notFound);
  // A Workspace page isn't another person's private one: overseeing deletes no more of it than editing it does.
  await s.setAccess(s.owner, shared, "workspace");

  await call(router.pages.delete, { id }, { context: s.owner });
  expect(await s.owner.db.select().from(pages).where(eq(pages.id, id))).toEqual([]);
  expect(
    await s.owner.db
      .select({ action: audit.action, actor: audit.actor, details: audit.details })
      .from(audit)
      .where(and(eq(audit.resourceType, "page"), eq(audit.resourceId, id))),
  ).toEqual([{ action: "page.deleted", actor: { type: "user", userId: s.owner.ownerId }, details: {} }]);
  expect(await call(router.pages.closed, undefined, { context: s.owner })).toEqual([]);
});

test("pages access › a Custom page opens to whom its list names, at the level it gives, and the Audit says whom it let in and took out", async () => {
  const s = await setup();
  const { id } = await call(router.pages.create, { title: "Desk" }, { context: s.pat });
  const custom = async (grants: { subject: { userId: string }; level: "view" | "edit" }[]) => {
    return call(router.access.set, await checked(s.pat, { kind: "page", id, access: "custom", grants }), { context: s.pat });
  };
  await custom([
    { subject: { userId: "sam" }, level: "view" },
    { subject: { userId: "rae" }, level: "view" },
  ]);
  expect(await s.listed(s.sam)).toContain("Desk");
  expect(await s.listed(s.rae)).toContain("Desk");
  expect(await s.listed(s.owner)).not.toContain("Desk");
  await expect(call(router.pages.get, { id }, { context: s.owner })).rejects.toMatchObject(notFound);
  // View opens it, never changes it, and the page says so (`edits`).
  expect(await call(router.pages.get, { id }, { context: s.sam })).toMatchObject({ edits: false });
  expect((await call(router.pages.list, undefined, { context: s.sam })).find((p) => p.id === id)).toMatchObject({ edits: false });
  await expect(call(router.pages.rename, { id, title: "Mine" }, { context: s.sam })).rejects.toMatchObject(notFound);
  await custom([{ subject: { userId: "sam" }, level: "edit" }]);
  expect(await call(router.pages.get, { id }, { context: s.sam })).toMatchObject({ edits: true });
  await call(router.pages.rename, { id, title: "Board" }, { context: s.sam });
  expect(await s.listed(s.rae)).not.toContain("Board");

  const rows = await s.owner.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "page.accessChanged"), eq(audit.resourceId, id)));
  expect(rows.map((r) => r.details)).toEqual(
    expect.arrayContaining([
      { access: "custom", peopleAdded: 2, peopleRemoved: 0, addedUserIds: expect.arrayContaining(["sam", "rae"]) },
      { access: "custom", peopleAdded: 0, peopleRemoved: 1, removedUserIds: ["rae"] },
    ]),
  );
});

test("pages access › whoever oversees private items sees another person's Custom page too; a Job reads no Audit row about a page it can't open", async () => {
  const s = await setup();
  const { id } = await call(router.pages.create, { title: "Desk" }, { context: s.pat });
  await call(router.access.set, await checked(s.pat, { kind: "page", id, access: "custom", grants: [{ subject: { userId: "sam" }, level: "view" }] }), {
    context: s.pat,
  });
  expect(await call(router.pages.closed, undefined, { context: s.owner })).toEqual([
    { id, access: "custom", built: false, owner: { name: expect.any(String) }, createdAt: expect.any(Date) },
  ]);

  const job = await s.start(s.owner);
  const jobRead = () => callPlatformTool(s.owner, job, "audit_list", { resourceId: id });
  // A person reads the row, which names the page by its id; their Job doesn't: its runner's owner can't open the page, so no answer goes to it.
  expect((await call(router.audit.list, { resourceId: id }, { context: s.owner })).rows).toHaveLength(1);
  expect(await jobRead()).toMatchObject({ ok: false });
  await s.setAccess(s.pat, id, "workspace");
  expect(((await jobRead()) as { output: { rows: unknown[] } }).output.rows).toHaveLength(2);

  await s.setAccess(s.pat, id, "custom");
  await call(router.pages.delete, { id }, { context: s.owner });
  expect(await s.owner.db.select().from(pages).where(eq(pages.id, id))).toEqual([]);
});

test("pages access › a reader views a widget page open to the workspace, and changes nothing on it", async () => {
  const s = await setup();
  const { id } = await call(router.pages.create, { title: "Desk" }, { context: s.pat });
  await s.setAccess(s.pat, id, "workspace");
  expect(await s.listed(s.rae)).toEqual(["Desk"]);
  expect(await call(router.pages.get, { id }, { context: s.rae })).toMatchObject({ id, title: "Desk", edits: false, widgets: [] });
  await expect(call(router.pages.rename, { id, title: "Mine" }, { context: s.rae })).rejects.toMatchObject({ code: "FORBIDDEN" });
});

test("pages access › leaving a list that names a built-in team, the dialog counts who loses access and names nobody: a named person, it names", async () => {
  const s = await setup();
  await personContext(s.owner, "mia", "manager");
  const { db, workspaceId } = s.owner;
  await ensureBuiltinTeams(db, workspaceId);
  const [managers] = await db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.workspaceId, workspaceId), eq(teams.builtin, "managers")));
  await db.insert(pages).values({ id: "page_plan", workspaceId, ownerId: s.owner.ownerId, title: "Plan", access: "custom" });
  const preview = async (grants: { subject: { teamId: string } | { userId: string }; level: "view" }[]) => {
    await db.delete(accessGrants).where(eq(accessGrants.itemId, "page_plan"));
    const subject = (g: (typeof grants)[number]) => ("teamId" in g.subject ? { teamId: g.subject.teamId } : { userId: g.subject.userId });
    await db
      .insert(accessGrants)
      .values(grants.map((g, i) => ({ id: `grant_${i}`, workspaceId, itemType: "page" as const, itemId: "page_plan", level: g.level, ...subject(g) })));
    const { items } = await call(router.access.preview, { kind: "page", id: "page_plan", access: "private", grants: [] }, { context: s.owner });
    return items[0]!.losing;
  };
  // Managers holds Mia and the organization's owner, who keeps it as the page's owner: one person loses it, unnamed.
  expect(await preview([{ subject: { teamId: managers!.id }, level: "view" }])).toEqual({ names: [], others: 1 });
  expect(await preview([{ subject: { userId: "sam" }, level: "view" }])).toEqual({ names: [expect.any(String)], others: 0 });
  // Saving a list that names it is counted too: Mia and Sam lose access, the count alone.
  await db.update(pages).set({ access: "workspace" }).where(eq(pages.id, "page_plan"));
  await db.delete(accessGrants).where(eq(accessGrants.itemId, "page_plan"));
  const { items } = await call(
    router.access.preview,
    { kind: "page", id: "page_plan", access: "custom", grants: [{ subject: { teamId: managers!.id }, level: "view" }] },
    { context: s.owner },
  );
  expect(items[0]!.losing).toMatchObject({ names: [] });
});
