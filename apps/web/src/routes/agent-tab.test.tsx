import { expect, test } from "vitest";
import { Route } from "./_app.settings.agents.$id.tsx";

test("the agent route takes a tab search parameter, so a run's back link can open Jobs", () => {
  const schema = Route.options.validateSearch as { safeParse: (search: unknown) => { success: boolean } };
  expect(schema.safeParse({ tab: "jobs" }).success).toBe(true);
  expect(schema.safeParse({ tab: "nope" }).success).toBe(false);
});

test("the agent route takes the Record tab and the Jobs tab's filters from the address", () => {
  const schema = Route.options.validateSearch as { safeParse: (search: unknown) => { success: boolean } };
  const week = { from: "2026-12-14T00:00:00.000Z", to: "2026-12-21T00:00:00.000Z" };
  expect(schema.safeParse({ tab: "record" }).success).toBe(true);
  expect(schema.safeParse({ tab: "jobs", status: "failed", triggerId: "trigger_1", ...week }).success).toBe(true);
  expect(schema.safeParse({ status: "succeeded" }).success).toBe(false);
  expect(schema.safeParse({ from: "last week" }).success).toBe(false);
});
