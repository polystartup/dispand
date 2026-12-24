import { expect, test } from "vitest";
import { canonicalJson, TriggerConfig, webhookEvents } from "./model.ts";

test("a webhook's config stored before event lists reads as it was: no list", () => {
  const stored = { kind: "webhook" as const };
  expect(canonicalJson(TriggerConfig.parse(stored))).toBe(canonicalJson(stored));
  expect(webhookEvents(stored)).toEqual([]);
});

test("a webhook's events: at most 50 distinct names of 1 to 100 letters, digits and . _ : -", () => {
  const parse = (events: unknown) => TriggerConfig.safeParse({ kind: "webhook", events });
  expect(parse(["issues", "v1.billing-x:y_Z", "issues"]).data).toEqual({ kind: "webhook", events: ["issues", "v1.billing-x:y_Z"] });
  const many = (n: number) => Array.from({ length: n }, (_, i) => `e${i}`);
  expect(parse([...many(50), "e0"]).success).toBe(true);
  expect(parse(many(51)).success).toBe(false);
  for (const bad of ["", "two words", "é", "a".repeat(101), "<b>"]) expect(parse([bad]).success, bad).toBe(false);
});
