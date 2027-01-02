// @vitest-environment jsdom
import "../test/jsdom-shims.ts";
import { type AnyRoute, createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { focusManager } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { WorkspaceScope, workspaceSearch } from "../lib/workspace.tsx";
import { workspaceB } from "../test/workspace-router.tsx";
import { cloudHarness, marketplacePlugin, runnerRow } from "../test/fixtures.ts";
import { Route as Harnesses } from "./_app.settings.harnesses.index.tsx";
import { Route as Memory } from "./_app.settings.memory.tsx";
import { Route as Runners } from "./_app.settings.harnesses.runners.tsx";
import { Route as Plugins } from "./_app.settings.plugins.installed.tsx";
import { Route as Skills } from "./_app.settings.skills.tsx";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");

/** A runner of the member's own, Private: one they may rename. */
const ownRunner = (given: Parameters<typeof runnerRow>[0] = {}) => ({ ...runnerRow(given), access: "private" as const, mine: true });

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  focusManager.setFocused(undefined);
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
      [Memory, "/settings/memory"],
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
      access: "workspace",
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
  fake.runners.list.mockResolvedValue([ownRunner(), ownRunner({ id: "r2", name: "Processing runner" })]);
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
  fake.runners.list.mockResolvedValue([ownRunner()]);
  fake.runners.subscriptions.mockResolvedValue([]);
  await open("/settings/harnesses/runners?runner=gone");
  expect(await screen.findByRole("button", { name: /Workstation/ })).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a late runner match leaves a manually opened draft intact", async () => {
  const box = ownRunner();
  fake.runners.list.mockResolvedValueOnce([box]).mockResolvedValue([box, ownRunner({ id: "late", name: "Indexed later" })]);
  fake.runners.work.mockResolvedValue({ work: [], otherWork: false, tools: [] });
  fake.runners.subscriptions.mockResolvedValue([]);
  await open("/settings/harnesses/runners?runner=late");
  await userEvent.click(await screen.findByRole("button", { name: /Workstation/ }));
  const name = screen.getByRole<HTMLInputElement>("textbox", { name: "Runner name" });
  await userEvent.type(name, " draft");
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await screen.findByText("Indexed later");
  expect(name.isConnected).toBe(true);
  expect(name.value).toBe("Workstation draft");
});

test.each(["another runner", "another page"])("finishing a runner save leaves %s open", async (destination) => {
  fake.runners.list.mockResolvedValue([ownRunner(), ownRunner({ id: "r2", name: "Second" })]);
  fake.runners.work.mockResolvedValue({ work: [], otherWork: false, tools: [] });
  fake.runners.subscriptions.mockResolvedValue([]);
  fake.plugins.list.mockResolvedValue([]);
  let finish!: () => void;
  fake.runners.update.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const router = await open("/settings/harnesses/runners?runner=runner_1");
  await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Save" }));
  await vi.waitFor(() => expect(fake.runners.update).toHaveBeenCalledOnce());
  if (destination === "another runner") {
    await act(() => router.navigate({ to: "/settings/harnesses/runners", search: { runner: "r2" } }));
    expect(within(await screen.findByRole("dialog")).getByDisplayValue("Second")).toBeTruthy();
  } else {
    await act(() => router.navigate({ to: "/settings/plugins/installed", search: { w: "ws_b" } }));
    await screen.findByRole("heading", { name: "Installed" });
  }
  const next = router.state.location.href;
  await act(async () => {
    finish();
  });
  expect(router.state.location.href).toBe(next);
  if (destination === "another runner") expect(within(screen.getByRole("dialog")).getByDisplayValue("Second")).toBeTruthy();
  else expect(screen.queryByRole("dialog")).toBeNull();
});

test("a memory link is replaced on dismissal and a new memory draft never changes history", async () => {
  fake.memories.mine.mockResolvedValue([]);
  fake.plugins.list.mockResolvedValue([]);
  fake.memories.list.mockResolvedValue({
    index: "",
    removed: [],
    entries: [
      {
        id: "m1",
        path: "notes.md",
        name: "Notes",
        description: "",
        type: "fact",
        body: "A note.",
        revision: 1,
        author: { type: "user" },
        acceptedAt: null,
        removedAt: null,
        updatedAt: new Date(),
      },
    ],
  });
  const router = await open("/settings/plugins/installed?w=ws_b");
  await act(() => router.navigate({ to: "/settings/memory", search: { memory: "m1", w: "ws_b" } }));
  await userEvent.click(within(await screen.findByRole("dialog", { name: "Notes" })).getByRole("button", { name: "Close" }));
  await vi.waitFor(() => expect(router.state.location.search).toEqual({ w: "ws_b" }));
  await userEvent.click(screen.getByRole("button", { name: "Add entry" }));
  expect(await screen.findByRole("dialog", { name: "Add entry" })).toBeTruthy();
  expect(router.state.location.search).toEqual({ w: "ws_b" });
  await userEvent.keyboard("{Escape}");
  await act(async () => {
    router.history.back();
  });
  await vi.waitFor(() => expect(router.state.location.pathname).toBe("/settings/plugins/installed"));
});

test("the runners list warns of a runner's disk almost full, and its sheet has its disk", async () => {
  const disk = { freeBytes: 1.8e9, totalBytes: 40e9, runsBytes: 3.1e9, keepRunsDays: 90, reportedAt: new Date().toISOString() };
  fake.runners.list.mockResolvedValue([ownRunner(), { ...ownRunner({ id: "r2", name: "Full box" }), disk }]);
  fake.runners.work.mockResolvedValue({ work: [], otherWork: false, tools: [] });
  fake.runners.subscriptions.mockResolvedValue([]);
  await open("/settings/harnesses/runners");
  const row = await screen.findByRole("button", { name: /Full box.*No CLI reported yet\s*Disk almost full: 1.8 GB free/ });
  // On a line of its own, which a narrow screen never cuts off.
  const warning = within(row).getByText("Disk almost full: 1.8 GB free");
  expect(warning.classList.contains("block")).toBe(true);
  expect(warning.closest(".truncate")).toBeNull();
  expect(screen.queryByRole("button", { name: /Workstation.*Disk/ })).toBeNull();
  await userEvent.click(row);
  expect(within(await screen.findByRole("region", { name: "Disk" })).getByText("1.8 GB free of 40 GB")).toBeTruthy();
});
