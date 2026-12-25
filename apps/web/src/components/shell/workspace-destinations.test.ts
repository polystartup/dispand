import { expect, test } from "vitest";
import { visibleWorkspaceDestinations } from "./workspace-destinations.ts";

test("workspace members can find spending and resource sections; People shows the teams to everyone; managers also get Audit and System", () => {
  const members = visibleWorkspaceDestinations(false).map((item) => item.to);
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
  ]);
  expect(
    visibleWorkspaceDestinations(true)
      .map((item) => item.to)
      .filter((to) => !members.includes(to)),
  ).toEqual(["/audit", "/settings/system"]);
});

test("Connected apps shows only to someone with a connection", () => {
  expect(visibleWorkspaceDestinations(false).some((d) => d.to === "/settings/connected-apps")).toBe(false);
  expect(visibleWorkspaceDestinations(false, true).some((d) => d.to === "/settings/connected-apps")).toBe(true);
});

test("resource aliases point to actionable routes inside their family", () => {
  const destinations = visibleWorkspaceDestinations(false);
  expect(destinations.find((d) => d.to === "/settings/plugins")?.aliases.map((a) => a.to)).toEqual([
    "/settings/plugins",
    "/settings/plugins/installed",
    "/settings/tools",
    "/settings/skills",
  ]);
  expect(destinations.find((d) => d.to === "/settings/data")?.aliases.map((a) => a.to)).toContain("/settings/memory");
  expect(destinations.find((d) => d.to === "/settings/harnesses")?.aliases.map((a) => a.to)).toEqual(["/settings/harnesses/runners"]);
});
