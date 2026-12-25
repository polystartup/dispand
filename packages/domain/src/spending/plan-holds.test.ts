import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, runners, subscriptionEnrollments, subscriptionLimits, subscriptionPlanCaps, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { enrollmentHolds, planHolds, windowKey } from "./plan-holds.ts";

const NOW = new Date("2026-12-20T12:00:00Z");
const HOUR = 3_600_000;
const ahead = NOW.getTime() + HOUR;
const five = (usedPercent: number, resetsAt?: number) => ({ minutes: 300, usedPercent, ...(resetsAt === undefined ? {} : { resetsAt }) });
const held = (key: string, cap: number, usedPercent: number, resetsAt: number) => ({ key, cap, usedPercent, resetsAt });
const NONE = { windows: [], until: null };

test("a window's key is its length, and its model for one model's own", () => {
  expect(windowKey({ minutes: 300 })).toBe("300");
  expect(windowKey({ minutes: 10080, model: "Opus" })).toBe("10080:Opus");
});

test("a window holds at its share and past it, never below", () => {
  expect(planHolds([five(79.9, ahead)], { "300": 80 }, NOW)).toEqual(NONE);
  for (const used of [80, 100]) expect(planHolds([five(used, ahead)], { "300": 80 }, NOW)).toEqual({ windows: [held("300", 80, used, ahead)], until: ahead });
});

test("a window without a limit, or without a report, holds nothing", () => {
  expect(planHolds([five(100, ahead)], {}, NOW)).toEqual(NONE);
  expect(planHolds([five(100, ahead)], { "10080": 1 }, NOW)).toEqual(NONE);
  expect(planHolds([], { "300": 1 }, NOW)).toEqual(NONE);
});

test("a window whose reset has passed, or that says none, never holds", () => {
  expect(planHolds([five(100, NOW.getTime())], { "300": 1 }, NOW)).toEqual(NONE);
  expect(planHolds([five(100, NOW.getTime() + 1)], { "300": 1 }, NOW).windows).toHaveLength(1);
  expect(planHolds([five(100)], { "300": 1 }, NOW)).toEqual(NONE);
});

test("a model's own window has its own limit, and the hold lasts until the latest reset", () => {
  const later = ahead + 24 * HOUR;
  const last = later + HOUR;
  const windows = [five(50, ahead), { minutes: 10080, usedPercent: 60, resetsAt: later }, { minutes: 10080, model: "Opus", usedPercent: 90, resetsAt: last }];
  expect(planHolds(windows, { "300": 50, "10080": 60, "10080:Opus": 95 }, NOW)).toEqual({
    windows: [held("300", 50, 50, ahead), held("10080", 60, 60, later)],
    until: later,
  });
  expect(planHolds(windows, { "10080:Opus": 90 }, NOW)).toEqual({ windows: [held("10080:Opus", 90, 90, last)], until: last });
});

/** Lea's account A on two runners and account B on a third, and Max's on a fourth, all of one workspace. */
async function accounts() {
  const owner = await ownerContext();
  const lea = await personContext(owner, "lea", "member");
  const max = await personContext(owner, "max", "manager");
  const { db, workspaceId } = owner;
  const enroll = async (id: string, userId: string, identity: string) => {
    const { runnerId } = await runnerWithClis(owner, id);
    await db.insert(subscriptionEnrollments).values({ id, workspaceId, runnerId, userId, harness: "claude-code", identity });
    return runnerId;
  };
  const laptop = await enroll("enr_a1", "lea", "sha256:a");
  await enroll("enr_a2", "lea", "sha256:a");
  await enroll("enr_b", "lea", "sha256:b");
  // The same digest under another person: still theirs, not Lea's.
  await enroll("enr_max", "max", "sha256:a");
  const report = (enrollmentId: string, userId: string, minutesAgo: number, ...windows: (typeof subscriptionLimits.$inferInsert)["limits"]["windows"]) =>
    db
      .insert(subscriptionLimits)
      .values({ enrollmentId, workspaceId, userId, limits: { windows, reached: false }, reportedAt: new Date(NOW.getTime() - minutesAgo * 60_000) });
  const cap = (userId: string, caps: Record<string, number>) => db.insert(subscriptionPlanCaps).values({ workspaceId, userId, harness: "claude-code", caps });
  return { owner, lea, max, db, laptop, report, cap };
}

test("two runners of one account share each window's latest report, under their person's limit", async () => {
  const { db, laptop, report, cap } = await accounts();
  await report("enr_a1", "lea", 5, five(85, ahead), { minutes: 10080, usedPercent: 10, resetsAt: ahead });
  await report("enr_a2", "lea", 60, five(20, ahead), { minutes: 10080, model: "Opus", usedPercent: 70, resetsAt: ahead });
  await cap("lea", { "300": 80, "10080:Opus": 70 });
  const both = { windows: [held("300", 80, 85, ahead), held("10080:Opus", 70, 70, ahead)], until: ahead };
  for (const id of ["enr_a1", "enr_a2"]) expect(await enrollmentHolds(db, id, NOW)).toEqual(both);
  // Only live enrollments count: with that runner revoked, its report goes.
  await db.update(runners).set({ revokedAt: NOW, tokenHash: null }).where(eq(runners.id, laptop));
  expect((await enrollmentHolds(db, "enr_a2", NOW)).windows.map((w) => w.key)).toEqual(["10080:Opus"]);
});

test("a window kept from an earlier report counts from that report, not from its row's latest", async () => {
  const { db, report, cap } = await accounts();
  const weekly = (usedPercent: number, minutesAgo?: number) => ({
    minutes: 10080,
    usedPercent,
    resetsAt: ahead,
    ...(minutesAgo === undefined ? {} : { reportedAt: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString() }),
  });
  await report("enr_a1", "lea", 1, five(10, ahead), weekly(40, 90));
  await report("enr_a2", "lea", 30, weekly(75));
  await cap("lea", { "10080": 70 });
  expect(await enrollmentHolds(db, "enr_a1", NOW)).toEqual({ windows: [held("10080", 70, 75, ahead)], until: ahead });
});

test("two accounts of one person share the limit, never their windows, and another person's limit never applies", async () => {
  const { db, report, cap } = await accounts();
  await report("enr_a1", "lea", 5, five(20, ahead));
  await report("enr_b", "lea", 1, five(95, ahead));
  await report("enr_max", "max", 1, five(99, ahead));
  await cap("max", { "300": 10 });
  for (const id of ["enr_a1", "enr_b"]) expect(await enrollmentHolds(db, id, NOW)).toEqual(NONE);
  await cap("lea", { "300": 90 });
  expect(await enrollmentHolds(db, "enr_a1", NOW)).toEqual(NONE);
  expect((await enrollmentHolds(db, "enr_b", NOW)).windows).toEqual([held("300", 90, 95, ahead)]);
  expect((await enrollmentHolds(db, "enr_max", NOW)).windows).toEqual([held("300", 10, 99, ahead)]);
});

test("an enrollment that ended, or whose person lost access, holds nothing", async () => {
  const { owner, db, report, cap } = await accounts();
  await report("enr_a1", "lea", 5, five(99, ahead));
  await cap("lea", { "300": 50 });
  expect((await enrollmentHolds(db, "enr_a1", NOW)).windows).toHaveLength(1);
  expect(await enrollmentHolds(db, "enr_gone", NOW)).toEqual(NONE);
  await db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, owner.workspaceId), eq(workspaceMembers.userId, "lea")));
  expect(await enrollmentHolds(db, "enr_a1", NOW)).toEqual(NONE);
});

const capsOf = (db: Awaited<ReturnType<typeof accounts>>["db"]) =>
  db
    .select({ userId: subscriptionPlanCaps.userId, harness: subscriptionPlanCaps.harness, caps: subscriptionPlanCaps.caps })
    .from(subscriptionPlanCaps)
    .orderBy(subscriptionPlanCaps.userId, subscriptionPlanCaps.harness);

test("a subscriber sets one limit per window for their CLI, from any of its enrollments, and removes it with null", async () => {
  const { db, lea } = await accounts();
  const set = (enrollmentId: string, window: string, percent: number | null) =>
    call(router.spending.setPlanLimit, { enrollmentId, window, percent }, { context: lea });
  await set("enr_a1", "300", 80);
  // From another runner, and from another sign-in: the same limit.
  await set("enr_a2", "10080:Opus", 60);
  await set("enr_b", "300", 70);
  expect(await capsOf(db)).toEqual([{ userId: "lea", harness: "claude-code", caps: { "300": 70, "10080:Opus": 60 } }]);
  await set("enr_a1", "300", null);
  expect(await capsOf(db)).toEqual([{ userId: "lea", harness: "claude-code", caps: { "10080:Opus": 60 } }]);
});

test("a limit set before a new sign-in still holds after it, for that CLI alone", async () => {
  const { owner, db, lea, laptop, report } = await accounts();
  await call(router.spending.setPlanLimit, { enrollmentId: "enr_a1", window: "300", percent: 80 }, { context: lea });
  await db.delete(subscriptionEnrollments).where(eq(subscriptionEnrollments.userId, "lea"));
  const again = (id: string, identity: string, harness: "claude-code" | "codex") =>
    db.insert(subscriptionEnrollments).values({ id, workspaceId: owner.workspaceId, runnerId: laptop, userId: "lea", harness, identity });
  await again("enr_again", "sha256:new", "claude-code");
  await again("enr_codex", "sha256:new", "codex");
  for (const id of ["enr_again", "enr_codex"]) await report(id, "lea", 1, five(85, ahead));
  expect(await enrollmentHolds(db, "enr_again", NOW)).toEqual({ windows: [held("300", 80, 85, ahead)], until: ahead });
  expect(await enrollmentHolds(db, "enr_codex", NOW)).toEqual(NONE);
  const mine = await call(router.spending.mine, { from: "2026-12-01", to: "2026-12-31" }, { context: lea });
  expect(mine.enrollments.map((e) => [e.enrollmentId, e.caps])).toEqual([
    ["enr_again", { "300": 80 }],
    ["enr_codex", {}],
  ]);
});

test("a limit is refused with one same error to anyone but the live enrollment's subscriber, and changes nothing", async () => {
  const { owner, db, lea, max, laptop } = await accounts();
  const set = (context: typeof owner, enrollmentId: string) =>
    call(router.spending.setPlanLimit, { enrollmentId, window: "300", percent: 50 }, { context }).then(
      () => "ok",
      (e: { code: string; message: string }) => `${e.code} ${e.message}`,
    );
  const unknown = await set(lea, "enr_nobody");
  expect(unknown).toMatch(/^NOT_FOUND /);
  const zoe = await personContext(owner, "zoe", "member");
  for (const context of [zoe, max, owner]) expect(await set(context, "enr_a1")).toBe(unknown);
  // Its runner revoked, then the enrollment removed.
  await db.update(runners).set({ revokedAt: NOW, tokenHash: null }).where(eq(runners.id, laptop));
  expect(await set(lea, "enr_a1")).toBe(unknown);
  await call(router.runners.endSubscription, { enrollmentId: "enr_a2" }, { context: lea });
  expect(await set(lea, "enr_a2")).toBe(unknown);
  // A Job never sets one, the subscriber's own included.
  expect(await set({ ...owner, job: await jobIdentity(owner) } as typeof owner, "enr_a1")).toMatch(/^FORBIDDEN /);
  expect(await capsOf(db)).toEqual([]);
  expect(await db.select().from(audit).where(eq(audit.action, "budget.set"))).toEqual([]);
});

test("a share is a whole number from 1 to 99, and a window a length in minutes with at most a model's name", async () => {
  const { db, lea } = await accounts();
  const set = (window: string, percent: number | null) => call(router.spending.setPlanLimit, { enrollmentId: "enr_a1", window, percent }, { context: lea });
  for (const percent of [0, 100, -1, 50.5]) await expect(set("300", percent)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  for (const window of ["", "week", "300:", ":Opus", "300 ", "-300", "__proto__", "300:a\u0000", "300:\ud800", `300:${"x".repeat(101)}`])
    await expect(set(window, 50), window).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await capsOf(db)).toEqual([]);
  await set("300", 1);
  await set(`10080:${"x".repeat(100)}`, 99);
  await set("10080:Claude 5: Opus", 50);
  expect(Object.values((await capsOf(db))[0]!.caps).sort()).toEqual([1, 50, 99]);
});

test("a limit's Audit row is its person's alone to read: no other manager, and no Job of theirs", async () => {
  const { owner, db, max } = await accounts();
  await call(router.spending.setPlanLimit, { enrollmentId: "enr_max", window: "10080:Opus", percent: 80 }, { context: max });
  await call(router.spending.setPlanLimit, { enrollmentId: "enr_max", window: "10080:Opus", percent: null }, { context: max });
  await call(router.spending.setJobLimit, { scope: "workspace", cents: 1000 }, { context: owner });
  const rows = await db.select().from(audit).where(eq(audit.action, "budget.set")).orderBy(audit.id);
  expect(rows.slice(0, 2).map((r) => [r.ownerId, r.actor, r.resourceType, r.resourceId, r.details])).toEqual([
    ["max", { type: "user", userId: "max" }, "budget", null, { setting: "plan-limit", harnessKind: "claude-code", window: "10080:Opus", percent: 80 }],
    // A removal keeps no share, as a removed budget no amount.
    ["max", { type: "user", userId: "max" }, "budget", null, { setting: "plan-limit", harnessKind: "claude-code", window: "10080:Opus" }],
  ]);
  const read = async (context: typeof owner) => (await call(router.audit.list, { action: "budget.set" }, { context })).rows.map((r) => r.details.setting);
  expect(await read(max)).toEqual(["job-limit", "plan-limit", "plan-limit"]);
  expect(await read(owner)).toEqual(["job-limit"]);
  const job = await jobIdentity(owner);
  for (const context of [owner, max]) expect(await read({ ...context, job } as typeof owner)).toEqual(["job-limit"]);
});
