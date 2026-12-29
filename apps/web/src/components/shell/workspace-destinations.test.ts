import { expect, test } from "vitest";
import { ALL_PERMISSIONS } from "../../test/permissions.ts";
import { visibleWorkspaceDestinations } from "./workspace-destinations.ts";

test("workspace members can find spending and resource sections; People shows the teams to everyone; managers also get Audit and System", () => {
  const members = visibleWorkspaceDestinations([]).map((item) => item.to);
  expect(members).toEqual([
    "/work",
    "/settings/agents",
    "/settings/data",
    "/settings/workflows",
    "/settings/pages",
    "/settings/plugins",
    "/settings/harnesses",
    "/settings/people",
    "/settings/spending",
    "/settings/connected-apps",
  ]);
  expect(
    visibleWorkspaceDestinations(ALL_PERMISSIONS)
      .map((item) => item.to)
      .filter((to) => !members.includes(to)),
  ).toEqual(["/audit", "/settings/system"]);
});

test("Audit shows to whoever holds the audit permission, System to whoever holds settings, whatever their role", () => {
  const extra = (permissions: Parameters<typeof visibleWorkspaceDestinations>[0]) =>
    visibleWorkspaceDestinations(permissions)
      .map((item) => item.to)
      .filter((to) => to === "/audit" || to === "/settings/system");
  expect(extra(["audit"])).toEqual(["/audit"]);
  expect(extra(["settings"])).toEqual(["/settings/system"]);
  expect(extra(ALL_PERMISSIONS.filter((p) => p !== "audit" && p !== "settings"))).toEqual([]);
});

test("resource aliases point to actionable routes inside their family", () => {
  const destinations = visibleWorkspaceDestinations([]);
  expect(destinations.find((d) => d.to === "/settings/plugins")?.aliases.map((a) => a.to)).toEqual([
    "/settings/plugins",
    "/settings/plugins/installed",
    "/settings/tools",
    "/settings/skills",
  ]);
  expect(destinations.find((d) => d.to === "/settings/data")?.aliases.map((a) => a.to)).toContain("/settings/memory");
  expect(destinations.find((d) => d.to === "/settings/harnesses")?.aliases.map((a) => a.to)).toEqual(["/settings/harnesses/runners"]);
});
