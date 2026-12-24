import { expect, test } from "vitest";
import { AuditDetails } from "./model.ts";

test("audit details accept a budget's cents, millionths, counts, fixed words and an IANA zone", () => {
  const details = {
    scope: "workspace",
    period: "month",
    limit: 5000,
    spent: 5012,
    subscriptionUse: 1200,
    reserve: 72,
    before: 5000,
    after: 10000,
    topUp: 1300,
    jobs: 60,
    items: 3,
    harnessId: "har_1",
    model: "claude-sonnet-5-5",
    setting: "price",
    inputPrice: 3_000_000,
    outputPrice: 15_000_000,
    cacheReadPrice: 300_000,
    cacheWritePrice: 3_750_000,
    inputPriceBefore: 0,
    outputPriceBefore: 0,
    cacheReadPriceBefore: 0,
    cacheWritePriceBefore: 0,
    timeZone: "America/Argentina/Buenos_Aires",
    timeZoneBefore: "UTC",
    why: "top-up",
    answer: "let-go-on",
    reason: "jobLimit",
  };
  expect(AuditDetails.parse(details)).toEqual(details);
  for (const reason of ["budget", "jobLimit", "stopped-checkpoint"]) expect(AuditDetails.parse({ reason })).toEqual({ reason });
});

test("audit details still refuse any other text value, and amounts that aren't whole cents", () => {
  for (const bad of [
    { timeZone: "Paris, please" },
    { timeZone: "Mars/Olympus_Mons" },
    { timeZone: "+01:00" },
    { timeZone: "CET" },
    { why: "the manager asked nicely" },
    { answer: "ok" },
    { period: "week" },
    { setting: "anything" },
    { via: "Ada" },
    { reason: "The tool said: no" },
    { limit: 12.5 },
    { spent: -1 },
    { limit: "5000" },
    { note: "hello" },
    { emailed: "sam@example.com" },
  ])
    expect(AuditDetails.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
});
