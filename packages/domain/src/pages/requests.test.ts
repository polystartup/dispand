import { call } from "@orpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, pages as pagesTable, questions, rows as rowsTable, teamMembers, workspaceMembers } from "../db/schema.ts";
import { PushSender, type Send } from "../push/sender.ts";
import { inbox } from "../questions/answer.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { buildPage } from "./build.ts";
import { Powers } from "./powers.ts";
import { DELETE_ROWS, OPEN_PER_PERSON, requestsFor } from "./requests.ts";
import { addVersion } from "./versions.ts";

// A page asks a person it names to approve a change of rows (`askApproval`): the change is made on yes, as the approver.

async function setup(asking?: (s: { ben: string; table: string }) => Powers["askApproval"]) {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  const [pat, ben, rae] = [
    await personContext(owner, "pat", "member"),
    await personContext(owner, "ben", "member"),
    await personContext(owner, "rae", "reader"),
  ];
  const { id: table, fields } = await call(router.tables.create, { name: "Expenses" }, { context: owner });
  const status = fields[0]!.id;
  const row = await call(router.rows.create, { tableId: table, values: { [status]: "Asked" } }, { context: owner });
  const powers: Powers = {
    read: [table],
    askApproval: asking?.({ ben: "ben", table }) ?? { to: ["ben", "rae"], changes: { changeRows: [table] } },
  };
  const { id } = await owner.db.transaction((tx) =>
    buildPage(tx, { workspaceId: owner.workspaceId, title: "Expenses", code: "<p>Expenses</p>", powers, agentId: agent.id, approvedBy: owner.ownerId }),
  );
  const use = (name: string, input: Record<string, unknown>, context = pat, clicked = true, version = 1) =>
    call(router.pages.use, { id, version, call: name, input, ...(clicked ? { clicked: true as const } : {}) }, { context });
  const set = (value: string) => ({ call: "rows_update", input: { id: row.id, values: { [status]: value } } });
  const valueNow = async () => (await owner.db.select({ values: rowsTable.values }).from(rowsTable).where(eq(rowsTable.id, row.id)))[0]!.values[status];
  const inbox = async (as: typeof owner, status: "pending" | "all" = "pending") => call(router.questions.pageRequests, { status }, { context: as });
  const answer = (as: typeof owner, questionId: string, decision: "allow" | "deny") =>
    call(router.questions.answer, { questionId, answer: { kind: "permission", decision } }, { context: as });
  return { owner, agent, pat, ben, rae, id, table, status, row, powers, use, set, valueNow, inbox, answer };
}

test("a page asks a person it names; on their yes the change is made as them, and the asker reads how it stands", async () => {
  const s = await setup();
  const asked = (await s.use("approvals_ask", { to: "ben", yes: s.set("Approved"), note: "Taxi, 12/22" })) as { id: string };
  // In Ben's Inbox, with who asked, from which page, what and the note: in nobody else's.
  const [item] = await s.inbox(s.ben);
  expect(item).toMatchObject({ requesterName: expect.any(String), pageTitle: "Expenses", yes: s.set("Approved"), no: null, note: "Taxi, 12/22" });
  expect(await s.inbox(s.owner)).toEqual([]);
  expect(await s.inbox(s.pat)).toEqual([]);
  expect(await s.use("approvals_mine", {}, s.pat, false)).toMatchObject([{ id: asked.id, to: "ben", state: "waiting" }]);
  // Another person opening the page reads none of Pat's.
  expect(await s.use("approvals_mine", {}, s.ben, false)).toEqual([]);
  // Nothing is changed by asking: only Ben's yes changes the row.
  expect(await s.valueNow()).toBe("Asked");
  await s.answer(s.ben, item!.id, "allow");
  expect(await s.valueNow()).toBe("Approved");
  expect(await s.use("approvals_mine", {}, s.pat, false)).toMatchObject([{ id: asked.id, state: "approved", answeredAt: expect.any(Date) }]);
  // One answer settles it.
  await expect(s.answer(s.ben, item!.id, "deny")).rejects.toMatchObject({ code: "CONFLICT" });
  // Made Private since, its owner's alone, the page goes unnamed in Ben's history.
  await s.owner.db.update(pagesTable).set({ ownerId: s.owner.ownerId, access: "private" }).where(eq(pagesTable.id, s.id));
  expect(await s.inbox(s.ben, "all")).toMatchObject([{ id: item!.id, pageTitle: "A restricted page" }]);
  await s.owner.db.update(pagesTable).set({ ownerId: null, access: "workspace" }).where(eq(pagesTable.id, s.id));
  // Its rows: Pat's ask, then Ben's change, naming the request's Approval.
  const rows = await s.owner.db
    .select({ actor: audit.actor, action: audit.action, details: audit.details })
    .from(audit)
    .where(and(eq(audit.resourceId, s.id), eq(audit.action, "page.used")))
    .orderBy(audit.at);
  expect(rows).toMatchObject([
    { actor: { type: "user", userId: "pat" }, details: { tool: "approvals_ask", questionId: item!.id, userId: "ben" } },
    { actor: { type: "user", userId: "ben" }, details: { tool: "rows_update", questionId: item!.id, rowId: s.row.id } },
  ]);
});

test("a page asks only whom it names, for what it names, on a click, and never a person who can't make the change", async () => {
  const s = await setup();
  const ask = (input: Record<string, unknown>, clicked = true) => s.use("approvals_ask", { yes: s.set("Approved"), ...input }, s.pat, clicked);
  await expect(ask({ to: "ben" }, false)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.needsClick" } });
  await expect(ask({ to: s.owner.ownerId })).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.requestNotDeclared" } });
  // A change the power doesn't name, and one on a row of no table it names.
  await expect(ask({ to: "ben", yes: { call: "rows_delete", input: { ids: [s.row.id] } } })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "pages.requestNotAllowed" },
  });
  const other = await call(router.tables.create, { name: "Salaries" }, { context: s.owner });
  const salary = await call(router.rows.create, { tableId: other.id, values: { [other.fields[0]!.id]: "1" } }, { context: s.owner });
  await expect(ask({ to: "ben", yes: { call: "rows_update", input: { id: salary.id, values: {} } } })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  // A read-only person approves nothing.
  await expect(ask({ to: "rae" })).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "pages.requestReceiverGone" } });
  expect(await s.owner.db.select().from(questions).where(eq(questions.kind, "approval"))).toEqual([]);
});

test("a no makes the page's change for a no, or nothing; a yes the approver can't make is refused, and the request still waits", async () => {
  const s = await setup();
  await s.use("approvals_ask", { to: "ben", yes: s.set("Approved"), no: s.set("Declined") });
  const [first] = await s.inbox(s.ben);
  await s.answer(s.ben, first!.id, "deny");
  expect(await s.valueNow()).toBe("Declined");
  await s.use("approvals_ask", { to: "ben", yes: s.set("Approved") });
  const [second] = await s.inbox(s.ben);
  await s.answer(s.ben, second!.id, "deny");
  expect(await s.valueNow()).toBe("Declined");
  // Once the table is for managers only, Ben may no longer change it: his yes is refused, and he may still decline.
  await s.use("approvals_ask", { to: "ben", yes: s.set("Approved"), note: "Salary advance" });
  const [third] = await s.inbox(s.ben);
  await call(router.tables.setManagersOnly, { id: s.table, managersOnly: true }, { context: s.owner });
  // Its changes are no longer shown to him: only that he can't see them.
  expect(await s.inbox(s.ben)).toMatchObject([{ id: third!.id, yes: null, no: null, note: null, hidden: true }]);
  await expect(s.answer(s.ben, third!.id, "allow")).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.requestApproverCant" } });
  expect(await s.valueNow()).toBe("Declined");
  expect(await s.owner.db.select({ status: questions.status }).from(questions).where(eq(questions.id, third!.id))).toEqual([{ status: "pending" }]);
});

test("a new version withdraws the requests that wait, and the asker withdraws their own", async () => {
  const s = await setup();
  await s.use("approvals_ask", { to: "ben", yes: s.set("Approved") });
  const [waiting] = await s.inbox(s.ben);
  await s.owner.db.transaction((tx) =>
    addVersion(tx, s.owner.workspaceId, { pageId: s.id, version: 2, code: "<p>Two</p>", powers: s.powers, agentId: s.agent.id, approvedBy: s.owner.ownerId }),
  );
  expect(await s.inbox(s.ben)).toEqual([]);
  await expect(s.answer(s.ben, waiting!.id, "allow")).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await s.valueNow()).toBe("Asked");
  expect(await s.use("approvals_mine", {}, s.pat, false, 2)).toMatchObject([{ state: "withdrawn" }]);
  const [withdrawn] = await s.owner.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "page.requestWithdrawn"));
  expect(withdrawn).toEqual({ details: { questionId: waiting!.id, reason: "new_version" } });
  // Pat's own, from version 2: only Pat withdraws it.
  const asked = (await s.use("approvals_ask", { to: "ben", yes: s.set("Approved") }, s.pat, true, 2)) as { id: string };
  await expect(s.use("approvals_withdraw", { id: asked.id }, s.ben, true, 2)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await s.use("approvals_withdraw", { id: asked.id }, s.pat, true, 2);
  expect(await s.inbox(s.ben)).toEqual([]);
});

test("a person has at most a few requests waiting on a page", async () => {
  const s = await setup();
  for (let i = 0; i < OPEN_PER_PERSON; i++) await s.use("approvals_ask", { to: "ben", yes: s.set(`Approved ${i}`) });
  await expect(s.use("approvals_ask", { to: "ben", yes: s.set("One more") })).rejects.toMatchObject({
    code: "TOO_MANY_REQUESTS",
    data: { key: "pages.tooManyRequests" },
  });
  expect(await s.inbox(s.ben)).toHaveLength(OPEN_PER_PERSON);
});

test("a call its procedure refuses is refused as it would be, and so is a person who can't make the change, asked by one who can", async () => {
  const s = await setup();
  await expect(s.use("approvals_ask", { to: "ben", yes: { call: "rows_update", input: { values: {} } } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  // The owner may change a table only managers open; Ben may not, so he is never asked to.
  await call(router.tables.setManagersOnly, { id: s.table, managersOnly: true }, { context: s.owner });
  await expect(s.use("approvals_ask", { to: "ben", yes: s.set("Approved") }, s.owner)).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "pages.requestReceiverCant" },
  });
  expect(Powers.safeParse({ askApproval: { to: ["ben"], changes: {} } }).success).toBe(false);
});

test("a request answered stays in its addressee's history and the asker's, and is never passed on", async () => {
  const s = await setup();
  await s.use("approvals_ask", { to: "ben", yes: s.set("Approved") });
  const [item] = await s.inbox(s.ben);
  // It stays with the person the page named: nobody else is offered.
  await expect(call(router.questions.receivers, { questionId: item!.id }, { context: s.ben })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "questions.move.kind" },
  });
  await s.answer(s.ben, item!.id, "deny");
  expect(await s.inbox(s.ben)).toEqual([]);
  expect(await s.inbox(s.ben, "all")).toMatchObject([{ id: item!.id, status: "answered", answer: { kind: "permission", decision: "deny" } }]);
  expect(await s.use("approvals_mine", {}, s.pat, false)).toMatchObject([{ state: "declined" }]);
});

test("its addressee hears of a request by push, never who asked, the page, what it changes nor the note", async () => {
  const s = await setup();
  await call(
    router.push.subscribe,
    { endpoint: "https://push.example.com/ben", keys: { p256dh: "p256dh-key", auth: "auth-key" }, language: "en" },
    { context: s.ben },
  );
  // PGlite's clock ticks in milliseconds: a request asked in the subscription's millisecond would tie with it.
  await new Promise((resolve) => setTimeout(resolve, 3));
  await s.use("approvals_ask", { to: "ben", yes: s.set("Approved by the secret rule"), note: "Taxi, 12/22" });
  const sent: { endpoint: string; text: string }[] = [];
  const send = vi.fn<Send>(
    async (subscription, payload) => void sent.push({ endpoint: subscription.endpoint, text: (JSON.parse(payload) as { text: string }).text }),
  );
  const sender = new PushSender(s.owner.db, s.owner.engine, s.owner.secrets, { subject: "mailto:push@example.com", send, windowMs: 10_000, retryMs: 60_000 });
  onTestFinished(() => sender.stop());
  await sender.flush();
  const [item] = await s.inbox(s.ben);
  expect(sent).toEqual([{ endpoint: "https://push.example.com/ben", text: "A page asks for your approval." }]);
  for (const word of ["secret rule", "Taxi", "Expenses", item!.requesterName!]) expect(JSON.stringify(sent)).not.toContain(word);
});

test("a request deletes a few rows at most, so its approver reads each", async () => {
  const s = await setup(({ ben, table }) => ({ to: [ben], changes: { deleteRows: [table] } }));
  const ids = [s.row.id];
  for (let i = 0; i < DELETE_ROWS; i++)
    ids.push((await call(router.rows.create, { tableId: s.table, values: { [s.status]: `Row ${i}` } }, { context: s.owner })).id);
  await expect(s.use("approvals_ask", { to: "ben", yes: { call: "rows_delete", input: { ids } } })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "pages.requestTooManyRows" },
  });
  await s.use("approvals_ask", { to: "ben", yes: { call: "rows_delete", input: { ids: ids.slice(0, DELETE_ROWS) } } });
  expect(await s.inbox(s.ben)).toHaveLength(1);
});

test("a request waiting on someone who became read-only or left says nobody can answer it, and its asker withdraws it", async () => {
  const s = await setup();
  const asked = (await s.use("approvals_ask", { to: "ben", yes: s.set("Approved") })) as { id: string };
  expect(await s.use("approvals_mine", {}, s.pat, false)).toMatchObject([{ id: asked.id, state: "waiting" }]);
  await s.owner.db.update(workspaceMembers).set({ role: "reader" }).where(eq(workspaceMembers.userId, "ben"));
  expect(await s.use("approvals_mine", {}, s.pat, false)).toMatchObject([{ id: asked.id, state: "unanswerable" }]);
  await s.owner.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "ben"));
  expect(await s.use("approvals_mine", {}, s.pat, false)).toMatchObject([{ id: asked.id, state: "unanswerable" }]);
  await s.use("approvals_withdraw", { id: asked.id });
  expect(await s.use("approvals_mine", {}, s.pat, false)).toMatchObject([{ id: asked.id, state: "withdrawn" }]);
});

test("its addressee stops requests from a page: those waiting on them are withdrawn, it can't ask them again until they take them again", async () => {
  const s = await setup();
  const asked = (await s.use("approvals_ask", { to: "ben", yes: s.set("Approved") })) as { id: string };
  const [item] = await s.inbox(s.ben);
  // Only its addressee stops them.
  await expect(call(router.questions.stopPageRequests, { questionId: item!.id }, { context: s.pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await call(router.questions.stopPageRequests, { questionId: item!.id }, { context: s.ben })).toEqual({ pageId: s.id });
  expect(await s.inbox(s.ben)).toEqual([]);
  expect(await s.inbox(s.ben, "all")).toMatchObject([{ id: item!.id, status: "expired", stopped: true }]);
  expect(await s.use("approvals_mine", {}, s.pat, false)).toMatchObject([{ id: asked.id, state: "withdrawn" }]);
  await expect(s.use("approvals_ask", { to: "ben", yes: s.set("Again") })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "pages.requestStopped" },
  });
  const actions = await s.owner.db
    .select({ action: audit.action, details: audit.details })
    .from(audit)
    .where(and(eq(audit.resourceId, s.id), inArray(audit.action, ["page.requestWithdrawn", "page.requestsStopped", "page.requestsResumed"])));
  // Both are written in one transaction, at the same time: in either order.
  expect(actions).toHaveLength(2);
  expect(actions).toEqual(
    expect.arrayContaining([
      { action: "page.requestWithdrawn", details: { questionId: item!.id, reason: "stopped" } },
      { action: "page.requestsStopped", details: { questionId: item!.id } },
    ]),
  );
  // Stopping again changes nothing, and records nothing.
  await expect(call(router.questions.stopPageRequests, { questionId: item!.id }, { context: s.ben })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await s.owner.db.select().from(audit).where(eq(audit.action, "page.requestsStopped"))).toHaveLength(1);
  // Its card stays to take them again from, even once the history no longer reaches it (none kept here).
  const ben = { type: "user" as const, userId: "ben", workspaceId: s.owner.workspaceId };
  const kept = await requestsFor(s.owner.db, ben, inbox(s.owner.db, "ben", s.owner.workspaceId), "all", 0);
  expect(kept.map((r) => r.id)).toEqual([item!.id]);
  await call(router.questions.resumePageRequests, { pageId: s.id }, { context: s.ben });
  expect(await s.inbox(s.ben, "all")).toMatchObject([{ id: item!.id, stopped: false }]);
  await s.use("approvals_ask", { to: "ben", yes: s.set("Again") });
  expect(await s.inbox(s.ben)).toHaveLength(1);
});

/** A version 2 of the page asking `teams` (each made of these people) instead of persons; Cleo and Dan are members too. */
async function withTeams(s: Awaited<ReturnType<typeof setup>>, teams: Record<string, string[]>) {
  const [cleo, dan] = [await personContext(s.owner, "cleo", "member"), await personContext(s.owner, "dan", "member")];
  const ids: Record<string, string> = {};
  for (const [name, people] of Object.entries(teams)) ids[name] = (await call(router.workspace.createTeam, { name, people }, { context: s.owner })).id;
  const powers = { ...s.powers, askApproval: { to: Object.values(ids), changes: { changeRows: [s.table] } } };
  await s.owner.db.transaction((tx) =>
    addVersion(tx, s.owner.workspaceId, { pageId: s.id, version: 2, code: "<p>Two</p>", powers, agentId: s.agent.id, approvedBy: s.owner.ownerId }),
  );
  const ask = async (to: string) => (await s.use("approvals_ask", { to, yes: s.set("Approved") }, s.pat, true, 2)) as { id: string };
  const mine = async () => (await s.use("approvals_mine", {}, s.pat, false, 2)) as { state: string }[];
  return { cleo, dan, ids, ask, mine };
}

test("a page asks a team: each of its people who can answer gets it, the first answer settles it for all, none who left answers", async () => {
  const s = await setup();
  const t = await withTeams(s, { Finance: ["ben", "cleo", "dan", "rae"] });
  const asked = await t.ask(t.ids.Finance!);
  // Ben, Cleo and Dan, each with the team named; never Rae, who reads only.
  const [[forBen], [forCleo], [forDan]] = [await s.inbox(s.ben), await s.inbox(t.cleo), await s.inbox(t.dan)];
  expect(forBen).toMatchObject({ teamName: "Finance", yes: s.set("Approved") });
  expect(await s.owner.db.select().from(questions).where(eq(questions.addresseeId, "rae"))).toEqual([]);
  // One request to its asker, as the team.
  expect(await t.mine()).toMatchObject([{ id: asked.id, to: t.ids.Finance, toName: "Finance", state: "waiting" }]);
  // Dan out of the team: what waited on him is gone, and he answers nothing.
  await call(router.workspace.updateTeam, { id: t.ids.Finance!, remove: ["dan"] }, { context: s.owner });
  expect(await s.inbox(t.dan)).toEqual([]);
  await expect(s.answer(t.dan, forDan!.id, "allow")).rejects.toMatchObject({ code: "CONFLICT" });
  // Cleo approves: the change is made as her, and Ben's is settled by her answer, which says who gave it.
  await s.answer(t.cleo, forCleo!.id, "allow");
  expect(await s.valueNow()).toBe("Approved");
  expect(await s.inbox(s.ben)).toEqual([]);
  expect(await s.inbox(s.ben, "all")).toMatchObject([{ id: forBen!.id, status: "answered", answeredByName: expect.any(String) }]);
  expect(await s.inbox(t.cleo, "all")).toMatchObject([{ id: forCleo!.id, answeredByName: null }]);
  await expect(s.answer(s.ben, forBen!.id, "deny")).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await t.mine()).toMatchObject([{ id: asked.id, state: "approved", answeredAt: expect.any(Date) }]);
  const answered = await s.owner.db.select({ actor: audit.actor }).from(audit).where(eq(audit.action, "question.answered"));
  expect(answered).toEqual([{ actor: { type: "user", userId: "cleo" } }]);
});

test("a team nobody can answer for is refused; withdrawing, leaving it and deleting it close what waits on its people", async () => {
  const s = await setup();
  const t = await withTeams(s, { Finance: ["ben", "cleo"], Readers: ["rae"] });
  await expect(t.ask(t.ids.Readers!)).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "pages.requestTeamNobody" } });
  // Its asker's withdrawal closes every one of its questions.
  const first = await t.ask(t.ids.Finance!);
  await s.use("approvals_withdraw", { id: first.id }, s.pat, true, 2);
  expect([...(await s.inbox(s.ben)), ...(await s.inbox(t.cleo))]).toEqual([]);
  // Out of the team, whatever path took them out, Cleo answers nothing it asks.
  await t.ask(t.ids.Finance!);
  const [forCleo] = await s.inbox(t.cleo);
  await s.owner.db.delete(teamMembers).where(eq(teamMembers.userId, "cleo"));
  await expect(s.answer(t.cleo, forCleo!.id, "allow")).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.requestLeftTeam" } });
  // Deleting the team closes what still waits; asking it is refused.
  await call(router.workspace.deleteTeam, { id: t.ids.Finance! }, { context: s.owner });
  expect(await s.inbox(s.ben)).toEqual([]);
  expect((await t.mine()).map((r) => r.state)).toEqual(["withdrawn", "withdrawn"]);
  // Each question the deletion closed, Ben's and the one Cleo was left with, has its row, by whoever deleted the team.
  const left = await s.owner.db.select({ actor: audit.actor, details: audit.details }).from(audit).where(eq(audit.action, "page.requestWithdrawn"));
  const byLeaving = { actor: { type: "user", userId: s.owner.ownerId }, details: { questionId: expect.any(String), reason: "left_team" } };
  expect(left.filter((r) => (r.details as { reason?: string }).reason === "left_team")).toEqual([byLeaving, byLeaving]);
  await expect(t.ask(t.ids.Finance!)).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "pages.requestReceiverGone" } });
  expect(await s.valueNow()).toBe("Asked");
});
