import * as telemetry from "../telemetry/index.ts";
import { call } from "@orpc/server";
import { afterEach, expect, test, vi } from "vitest";
import { organizations, runners, user, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { addRunner, ownerContext } from "./test-support.ts";
import { RunnerUpdates } from "./updates.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("updates are explicit, delivered once, and complete only after the new build reports in", () => {
  const updates = new RunnerUpdates();
  updates.buildId = "new";
  expect(updates.request("r")).toBe(false);
  expect(updates.poll("r", "old", false)).toBe(false);
  expect(updates.status("r")).toBe("available");
  expect(updates.request("r")).toBe(true);
  expect(updates.request("r")).toBe(false);
  expect(updates.poll("r", "old", false)).toBe(true);
  expect(updates.poll("r", "old", false)).toBe(false);
  expect(updates.status("r")).toBe("updating");
  updates.poll("r", "new", false);
  expect(updates.status("r")).toBe("current");
  expect(updates.request("r")).toBe(false);
});

test("failure permits an explicit retry, and stale or undelivered requests never install later", () => {
  vi.useFakeTimers();
  const updates = new RunnerUpdates();
  updates.buildId = "new";
  updates.poll("r", "old", false);
  updates.request("r");
  updates.poll("r", "old", false);
  updates.poll("r", "old", true);
  expect(updates.status("r")).toBe("failed");
  expect(updates.request("r")).toBe(true);
  expect(updates.poll("r", "old", true)).toBe(true);
  expect(updates.status("r")).toBe("updating");
  // A runner draining for its 8 minutes is still updating, not failed.
  vi.advanceTimersByTime(10 * 60_000);
  expect(updates.status("r")).toBe("updating");
  vi.advanceTimersByTime(60_000 + 1);
  expect(updates.status("r")).toBe("failed");
  expect(updates.request("r")).toBe(false);
  updates.poll("r", "old", false);
  updates.request("r");
  vi.advanceTimersByTime(11 * 60_000 + 1);
  expect(updates.poll("r", "old", false)).toBe(false);
});

test("only a manager of the runner's workspace can request an update, even without a session socket", async () => {
  const context = await ownerContext();
  const { runnerId } = await addRunner(context, "Workstation");
  context.hub.updates.buildId = "new";
  await context.hub.updates.poll(runnerId, "old", false);
  expect(context.hub.isOnline(runnerId)).toBe(false);
  await call(router.runners.installUpdate, { runnerId }, { context });
  expect(context.hub.updates.status(runnerId)).toBe("updating");
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await context.db.insert(runners).values({ id: "runner_other", workspaceId: "ws_other", ownerId: "user_other", name: "Other" });
  await context.hub.updates.poll("runner_other", "old", false);
  await expect(call(router.runners.installUpdate, { runnerId: "runner_other" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.runners.installUpdate, { runnerId }, { context: { ...context, headers: new Headers() } })).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
  await call(router.runners.revoke, { runnerId }, { context });
  await expect(call(router.runners.installUpdate, { runnerId }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("an expired request reports failure only once across subsequent polls", () => {
  vi.useFakeTimers();
  const log = vi.spyOn(telemetry, "emitLog");
  const updates = new RunnerUpdates();
  updates.buildId = "new";
  updates.poll("r", "old", false);
  updates.request("r");
  vi.advanceTimersByTime(11 * 60_000 + 1);
  expect(updates.status("r")).toBe("failed");
  updates.poll("r", "old", false);
  expect(updates.status("r")).toBe("failed");
  expect(log.mock.calls.filter((call) => call[3]?.["dispand.result"] === "failed")).toHaveLength(1);
});
