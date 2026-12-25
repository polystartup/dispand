// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../lib/query-client.ts";
import { workspaceSearch } from "../lib/workspace.tsx";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
const { agentDetail } = await import("../test/fixtures.ts");
// Kept mounted under every tab: not what's under test.
vi.mock("../components/settings/AgentEditor.tsx", () => ({ AgentEditor: () => null }));
const { Route } = await import("./_app.settings.agents.$id.tsx");

afterEach(cleanup);

/** The agent's page at `search`, under the app's root, which keeps `?w`. */
function show(search: string) {
  fake.agents.get.mockResolvedValue(agentDetail());
  fake.triggers.list.mockResolvedValue([]);
  fake.runs.list.mockResolvedValue([]);
  const root = createRootRoute(workspaceSearch);
  const app = createRoute({ getParentRoute: () => root, id: "_app" });
  const page = Route.update({ id: "/settings/agents/$id", path: "/settings/agents/$id", getParentRoute: () => app } as never);
  const router = createRouter({
    routeTree: root.addChildren([app.addChildren([page as never])]),
    history: createMemoryHistory({ initialEntries: [`/settings/agents/agent_1?${search}`] }),
  });
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return router;
}

test("the workspace in the address filters no Job", async () => {
  show("w=ws_a&tab=jobs");
  expect(await screen.findByText("No Job yet")).toBeTruthy();
  expect(screen.queryByText(/^Filtered/)).toBeNull();
});

test("Clear takes every filter off the address, and keeps its workspace", async () => {
  const router = show("w=ws_a&tab=jobs&status=failed&jobsOnly=true&triggerId=trigger_1&from=2026-12-14T00:00:00.000Z&to=2026-12-21T00:00:00.000Z");
  expect(await screen.findByText("No Job matches")).toBeTruthy();
  expect(fake.runs.list.mock.lastCall![0]).toMatchObject({ status: "failed", jobsOnly: true });
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(await screen.findByText("No Job yet")).toBeTruthy();
  expect(router.state.location.search).toEqual({ w: "ws_a", tab: "jobs" });
  expect(fake.runs.list.mock.lastCall![0]).toEqual({ agentId: "agent_1" });
});

test("the agent route takes a tab search parameter, so a run's back link can open Jobs", () => {
  const schema = Route.options.validateSearch as { safeParse: (search: unknown) => { success: boolean } };
  expect(schema.safeParse({ tab: "jobs" }).success).toBe(true);
  expect(schema.safeParse({ tab: "cases" }).success).toBe(true);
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
