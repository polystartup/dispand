import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { agents, harnesses, runs, takeDecisions, user } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { english } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { buildPage } from "./build.ts";
import type { Powers } from "./powers.ts";

// A table's work lists on a page: the lists the table's own Work list shows, from the same function, with the page's
// limits: no private trigger's, no state of a Job a page may not show, and only a table it names and its opener opens.

/** Leads (primitive, Priority a number), an agent with one place, a Take next trigger on it, a scheduler, and a page maker. */
async function setup() {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  await owner.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, harness.id));
  const agent = await call(router.agents.create, { name: "Researcher", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context: owner });
  const leads = await call(router.tables.create, { name: "Leads" }, { context: owner });
  const name = (await call(router.tables.get, { id: leads.id }, { context: owner })).fields[0]!;
  const priority = await call(router.fields.create, { tableId: leads.id, name: "Priority", type: "number" }, { context: owner });
  await call(router.tables.setPrimitive, { id: leads.id, primitive: true }, { context: owner });
  const create = (n: string, p: number) =>
    call(router.rows.create, { tableId: leads.id, values: { [name.id]: n, [priority.id]: p } as never }, { context: owner });
  const rows = [await create("Low", 1), await create("High", 3), await create("Mid", 2)];
  const trigger = (triggerName: string, access: "workspace" | "private" = "workspace") =>
    call(
      router.triggers.create,
      {
        agentId: agent.id,
        name: triggerName,
        instructions: "Research the lead.",
        access,
        config: { kind: "primitive", tableId: leads.id, operations: ["created", "updated"], take: { priorityFieldId: priority.id } },
      },
      { context: owner },
    );
  const research = await trigger("Research");
  const engine = new Engine(owner.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  const page = async (powers: Powers) =>
    (
      await owner.db.transaction((tx) =>
        buildPage(tx, { workspaceId: owner.workspaceId, title: "Team", code: "<p>Team</p>", powers, agentId: agent.id, approvedBy: owner.ownerId }),
      )
    ).id;
  const pat = await personContext(owner, "pat", "member");
  type Lists = {
    triggerId: string;
    triggerName: string;
    agentName: string;
    decision: Record<string, unknown> | null;
    waiting: unknown[];
    taken: unknown[];
    ended: unknown[];
  }[];
  const lists = (id: string, context: typeof owner, tableId = leads.id) =>
    call(router.pages.use, { id, version: 1, call: "work_list", input: { tableId } }, { context }) as Promise<Lists>;
  return { owner, pat, agent, leads, rows, trigger, research, page, lists, scheduler: new Scheduler(owner.db, engine) };
}

test("a page reads a table's work list as its own screen gives it: the order, what is taken, and why the rest wait, in the opener's words", async () => {
  const s = await setup();
  const [low, high, mid] = s.rows;
  const id = await s.page({ seeWorkLists: [s.leads.id] });
  const before = await s.lists(id, s.pat);
  expect(before).toEqual([
    {
      triggerId: s.research.id,
      triggerName: "Research",
      agentId: s.agent.id,
      agentName: "Researcher",
      decision: null,
      waiting: [high, mid, low].map((r, i) => ({ rowId: r!.id, position: i + 1, waitingSince: expect.any(Date) })),
      taken: [],
      ended: [],
    },
  ]);
  await s.scheduler.tick();
  await s.scheduler.tick();
  const [list] = await s.lists(id, s.pat);
  // The same lists, from the same function: what the table's Work list screen shows.
  const screen = await call(router.triggers.workList, { id: s.research.id }, { context: s.pat });
  if (!screen.on) throw new Error("not a list");
  expect(list!.waiting).toEqual(screen.waiting);
  expect(list!.taken).toEqual(screen.taken);
  expect(list!.taken).toEqual([{ rowId: high!.id, takenAt: expect.any(Date) }]);
  expect(list!.decision).toEqual({
    outcome: "full",
    reason: english("triggers.take.reason.full", { working: 1, places: 1 }),
    until: null,
    places: 1,
    working: 1,
    notGiven: false,
    decidedAt: expect.any(Date),
  });
  // In the opener's own language.
  await s.owner.db.update(user).set({ language: "fr" }).where(eq(user.id, "pat"));
  const [french] = await s.lists(id, s.pat);
  expect(french!.decision!.reason).toBe("En attente d’une place libre : l’agent en utilise 1 sur 1");
  // Never a value of a row, nor a Job's id.
  expect(JSON.stringify(french)).not.toMatch(/High|run_/);
});

test("never a private trigger's list, and a row's Job state only of a Job a page may show, even to a manager", async () => {
  const s = await setup();
  const id = await s.page({ seeWorkLists: "all" });
  await s.scheduler.tick();
  // Made after the pick, so it doesn't compete for its one place.
  await s.trigger("Mine", "private");
  expect((await s.lists(id, s.owner)).map((l) => l.triggerName)).toEqual(["Research"]);
  // A Job marked for managers: its row's state is the screen's to a manager, never a page's.
  await s.owner.db.update(runs).set({ managersOnly: true });
  const screen = await call(router.triggers.workList, { id: s.research.id }, { context: s.owner });
  expect(screen.on && screen.taken).toHaveLength(1);
  expect((await s.lists(id, s.owner))[0]!.taken).toEqual([]);
});

test("each reason as the screen picks it: a budget's without its date, an agent not given the table, and no counts on tags", async () => {
  const s = await setup();
  const id = await s.page({ seeWorkLists: [s.leads.id] });
  await s.scheduler.tick();
  const until = new Date("2027-01-01T00:00:00Z");
  const decided = async (outcome: "budget" | "full" | "refused" | "took") => {
    await s.owner.db.update(takeDecisions).set({ outcome, until: outcome === "budget" ? until : null });
    return (await s.lists(id, s.owner))[0]!.decision!;
  };
  expect(await decided("budget")).toMatchObject({ outcome: "budget", reason: english("triggers.take.reason.budgetNoEnd"), until });
  // Only managers open the table now, and All tables leaves such a table out: the agent wasn't given it.
  await call(router.tables.setManagersOnly, { id: s.leads.id, managersOnly: true }, { context: s.owner });
  expect(await decided("refused")).toMatchObject({ notGiven: true, reason: english("triggers.take.reason.notGiven") });
  await s.owner.db.update(agents).set({ modelRule: { v: 1 } as never });
  expect(await decided("full")).toMatchObject({ reason: english("triggers.take.reason.fullRule"), places: null, working: null });
  expect(await decided("took")).toMatchObject({ reason: english("triggers.take.reason.tookRule") });
});

test("only a table its power names and its opener opens; a Read-only person is refused it", async () => {
  const s = await setup();
  const other = await call(router.tables.create, { name: "Other" }, { context: s.owner });
  const id = await s.page({ seeWorkLists: [other.id], read: [s.leads.id] });
  await expect(s.lists(id, s.pat)).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "data.table.notFound" } });
  // A table with no Take next trigger has no list.
  expect(await s.lists(id, s.pat, other.id)).toEqual([]);
  const reader = await personContext(s.owner, "rae", "reader");
  await expect(s.lists(id, reader, other.id)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "workspace.readOnly" } });
  // A table only managers open: the page that names it is not found by a member, and a manager reads it; "all" never reaches it.
  const named = await s.page({ seeWorkLists: [s.leads.id] });
  const all = await s.page({ seeWorkLists: "all" });
  await call(router.tables.setManagersOnly, { id: s.leads.id, managersOnly: true }, { context: s.owner });
  await expect(s.lists(named, s.pat)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await s.lists(named, s.owner)).toHaveLength(1);
  await expect(s.lists(all, s.owner)).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "data.table.notFound" } });
});
