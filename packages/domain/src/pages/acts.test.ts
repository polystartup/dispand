import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agentTables, audit, pages, pageVersions, runLimits, runs, tables, triggers } from "../db/schema.ts";
import { settled, waitingSessions } from "../db/test-support.ts";
import { router } from "../rpc/router.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { failingAudit, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { buildPage } from "./build.ts";
import type { Powers } from "./powers.ts";
import { addVersion, holdPage } from "./versions.ts";

// What a page does in Dispand itself: as the person who has it open, with no more than a member's reach.

async function setup() {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Order drafter", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  const page = async (powers: Powers) =>
    (
      await owner.db.transaction((tx) =>
        buildPage(tx, { workspaceId: owner.workspaceId, title: "Panel", code: "<p>Panel</p>", powers, agentId: agent.id, approvedBy: owner.ownerId }),
      )
    ).id;
  const [pat, mia, rae] = [
    await personContext(owner, "pat", "member"),
    await personContext(owner, "mia", "manager"),
    await personContext(owner, "rae", "reader"),
  ];
  const job = (id: string, ownerId: string, more: Partial<typeof runs.$inferInsert> = {}) =>
    owner.db.insert(runs).values({ id, workspaceId: owner.workspaceId, ownerId, agentId: agent.id, source: "agent", version: 1, status: "running", ...more });
  const stop = (id: string, context: typeof owner, runId: string) =>
    call(router.pages.use, { id, version: 1, call: "jobs_stop", input: { runId }, clicked: true }, { context });
  const status = async (id: string) => (await owner.db.select({ status: runs.status }).from(runs).where(eq(runs.id, id)))[0]?.status;
  const button = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Draft", instructions: "Draft the order.", config: { kind: "manual", placement: "button" } },
    { context: owner },
  );
  const press = async (as: typeof owner) => (await call(router.jobs.start, { triggerId: button.id }, { context: as })).runId;
  return { owner, agent, button, page, pat, mia, rae, job, stop, status, press };
}

test("a page stops a Job its person started, and leaves a page.used row with it", async () => {
  const s = await setup();
  const mine = await s.press(s.pat);
  const id = await s.page({ seeJobs: true, stopJobs: true });
  // The list says which are theirs to stop.
  const listed = (await call(router.pages.use, { id, version: 1, call: "jobs_list", input: {} }, { context: s.pat })) as { id: string; mine: boolean }[];
  expect(listed.map((j) => [j.id, j.mine])).toEqual([[mine, true]]);
  const others = (await call(router.pages.use, { id, version: 1, call: "jobs_list", input: {} }, { context: s.mia })) as { mine: boolean }[];
  expect(others.map((j) => j.mine)).toEqual([false]);
  // One whose person was deleted is nobody's: listed, never null.
  await s.job("run_orphan", null as never, { cause: { kind: "user", depth: 0 } });
  const all = (await call(router.pages.use, { id, version: 1, call: "jobs_list", input: {} }, { context: s.pat })) as { id: string; mine: boolean }[];
  expect(all.find((j) => j.id === "run_orphan")?.mine).toBe(false);
  expect(await s.stop(id, s.pat, mine)).toEqual({ id: mine });
  expect(await s.status(mine)).toBe("failed");
  const rows = await s.owner.db
    .select({ result: audit.result, jobId: audit.jobId })
    .from(audit)
    .where(and(eq(audit.action, "page.used"), eq(audit.resourceId, id)));
  expect(rows).toEqual([{ result: "ok", jobId: mine }]);
});

test("a page stops no Job of another person, a conversation's, one marked for managers or one holding a limit, even for a manager", async () => {
  const s = await setup();
  // Each started by hand, so that only what the test names keeps the page from stopping it.
  const byHand = { cause: { kind: "user" as const, depth: 0 } };
  await s.job("run_pats", "pat", byHand);
  await s.job("run_chat", "mia", { ...byHand, conversationId: "run_chat" });
  await s.job("run_marked", "mia", { ...byHand, managersOnly: true });
  // One that used an item not every member may open (here one since deleted): no page shows it, its own person's included.
  await s.job("run_limited", "mia", byHand);
  await s.owner.db.insert(runLimits).values({ runId: "run_limited", itemType: "agent", itemId: "agent_gone" });
  // One a manager ran again for Pat: his, but not started by him.
  await s.job("run_rerun", "pat", { ...byHand, trigger: { type: "manual", byOther: true } as never });
  await expect(s.stop(await s.page({ stopJobs: true }), s.pat, "run_rerun")).rejects.toMatchObject({ code: "NOT_FOUND" });
  // One that runs for Mia, as a schedule's Job runs for its trigger's person, but that she didn't start herself.
  await s.job("run_scheduled", "mia", { cause: { kind: "schedule", scheduledFor: "2026-03-01T10:00:00Z", depth: 0 } });
  const id = await s.page({ stopJobs: true });
  for (const runId of ["run_pats", "run_chat", "run_marked", "run_limited", "run_scheduled", "run_none"])
    await expect(s.stop(id, s.mia, runId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  for (const runId of ["run_pats", "run_chat", "run_marked", "run_limited", "run_scheduled"]) expect(await s.status(runId)).toBe("running");
  // Each refusal leaves its row, naming no Job.
  const refused = await s.owner.db
    .select({ jobId: audit.jobId })
    .from(audit)
    .where(and(eq(audit.action, "page.used"), eq(audit.result, "refused")));
  expect(refused).toEqual(Array(7).fill({ jobId: null }));
  expect(await s.status("run_rerun")).toBe("running");
  // The scheduled one Mia ran again herself, and one she started with Try, both keeping the trigger's cause: hers.
  const schedule = { kind: "schedule" as const, scheduledFor: "2026-03-01T10:00:00Z", depth: 0 };
  await s.job("run_again", "mia", { cause: schedule, rerunOf: "run_scheduled" });
  await s.job("run_tried", "mia", { cause: schedule, trigger: { type: "schedule", trial: true } as never });
  const listing = await s.page({ seeJobs: true });
  const listed = (await call(router.pages.use, { id: listing, version: 1, call: "jobs_list", input: {} }, { context: s.mia })) as {
    id: string;
    mine: boolean;
  }[];
  expect(
    listed
      .filter((j) => j.mine)
      .map((j) => j.id)
      .sort(),
  ).toEqual(["run_again", "run_tried"]);
});

test("a stop the app didn't say was clicked in the page is refused, as from an app that doesn't check", async () => {
  const s = await setup();
  const mine = await s.press(s.pat);
  const id = await s.page({ stopJobs: true });
  await expect(call(router.pages.use, { id, version: 1, call: "jobs_stop", input: { runId: mine } }, { context: s.pat })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "pages.needsClick" },
  });
  expect(await s.status(mine)).toBe("running");
});

test("a reader is refused the stop, and a page that doesn't declare it stops nothing", async () => {
  const s = await setup();
  await s.job("run_raes", "rae");
  await s.job("run_pats", "pat");
  await expect(s.stop(await s.page({ stopJobs: true }), s.rae, "run_raes")).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "workspace.readOnly" } });
  await expect(s.stop(await s.page({ seeJobs: true }), s.pat, "run_pats")).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.notAllowed" } });
  await expect(s.stop(await s.page({ stopJobs: true }), s.pat, 12 as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect([await s.status("run_raes"), await s.status("run_pats")]).toEqual(["running", "running"]);
});

test("a stop whose Audit row can't be written isn't made", async () => {
  const s = await setup();
  const mine = await s.press(s.pat);
  const id = await s.page({ stopJobs: true });
  const failing = failingAudit(s.owner.db, "page.used");
  onTestFinished(() => failing.mockRestore());
  await expect(s.stop(id, s.pat, mine)).rejects.toThrow("page.used not written");
  expect(await s.status(mine)).toBe("running");
});

test("a stop is refused once the page version that allowed it is replaced or deleted before it is made", async () => {
  const s = await setup();
  const mine = await s.press(s.pat);
  const { db } = s.owner;
  const transaction = db.transaction.bind(db);
  // What a teammate does between the page's check and the stop's transaction.
  const meanwhile = (change: (id: string) => Promise<unknown>, id: string) => {
    const spy = vi.spyOn(db, "transaction").mockImplementationOnce(async (...args) => {
      await change(id);
      return transaction(...args);
    });
    onTestFinished(() => spy.mockRestore());
  };
  const replaced = await s.page({ stopJobs: true });
  meanwhile(async (id) => {
    const [first] = await db.select().from(pageVersions).where(eq(pageVersions.pageId, id));
    await db.insert(pageVersions).values({ ...first!, version: 2, powers: {} });
  }, replaced);
  await expect(s.stop(replaced, s.pat, mine)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.newVersion" } });
  const deleted = await s.page({ stopJobs: true });
  meanwhile((id) => db.delete(pages).where(eq(pages.id, id)), deleted);
  await expect(s.stop(deleted, s.pat, mine)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await s.status(mine)).toBe("running");
});

// PGlite's one connection never waits on another.
test.skipIf(!onPostgres)("a stop waiting on a page being replaced is refused once the replacement takes its power away", async () => {
  const s = await setup();
  const mine = await s.press(s.pat);
  const { db } = s.owner;
  const id = await s.page({ stopJobs: true });
  const [first] = await db.select().from(pageVersions).where(eq(pageVersions.pageId, id));
  let held!: () => void;
  let release!: () => void;
  const holding = new Promise<void>((r) => (held = r));
  const released = new Promise<void>((r) => (release = r));
  const replacing = db.transaction(async (tx) => {
    await holdPage(tx, s.owner.workspaceId, id);
    held();
    await released;
    await addVersion(tx, s.owner.workspaceId, { ...first!, version: 2, powers: {}, approvedBy: s.owner.ownerId });
  });
  await holding;
  const stopping = settled(s.stop(id, s.pat, mine));
  // The stop passed the page's check and waits for its row.
  await vi.waitFor(async () => expect(await waitingSessions(db)).toBe(1));
  release();
  await replacing;
  expect(await stopping).toMatchObject({ code: "CONFLICT", data: { key: "pages.newVersion" } });
  expect(await s.status(mine)).toBe("running");
});

test("a page turns on and off, on a click, the workspace triggers it names, never a private one, and leaves a page.used row", async () => {
  const s = await setup();
  const other = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Recount", instructions: "Count again.", config: { kind: "manual", placement: "button" } },
    { context: s.owner },
  );
  const own = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Mine", instructions: "Mine.", config: { kind: "manual", placement: "button" }, access: "private" },
    { context: s.pat },
  );
  const use = (id: string, as: typeof s.owner, name: string, input: Record<string, unknown>) =>
    call(router.pages.use, { id, version: 1, call: name, input, clicked: true }, { context: as });
  const enabled = async (id: string) => (await s.owner.db.select({ on: triggers.enabled }).from(triggers).where(eq(triggers.id, id)))[0]?.on;
  const byId = await s.page({ switchTriggers: { triggers: [s.button.id] } });
  expect(await use(byId, s.pat, "triggers_status", {})).toEqual([
    { id: s.button.id, name: "Draft", agentId: s.agent.id, agentName: "Order drafter", kind: "manual", enabled: true },
  ]);
  expect(await use(byId, s.pat, "triggers_switch", { triggerId: s.button.id, enabled: false })).toEqual({ id: s.button.id });
  expect(await enabled(s.button.id)).toBe(false);
  // One it doesn't name, one that is someone's own: refused, as they were.
  await expect(use(byId, s.pat, "triggers_switch", { triggerId: other.id, enabled: false })).rejects.toMatchObject({ code: "FORBIDDEN" });
  const byAgent = await s.page({ switchTriggers: { agents: [s.agent.id] } });
  expect(((await use(byAgent, s.pat, "triggers_status", {})) as { name: string }[]).map((t) => t.name)).toEqual(["Draft", "Recount"]);
  await expect(use(byAgent, s.pat, "triggers_switch", { triggerId: own.id, enabled: false })).rejects.toMatchObject({ code: "FORBIDDEN" });
  // Already on: nothing is saved, nor written.
  expect(await use(byAgent, s.mia, "triggers_switch", { triggerId: other.id, enabled: true })).toEqual({ id: other.id });
  expect(await use(byAgent, s.mia, "triggers_switch", { triggerId: other.id, enabled: false })).toEqual({ id: other.id });
  expect([await enabled(other.id), await enabled(own.id)]).toEqual([false, true]);
  const rows = await s.owner.db
    .select({ result: audit.result, details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "page.used"), eq(audit.result, "ok")));
  expect(rows.map((r) => r.details)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ triggerId: s.button.id, status: "off" }),
      expect.objectContaining({ triggerId: other.id, status: "off" }),
    ]),
  );
  expect(rows).toHaveLength(2);
  // One on hold, whose missed run turning it off would lose, and one whose owner left, which the click would take over: as they are.
  await s.owner.db.update(triggers).set({ heldAt: new Date() }).where(eq(triggers.id, s.button.id));
  await expect(use(byId, s.pat, "triggers_switch", { triggerId: s.button.id, enabled: true })).rejects.toMatchObject({ data: { key: "pages.triggerHeld" } });
  await s.owner.db.update(triggers).set({ heldAt: null, ownerId: null }).where(eq(triggers.id, s.button.id));
  await expect(use(byId, s.pat, "triggers_switch", { triggerId: s.button.id, enabled: true })).rejects.toMatchObject({
    data: { key: "pages.triggerOwnerGone" },
  });
  expect(await enabled(s.button.id)).toBe(false);
  // One whose agent names a table only managers open stays as it is, even on a manager's click: a page reaches what a member does.
  const { id: salaries } = await call(router.tables.create, { name: "Salaries" }, { context: s.owner });
  await s.owner.db.update(tables).set({ managersOnly: true }).where(eq(tables.id, salaries));
  await s.owner.db.insert(agentTables).values({ agentId: s.agent.id, tableId: salaries });
  await expect(use(byAgent, s.mia, "triggers_switch", { triggerId: other.id, enabled: true })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "pages.notAllowed" },
  });
  expect(await enabled(other.id)).toBe(false);
  // A reader is told so, and the list needs no click.
  await expect(use(byId, s.rae, "triggers_status", {})).rejects.toMatchObject({ data: { key: "workspace.readOnly" } });
  await expect(
    call(router.pages.use, { id: byId, version: 1, call: "triggers_switch", input: { triggerId: s.button.id, enabled: true } }, { context: s.pat }),
  ).rejects.toMatchObject({
    data: { key: "pages.needsClick" },
  });
});

test("a page with manager rights stops anyone's Job, one marked for managers too, only for an opener who manages the workspace", async () => {
  const s = await setup();
  // Real Jobs, so that the engine can stop them; one marked for managers afterwards.
  const pats = await s.press(s.pat);
  const marked = await s.press(s.pat);
  await s.owner.db.update(runs).set({ managersOnly: true }).where(eq(runs.id, marked));
  await s.job("run_chat", "pat", { cause: { kind: "user", depth: 0 }, conversationId: "run_chat" });
  const id = await s.page({ stopAnyJobs: true });
  const stopAny = (context: typeof s.owner, runId: string) =>
    call(router.pages.use, { id, version: 1, call: "jobs_stop_any", input: { runId }, clicked: true }, { context });
  // A member opening it: its manager parts are refused, whatever the Job.
  await expect(stopAny(s.pat, pats)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.managersOnly" } });
  expect(await stopAny(s.mia, pats)).toEqual({ id: pats });
  expect(await stopAny(s.mia, marked)).toEqual({ id: marked });
  // Never a conversation's, a private agent's or trigger's included.
  await expect(stopAny(s.mia, "run_chat")).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect([await s.status(pats), await s.status(marked), await s.status("run_chat")]).toEqual(["failed", "failed", "running"]);
});
