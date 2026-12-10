// @vitest-environment jsdom
import "../test/jsdom-shims.ts";
import { type AnyRoute, createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { WorkspaceScope, workspaceSearch } from "../lib/workspace.tsx";
import { workspaceB } from "../test/workspace-router.tsx";
import { cloudHarness, marketplacePlugin, runnerRow } from "../test/fixtures.ts";
import { Route as Harnesses } from "./_app.settings.harnesses.index.tsx";
import { Route as Runners } from "./_app.settings.harnesses.runners.tsx";
import { Route as Plugins } from "./_app.settings.plugins.installed.tsx";
import { Route as Skills } from "./_app.settings.skills.tsx";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

async function open(url: string) {
  const root = createRootRoute({
    ...workspaceSearch,
    component: () => (
      <WorkspaceScope workspaces={[workspaceB]} w={root.useSearch({ select: (search) => search.w })}>
        <Outlet />
      </WorkspaceScope>
    ),
  });
  const app = createRoute({ getParentRoute: () => root, id: "_app" }) as AnyRoute;
  const routes = (
    [
      [Plugins, "/settings/plugins/installed"],
      [Skills, "/settings/skills"],
      [Harnesses, "/settings/harnesses/"],
      [Runners, "/settings/harnesses/runners"],
    ] as const
  ).map(([route, path]) => route.update({ id: path, path, getParentRoute: () => app } as never));
  const history = createMemoryHistory({ initialEntries: [url] });
  const router = createRouter({ routeTree: root.addChildren([app.addChildren(routes)]), history });
  await act(async () => {
    render(<RouterProvider router={router as never} />);
    await router.load();
  });
  return router;
}

test("an installed plugin link focuses its own card, including a second link on the same page", async () => {
  fake.plugins.list.mockResolvedValue([marketplacePlugin({ id: "p1", name: "Accounts" }), marketplacePlugin({ id: "p2", name: "Inventory" })]);
  const router = await open("/settings/plugins/installed?plugin=p2");
  const inventory = await screen.findByRole("listitem", { name: "Inventory" });
  expect(document.activeElement).toBe(inventory);
  await act(() => router.navigate({ to: "/settings/plugins/installed", search: { plugin: "p1" } }));
  expect(document.activeElement).toBe(screen.getByRole("listitem", { name: "Accounts" }));
});

test("a skill package link expands its disclosure, which can still be collapsed", async () => {
  fake.skills.list.mockResolvedValue([
    {
      packageId: "pkg_1",
      name: "Editing",
      description: "",
      builtIn: true,
      plugin: null,
      skills: [{ name: "Proofread", description: "Proofreads a document." }],
      requiredTools: [],
    },
  ]);
  const router = await open("/settings/skills?skill=pkg_1&w=ws_b");
  const button = await screen.findByRole("button", { name: /Editing/ });
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(button);
  expect(screen.getByText("Proofread")).toBeTruthy();
  await userEvent.click(button);
  await vi.waitFor(() => expect(button.getAttribute("aria-expanded")).toBe("false"));
  expect(router.state.location.search).toEqual({ w: "ws_b" });
});

test.each([
  ["/settings/harnesses?harness=h2&w=ws_b", "Processing harness"],
  ["/settings/harnesses/runners?runner=r2&w=ws_b", "Processing runner"],
])("a link to %s opens the matching editor and preserves the workspace when closed", async (url, name) => {
  fake.runners.list.mockResolvedValue([runnerRow(), runnerRow({ id: "r2", name: "Processing runner" })]);
  fake.runners.work.mockResolvedValue({ work: [], otherWork: false, tools: [] });
  fake.runners.subscriptions.mockResolvedValue([]);
  fake.harnesses.list.mockResolvedValue([cloudHarness(), cloudHarness({ id: "h2", name: "Processing harness" })]);
  fake.harnesses.limits.mockResolvedValue([]);
  fake.harnesses.models.mockResolvedValue([]);
  fake.spending.prices.mockResolvedValue([]);
  fake.workspace.strictPermissions.mockResolvedValue({ strict: true });
  fake.workspace.filesLimit.mockResolvedValue({ mib: 10_240 });
  const router = await open(url);
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByDisplayValue(name)).toBeTruthy();
  await userEvent.click(dialog.getByRole("button", { name: "Close" }));
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(router.state.location.search).toEqual({ w: "ws_b" });
});

test("a missing runner link leaves the list available without opening the enrollment form", async () => {
  fake.runners.list.mockResolvedValue([runnerRow()]);
  fake.runners.subscriptions.mockResolvedValue([]);
  await open("/settings/harnesses/runners?runner=gone");
  expect(await screen.findByRole("button", { name: /Workstation/ })).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
});
