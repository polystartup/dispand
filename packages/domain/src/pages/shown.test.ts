import { randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { createSecretBox } from "../secrets.ts";
import { PAGE_ACTS } from "./acts.ts";
import { asShown, sameToken, shownToken } from "./shown.ts";

// What was shown is what is applied: every act a page makes says how it holds to what its page read (`PageAct.applies`).

test("every act a page makes says how it applies only what its page was shown", () => {
  // A new act joins this list with how it holds: `token` and `before` are checked in the write's transaction.
  expect(Object.fromEntries(PAGE_ACTS.map((a) => [a.name, a.applies]))).toEqual({
    jobs_stop: "names",
    jobs_stop_any: "names",
    triggers_switch: "names",
    approvals_ask: "names",
    approvals_withdraw: "names",
    agents_add: "names",
    agents_change: "token",
    agents_remove: "names",
    budgets_set: "before",
    job_limits_set: "before",
    time_zone_set: "before",
    prices_set: "before",
    teams_add: "names",
    teams_change: "names",
    teams_remove: "names",
    people_remove: "names",
    people_invite: "names",
    tool_permissions_set: "token",
    plugins_update: "token",
    plugins_uninstall: "token",
    plugin_add: "token",
  });
});

test("a token holds for the one thing it was read of, as it was read", () => {
  const secrets = createSecretBox(randomBytes(32));
  const token = shownToken(secrets, "agent", "agt_1", { name: "Clerk" });
  expect(() => asShown(secrets, { kind: "agent", id: "agt_1", value: { name: "Clerk" } }, token, "pages.agentMoved")).not.toThrow();
  for (const [kind, id, value] of [
    ["agent", "agt_1", { name: "Clerk", tools: [] }],
    ["agent", "agt_2", { name: "Clerk" }],
    ["action", "agt_1", { name: "Clerk" }],
  ] as const)
    expect(() => asShown(secrets, { kind, id, value }, token, "pages.agentMoved")).toThrow(expect.objectContaining({ code: "CONFLICT" }));
});

test("a token compares whole, whatever its length", () => {
  expect(sameToken("abc", "abc")).toBe(true);
  expect([sameToken("abc", "abd"), sameToken("abc", "ab"), sameToken("abc", "")]).toEqual([false, false, false]);
});
