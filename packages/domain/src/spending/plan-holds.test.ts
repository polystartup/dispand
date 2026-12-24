import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { runners, subscriptionEnrollments, subscriptionLimits, subscriptionPlanCaps, workspaceMembers } from "../db/schema.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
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
  await personContext(owner, "lea", "member");
  await personContext(owner, "max", "manager");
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
  const cap = (userId: string, identity: string, caps: Record<string, number>) =>
    db.insert(subscriptionPlanCaps).values({ workspaceId, userId, harness: "claude-code", identity, caps });
  return { owner, db, laptop, report, cap };
}

test("two runners of one account share its limit and each window's latest report", async () => {
  const { db, laptop, report, cap } = await accounts();
  await report("enr_a1", "lea", 5, five(85, ahead), { minutes: 10080, usedPercent: 10, resetsAt: ahead });
  await report("enr_a2", "lea", 60, five(20, ahead), { minutes: 10080, model: "Opus", usedPercent: 70, resetsAt: ahead });
  await cap("lea", "sha256:a", { "300": 80, "10080:Opus": 70 });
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
  await cap("lea", "sha256:a", { "10080": 70 });
  expect(await enrollmentHolds(db, "enr_a1", NOW)).toEqual({ windows: [held("10080", 70, 75, ahead)], until: ahead });
});

test("another account of the person, and another person's, share neither windows nor limit", async () => {
  const { db, report, cap } = await accounts();
  await report("enr_a1", "lea", 5, five(20, ahead));
  await report("enr_b", "lea", 1, five(95, ahead));
  await report("enr_max", "max", 1, five(99, ahead));
  await cap("lea", "sha256:a", { "300": 50 });
  expect(await enrollmentHolds(db, "enr_a1", NOW)).toEqual(NONE);
  expect(await enrollmentHolds(db, "enr_b", NOW)).toEqual(NONE);
  expect(await enrollmentHolds(db, "enr_max", NOW)).toEqual(NONE);
  await cap("lea", "sha256:b", { "300": 90 });
  expect((await enrollmentHolds(db, "enr_b", NOW)).windows).toEqual([held("300", 90, 95, ahead)]);
  expect(await enrollmentHolds(db, "enr_max", NOW)).toEqual(NONE);
});

test("an enrollment that ended, or whose person lost access, holds nothing", async () => {
  const { owner, db, report, cap } = await accounts();
  await report("enr_a1", "lea", 5, five(99, ahead));
  await cap("lea", "sha256:a", { "300": 50 });
  expect((await enrollmentHolds(db, "enr_a1", NOW)).windows).toHaveLength(1);
  expect(await enrollmentHolds(db, "enr_gone", NOW)).toEqual(NONE);
  await db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, owner.workspaceId), eq(workspaceMembers.userId, "lea")));
  expect(await enrollmentHolds(db, "enr_a1", NOW)).toEqual(NONE);
});
