import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { organizations, spending, spendingCalls, subscriptionEnrollments, subscriptionLimits, subscriptionPlanCaps, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { periodOf } from "./periods.ts";
import type { SharePart, Shares } from "./usage.ts";

type Owner = Awaited<ReturnType<typeof ownerContext>>;
const DAY = "2026-12-10";
const NOW = new Date("2026-12-20T12:00:00Z");
const at = (context: Owner) => ({ ...context, now: () => NOW });
const RANGE = { from: "2026-12-01", to: "2026-12-31" };

/** A recorded call of the owner's workspace: `value` at list prices, `cost` toward budgets. */
let n = 0;
const call$ = (context: Owner, over: Partial<typeof spendingCalls.$inferInsert> & { value: number; cost?: number }) => {
  const { value, cost, ...rest } = over;
  return {
    id: `c_${++n}`,
    workspaceId: context.workspaceId,
    at: new Date(`${DAY}T12:00:00Z`),
    runId: "run_gone",
    stepRunId: "step_gone",
    model: "claude-sonnet-5-5",
    provider: "anthropic",
    inputTokens: 100,
    cacheReadTokens: 10,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 5,
    costMicros: cost ?? 0,
    valueMicros: value,
    ...rest,
  };
};
const personal = (userId: string, enrollmentId: string, value: number, over: Partial<typeof spendingCalls.$inferInsert> = {}) =>
  ({ personal: true, planLogin: true, userId, enrollmentId, value, ...over }) as const;

/** Lea and Max on two Claude subscriptions of the same provider, a runner's shared login, a key's calls, an unknown older call and a former member's. */
async function workspace() {
  const owner = await ownerContext();
  const lea = await personContext(owner, "lea", "member");
  const max = await personContext(owner, "max", "manager");
  await personContext(owner, "zoe", "member");
  const { runnerId } = await runnerWithClis(owner, "Shared");
  const { runnerId: other } = await runnerWithClis(owner, "Lea's laptop");
  const enroll = (id: string, userId: string, runner: string) =>
    owner.db
      .insert(subscriptionEnrollments)
      .values({ id, workspaceId: owner.workspaceId, runnerId: runner, userId, harness: "claude-code", identity: `sha256:${"a".repeat(64)}` });
  await enroll("enr_lea", "lea", other);
  await enroll("enr_max", "max", runnerId);
  await owner.db.insert(subscriptionLimits).values([
    {
      enrollmentId: "enr_lea",
      workspaceId: owner.workspaceId,
      userId: "lea",
      limits: { windows: [{ minutes: 300, usedPercent: 42 }], reached: false },
      reportedAt: NOW,
    },
    {
      enrollmentId: "enr_max",
      workspaceId: owner.workspaceId,
      userId: "max",
      limits: { windows: [{ minutes: 300, usedPercent: 99 }], reached: true },
      reportedAt: NOW,
    },
  ]);
  await owner.db.insert(spendingCalls).values([
    // Lea's first enrollment, replaced halfway, and her new one.
    call$(owner, personal("lea", "enr_lea_old", 1_000_000, { harnessId: "h_lea" })),
    call$(owner, personal("lea", "enr_lea", 2_000_000, { harnessId: "h_lea" })),
    call$(owner, personal("max", "enr_max", 3_000_000, { harnessId: "h_max" })),
    // Zoe's, who has left since.
    call$(owner, personal("zoe", "enr_zoe", 500_000)),
    // A runner's own plan login: nobody's, whoever set up what ran on it.
    call$(owner, { planLogin: true, value: 2_500_000, cost: 2_500_000 }),
    // A personal call whose person is gone: its enrollment is kept.
    call$(owner, { personal: true, planLogin: true, value: 1_000_000, enrollmentId: "enr_gone" }),
    call$(owner, { personal: true, planLogin: true, value: null as unknown as number }),
    // A key's call: in the workspace's usage, never in the subscription shares.
    call$(owner, { value: 7_000_000, cost: 7_000_000, provider: null }),
  ]);
  await owner.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "zoe"));
  return { owner, lea, max };
}

const parts = (s: Shares): SharePart[] => [...s.people, s.others, s.former, s.shared, s.unknown].filter((p): p is SharePart => !!p);
const sum = (ps: SharePart[], key: "valueMicros" | "calls" | "inputTokens" | "outputTokens") => ps.reduce((a, p) => a + p[key], 0);

test("subscription shares: the parts add up to the whole and their shares to 100%, shared and unknown included, a key's calls never in them", async () => {
  const { owner, lea, max } = await workspace();
  for (const context of [owner, max, lea]) {
    const s = await call(router.spending.shares, RANGE, { context: at(context) });
    // $10 of subscription value: Lea's $3, Max's $3, Zoe's $0.50, the shared $2.50, the unknown $1 (and one call with none).
    expect(s.total).toMatchObject({ valueMicros: 10_000_000, calls: 7, unvaluedCalls: 1, share: 1 });
    for (const key of ["valueMicros", "calls", "inputTokens", "outputTokens"] as const) expect(sum(parts(s), key)).toBe(s.total[key]);
    expect(parts(s).reduce((a, p) => a + p.share!, 0)).toBeCloseTo(1, 12);
    expect(s.shared).toMatchObject({ valueMicros: 2_500_000, share: 0.25 });
    expect(s.unknown).toMatchObject({ valueMicros: 1_000_000, calls: 2, unvaluedCalls: 1, share: 0.1 });
    for (const p of s.people) {
      expect(sum(p.enrollments, "valueMicros")).toBe(p.valueMicros);
      // The same denominator for an enrollment as for its person.
      for (const e of p.enrollments) expect(e.share).toBe(e.valueMicros / s.total.valueMicros);
    }
  }
});

test("subscription shares: a manager reads everyone by name, a member only themselves with the rest unnamed", async () => {
  const { owner, lea, max } = await workspace();
  for (const context of [owner, max]) {
    const s = await call(router.spending.shares, RANGE, { context: at(context) });
    expect(s.named).toBe(true);
    // Two people on the same provider stay apart; Lea's replaced enrollment keeps its calls.
    expect(s.people.map((p) => [p.userId, p.name, p.valueMicros, p.enrollments.map((e) => [e.enrollmentId, e.live, e.valueMicros])])).toEqual([
      [
        "lea",
        "lea",
        3_000_000,
        [
          ["enr_lea", true, 2_000_000],
          ["enr_lea_old", false, 1_000_000],
        ],
      ],
      ["max", "max", 3_000_000, [["enr_max", true, 3_000_000]]],
    ]);
    // Zoe left: her use stays, unnamed.
    expect(s.former).toMatchObject({ valueMicros: 500_000, share: 0.05 });
    expect(s.others).toBeNull();
  }
  const s = await call(router.spending.shares, RANGE, { context: at(lea) });
  expect(s.named).toBe(false);
  expect(s.people.map((p) => [p.userId, p.me, p.valueMicros])).toEqual([["lea", true, 3_000_000]]);
  expect(s.others).toMatchObject({ valueMicros: 3_500_000, share: 0.35 });
  expect(s.former).toBeNull();
  expect(JSON.stringify(s)).not.toMatch(/max|zoe|enr_max|enr_zoe/);
});

test("no subscription use with a value: every share is undefined, never 0", async () => {
  const owner = await ownerContext();
  await owner.db
    .insert(spendingCalls)
    .values([call$(owner, { value: 1_000, cost: 1_000 }), call$(owner, { personal: true, planLogin: true, value: null as unknown as number })]);
  const s = await call(router.spending.shares, RANGE, { context: at(owner) });
  expect(s.total).toMatchObject({ valueMicros: 0, calls: 1, share: null });
  expect(s.unknown).toMatchObject({ calls: 1, unvaluedCalls: 1, share: null });
  expect(s.shared.share).toBeNull();
});

test("my usage: my enrollments with their windows, a replaced one by its calls, and nobody else's, a manager's included", async () => {
  const { owner, lea, max } = await workspace();
  const mine = await call(router.spending.mine, RANGE, { context: at(lea) });
  expect(mine.enrollments).toEqual([
    expect.objectContaining({
      enrollmentId: "enr_lea",
      live: true,
      provider: "anthropic",
      runnerName: "Lea's laptop",
      limits: { windows: [{ minutes: 300, usedPercent: 42, reportedAt: NOW.toISOString() }], reached: false, reportedAt: NOW.toISOString() },
    }),
    expect.objectContaining({ enrollmentId: "enr_lea_old", live: false, runnerId: null, limits: null }),
  ]);
  expect(mine.rows.map((r) => [r.day, r.enrollmentId, r.valueMicros])).toEqual([
    [DAY, "enr_lea", 2_000_000],
    [DAY, "enr_lea_old", 1_000_000],
  ]);
  // A manager and the owner read their own only: never Lea's windows or calls.
  for (const context of [max, owner]) {
    const theirs = await call(router.spending.mine, RANGE, { context: at(context) });
    expect(JSON.stringify(theirs)).not.toMatch(/enr_lea|"usedPercent":42/);
  }
  expect((await call(router.spending.mine, RANGE, { context: at(owner) })).enrollments).toEqual([]);
});

test("my usage: an account's windows are the latest of its runners' reports, with my limits on them, and mine alone", async () => {
  const { owner, lea, max } = await workspace();
  const { db, workspaceId } = owner;
  const { runnerId } = await runnerWithClis(owner, "Lea's desktop");
  // `workspace` gives Lea's and Max's enrollments one digest: each person's account stays apart.
  const identity = `sha256:${"a".repeat(64)}`;
  await db.insert(subscriptionEnrollments).values({ id: "enr_desk", workspaceId, runnerId, userId: "lea", harness: "claude-code", identity });
  const later = new Date(NOW.getTime() + 60_000);
  // Kept from an earlier report than its row's.
  const opus = { minutes: 10080, model: "Opus", usedPercent: 3, resetsAt: NOW.getTime() + 86_400_000, reportedAt: "2026-12-20T08:00:00.000Z" };
  const weekly = { minutes: 10080, usedPercent: 7, resetsAt: NOW.getTime() + 86_400_000 };
  await db
    .insert(subscriptionLimits)
    .values({ enrollmentId: "enr_desk", workspaceId, userId: "lea", limits: { windows: [weekly, opus], reached: true }, reportedAt: later });
  const cap = (userId: string, caps: Record<string, number>) => ({ workspaceId, userId, harness: "claude-code" as const, caps });
  await db.insert(subscriptionPlanCaps).values([cap("lea", { "300": 80 }), cap("max", { "300": 33 })]);
  const read = async (context: Owner) => (await call(router.spending.mine, RANGE, { context: at(context) })).enrollments;
  // Each window says when it was reported itself.
  const windows = [{ ...weekly, reportedAt: later.toISOString() }, opus, { minutes: 300, usedPercent: 42, reportedAt: NOW.toISOString() }];
  const limits = { windows, reached: true, reportedAt: later.toISOString() };
  expect((await read(lea)).map((e) => [e.enrollmentId, e.limits, e.caps])).toEqual([
    ["enr_lea", limits, { "300": 80 }],
    ["enr_desk", limits, { "300": 80 }],
    ["enr_lea_old", null, {}],
  ]);
  expect((await read(max)).map((e) => [e.enrollmentId, e.limits?.windows, e.caps])).toEqual([
    ["enr_max", [{ minutes: 300, usedPercent: 99, reportedAt: NOW.toISOString() }], { "300": 33 }],
  ]);
  // The digest itself is never sent.
  expect(JSON.stringify(await read(lea))).not.toContain("sha256");
});

test("workspace usage: by day, harness, model and credential, its parts adding up, and no person in it", async () => {
  const { owner, lea } = await workspace();
  for (const context of [owner, lea]) {
    const u = await call(router.spending.usage, RANGE, { context: at(context) });
    const by = (credential: string) => u.rows.filter((r) => r.credential === credential).reduce((a, r) => a + r.valueMicros, 0);
    expect([by("personal"), by("shared"), by("unknown"), by("key")]).toEqual([6_500_000, 2_500_000, 1_000_000, 7_000_000]);
    expect(u.rows.reduce((a, r) => a + r.calls, 0)).toBe(8);
    // Cost toward budgets and list-price value stay apart: a personal call costs nothing.
    expect(u.rows.find((r) => r.credential === "personal")!.costMicros).toBe(0);
    expect(u.rows.reduce((a, r) => a + r.costMicros, 0)).toBe(9_500_000);
    // A provider that can't be told stays unattributed.
    expect(u.rows.find((r) => r.credential === "key")!.provider).toBeNull();
    expect(JSON.stringify(u)).not.toMatch(/"lea"|"max"|zoe|enr_/);
  }
  // A member reads people's own use without its harness, which is one runner's, so one person's.
  const member = await call(router.spending.usage, RANGE, { context: at(lea) });
  expect(member.rows.filter((r) => r.credential === "personal").map((r) => [r.harnessId, r.valueMicros, r.calls])).toEqual([[null, 6_500_000, 4]]);
  expect(JSON.stringify(member)).not.toMatch(/h_lea|h_max/);
  const manager = await call(router.spending.usage, RANGE, { context: at(owner) });
  expect(manager.rows.filter((r) => r.credential === "personal").map((r) => [r.harnessId, r.valueMicros])).toEqual([
    ["h_lea", 3_000_000],
    ["h_max", 3_000_000],
    [null, 500_000],
  ]);
});

test("the usage table and the subscription shares agree on the same dates, for a manager and a member", async () => {
  const { owner, lea, max } = await workspace();
  for (const context of [owner, max, lea]) {
    const u = await call(router.spending.usage, RANGE, { context: at(context) });
    const s = await call(router.spending.shares, RANGE, { context: at(context) });
    const of = (credentials: string[], key: "valueMicros" | "calls" | "inputTokens" | "outputTokens") =>
      u.rows.filter((r) => credentials.includes(r.credential)).reduce((a, r) => a + r[key], 0);
    for (const key of ["valueMicros", "calls", "inputTokens", "outputTokens"] as const) {
      // Every subscription call is in both; the runners' shared plans also count toward budgets, so they show in the table too.
      expect(of(["personal", "shared", "unknown"], key)).toBe(s.total[key]);
      expect(of(["shared"], key)).toBe(s.shared[key]);
      expect(of(["unknown"], key)).toBe(s.unknown[key]);
    }
  }
});

test("days are the budget time zone's, across a change of daylight saving time", async () => {
  const owner = await ownerContext();
  await call(router.spending.setTimeZone, { timeZone: "Europe/Paris" }, { context: owner });
  await owner.db.insert(spendingCalls).values([
    // 23:59 on 28 March in Paris (UTC+1), and midnight on the 29th.
    call$(owner, { value: 1, at: new Date("2026-03-28T22:59:00Z") }),
    call$(owner, { value: 2, at: new Date("2026-03-28T23:00:00Z") }),
    // 29 March has 23 hours: 21:30 UTC is 23:30 that day, and 22:30 UTC already 00:30 on the 30th (UTC+2).
    call$(owner, { value: 4, at: new Date("2026-03-29T21:30:00Z") }),
    call$(owner, { value: 8, at: new Date("2026-03-29T22:30:00Z") }),
  ]);
  const u = await call(router.spending.usage, { from: "2026-03-28", to: "2026-03-29" }, { context: { ...owner, now: () => new Date("2026-04-01T00:00:00Z") } });
  expect(u.timeZone).toBe("Europe/Paris");
  expect(u.rows.map((r) => [r.day, r.valueMicros])).toEqual([
    ["2026-03-28", 1],
    ["2026-03-29", 6],
  ]);
});

test("a day whose midnight repeats starts at its first one", async () => {
  const owner = await ownerContext();
  await call(router.spending.setTimeZone, { timeZone: "America/Havana" }, { context: owner });
  // Havana turns its clocks back at 1:00 to midnight on 1 November: 04:30 UTC is 00:30 that day, the first time.
  await owner.db
    .insert(spendingCalls)
    .values([call$(owner, { value: 1, at: new Date("2026-11-01T03:59:00Z") }), call$(owner, { value: 2, at: new Date("2026-11-01T04:30:00Z") })]);
  const context = { ...owner, now: () => new Date("2026-11-10T00:00:00Z") };
  const days = async (d: string) => (await call(router.spending.usage, { from: d, to: d }, { context })).rows.map((r) => [r.day, r.valueMicros]);
  expect(await days("2026-10-31")).toEqual([["2026-10-31", 1]]);
  expect(await days("2026-11-01")).toEqual([["2026-11-01", 2]]);
});

test("days before retention are unavailable, the day it cuts into included", async () => {
  const owner = await ownerContext();
  await owner.db.update(organizations).set({ auditRetentionDays: 10 }).where(eq(organizations.id, owner.organizationId));
  const u = await call(router.spending.usage, RANGE, { context: at(owner) });
  // Kept from 10 December 12:00 UTC: the 10th is partial, the 11th the first whole day.
  expect(u.keptFrom).toBe("2026-12-11");
});

test("a range is refused backwards or past its most days", async () => {
  const owner = await ownerContext();
  await expect(call(router.spending.usage, { from: "2026-12-02", to: "2026-12-01" }, { context: owner })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(call(router.spending.shares, { from: "2025-01-01", to: "2026-12-31" }, { context: owner })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(call(router.spending.mine, { from: "not a day", to: "2026-12-31" }, { context: owner })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("every read is refused to someone outside the workspace", async () => {
  const { owner } = await workspace();
  const outsider = await personContext(owner, "out", "member");
  await owner.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "out"));
  for (const [procedure, input] of [
    [router.spending.mine, RANGE],
    [router.spending.usage, RANGE],
    [router.spending.shares, RANGE],
    [router.spending.periodTotals, { scope: "workspace" }],
  ] as const)
    await expect(call(procedure as never, input as never, { context: at(outsider) })).rejects.toMatchObject({
      code: expect.stringMatching(/FORBIDDEN|NOT_FOUND|UNAUTHORIZED/),
    });
});

test("period totals: a subject's current day and month as its budget counts them, the workspace's month alone", async () => {
  const owner = await ownerContext();
  const zone = "UTC";
  const day = await periodOf(owner.db, "day", zone, NOW);
  const month = await periodOf(owner.db, "month", zone, NOW);
  const row = (id: string, over: Omit<typeof spending.$inferInsert, "id" | "workspaceId">) => ({ id, workspaceId: owner.workspaceId, ...over });
  await owner.db.insert(spending).values([
    row("s_ws", { scope: "workspace", periodStart: month.start, periodEnd: month.end, settledMicros: 9_000 }),
    row("s_day", { scope: "agent", agentId: "a_1", period: "day", periodStart: day.start, periodEnd: day.end, settledMicros: 1_000 }),
    row("s_month", { scope: "agent", agentId: "a_1", period: "month", periodStart: month.start, periodEnd: month.end, settledMicros: 5_000 }),
    // Another agent's, and a past day's: never this one's.
    row("s_other", { scope: "agent", agentId: "a_2", period: "day", periodStart: day.start, periodEnd: day.end, settledMicros: 7_000 }),
  ]);
  const context = at(owner);
  expect(await call(router.spending.periodTotals, { scope: "agent", agentId: "a_1" }, { context })).toEqual({
    day: { period: "day", start: day.start, end: day.end, settledMicros: 1_000 },
    month: { period: "month", start: month.start, end: month.end, settledMicros: 5_000 },
  });
  expect(await call(router.spending.periodTotals, { scope: "workspace" }, { context })).toEqual({
    day: null,
    month: { period: "month", start: month.start, end: month.end, settledMicros: 9_000 },
  });
  expect((await call(router.spending.periodTotals, { scope: "trigger", triggerId: "t_none" }, { context })).month.settledMicros).toBe(0);
});
