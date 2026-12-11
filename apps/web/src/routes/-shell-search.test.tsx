// @vitest-environment jsdom
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { Popover, PopoverContent, PopoverTrigger } from "../components/ui/popover.tsx";
import { type Workspace, WorkspaceScope, workspaceSearch } from "../lib/workspace.tsx";
import { workspaceA, workspaceB } from "../test/workspace-router.tsx";
import { idleStream } from "../test/fake-api.ts";
vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
vi.mock("../lib/auth-call.ts", () => ({ signOut: vi.fn(), saveLanguage: vi.fn() }));
const { signOut } = await import("../lib/auth-call.ts");
const { fake } = await import("../test/fake-api.ts");
const { Route: App } = await import("./_app.tsx");
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  localStorage.clear();
});
async function open(desktop = true, workspaces: Workspace[] = [workspaceA, workspaceB]) {
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: desktop && query === "(min-width: 768px)",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  fake.runs.conversations.mockResolvedValue([]);
  fake.pages.list.mockResolvedValue([]);
  fake.questions.count.mockResolvedValue({ count: 0 });
  fake.questions.stream.mockImplementation(idleStream);
  fake.search.resources.mockResolvedValue({
    pages: [],
    agents: [],
    memories: [],
    plugins: [],
    tools: [],
    skills: [],
    harnesses: [],
    runners: [],
    people: [],
    tables: [],
    fields: [],
  });
  const user = { name: "Lee", email: "lee@example.test", language: null };
  const root = createRootRoute({
    ...workspaceSearch,
    beforeLoad: () => ({ auth: { needsSetup: false, user, workspaces } }),
    component: () => (
      <WorkspaceScope workspaces={workspaces} w={root.useSearch({ select: (s) => s.w })}>
        <Outlet />
      </WorkspaceScope>
    ),
  });
  const app = App.update({ id: "/_app", getParentRoute: () => root } as never);
  const routes = ["/", "/help", "/settings/plugins"].map((path) => createRoute({ getParentRoute: () => app, path, component: () => <p>Destination</p> }));
  const router = createRouter({
    routeTree: root.addChildren([app.addChildren(routes) as never]),
    history: createMemoryHistory({ initialEntries: [`/?w=${workspaces[0]!.workspaceId}`] }),
  });
  await act(async () => {
    render(<RouterProvider router={router as never} />);
    await router.load();
  });
  return { router, user: userEvent.setup() };
}

test("workspace settings follow account preferences and a single picker restores focus", async () => {
  const { user } = await open();
  const opener = screen.getByRole("button", { name: /Account menu/ });
  await user.click(opener);
  const menu = await screen.findByRole("menu");
  const items = within(menu).getAllByRole("menuitem");
  expect(items.map((i) => i.getAttribute("aria-label") ?? i.textContent?.trim())).toEqual([
    "Your profile",
    "Theme (System)",
    "Language (Browser's language)",
    "Workspace Alpha, switch workspace",
    "Your work",
    "Agents",
    "Data",
    "Workflows",
    "Audit",
    "Plugins",
    "Harnesses",
    "People",
    "Spending",
    "System",
    "Help",
    "Sign out",
  ]);
  const dividers = within(menu).getAllByRole("separator");
  expect(dividers).toHaveLength(2);
  expect(dividers.map((x) => x.nextElementSibling?.textContent)).toEqual(["Alpha", "Help"]);
  await user.click(within(menu).getByRole("menuitem", { name: /switch workspace/ }));
  const picker = await screen.findByRole("dialog", { name: "Switch workspace" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(within(picker).getByRole("button", { name: "Beta" })).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

test("members see workspace resources and a single workspace has no switch control", async () => {
  const { user } = await open(true, [workspaceB]);
  await user.click(screen.getByRole("button", { name: /Account menu/ }));
  const menu = await screen.findByRole("menu");
  for (const name of ["Audit", "People", "System", /switch workspace/]) expect(within(menu).queryByRole("menuitem", { name })).toBeNull();
  expect(within(menu).getByRole("menuitem", { name: "Agents" })).toBeTruthy();
  expect(within(menu).getByText("Beta")).toBeTruthy();
});

test.each([
  ["Theme", "Dark"],
  ["Language", "Français"],
] as const)("desktop Ctrl K opens the requested %s choices", async (term, choice) => {
  const { user } = await open();
  await user.keyboard("{Control>}k{/Control}");
  const input = await screen.findByRole("combobox");
  await user.type(input, term);
  await user.keyboard("{Enter}");
  const item = await screen.findByRole("menuitemradio", { name: choice });
  expect(item.closest('[role="menu"]')?.contains(document.activeElement)).toBe(true);
  expect(screen.queryByRole("combobox")).toBeNull();
});

test("mobile search from the drawer dismisses both on navigation and can focus Sign out without activating it", async () => {
  const { user, router } = await open(false);
  await user.click(screen.getByRole("button", { name: "Open menu" }));
  const drawer = await screen.findByRole("dialog", { name: "Menu" });
  await user.keyboard("{Meta>}k{/Meta}");
  await screen.findByRole("combobox");
  await user.keyboard("{Escape}");
  await user.click(within(drawer).getByRole("button", { name: "Search workspace" }));
  await user.type(await screen.findByRole("combobox"), "Help");
  await user.keyboard("{Enter}");
  await waitFor(() => expect(router.state.location.pathname).toBe("/help"));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("main")));
  expect(screen.queryByRole("dialog")).toBeNull();
  await user.keyboard("{Meta>}k{/Meta}");
  await user.type(await screen.findByRole("combobox"), "Sign out");
  await user.keyboard("{Enter}");
  const item = await screen.findByRole("menuitem", { name: "Sign out" });
  await waitFor(() => expect(document.activeElement).toBe(item));
  expect(signOut).not.toHaveBeenCalled();
});

test("Profile selected from search returns focus to the account trigger when dismissed", async () => {
  const { user } = await open();
  fake.profile.get.mockResolvedValue({ description: "" });
  const opener = screen.getByRole("button", { name: /Account menu/ });
  await user.keyboard("{Control>}k{/Control}");
  await user.type(await screen.findByRole("combobox"), "profile");
  await user.click(screen.getByRole("option", { name: "Your profile" }));
  expect(await screen.findByRole("dialog", { name: "Your profile" })).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

test.each([
  ["Your profile", "Your profile", "{Control>}k{/Control}"],
  ["Workspace Alpha, switch workspace", "Switch workspace", "{Meta>}k{/Meta}"],
])("the search shortcut leaves the open %s dialog and its focus intact", async (item, title, shortcut) => {
  const { user, router } = await open();
  fake.profile.get.mockResolvedValue({ description: "" });
  await user.click(screen.getByRole("button", { name: /Account menu/ }));
  await user.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: item }));
  const dialog = await screen.findByRole("dialog", { name: title });
  await user.keyboard(shortcut);
  expect(screen.queryByRole("dialog", { name: "Search workspace" })).toBeNull();
  expect(dialog.contains(document.activeElement)).toBe(true);
  await user.keyboard("{Escape}");
  await user.keyboard(shortcut);
  await user.type(await screen.findByRole("combobox"), "Help");
  await user.keyboard("{Enter}");
  await waitFor(() => expect(router.state.location.pathname).toBe("/help"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a non-modal popover still allows the search shortcut", async () => {
  const { user, router } = await open();
  render(
    <Popover>
      <PopoverTrigger>Filter</PopoverTrigger>
      <PopoverContent aria-label="Filters">
        <input aria-label="Filter value" />
      </PopoverContent>
    </Popover>,
  );
  await user.click(screen.getByRole("button", { name: "Filter" }));
  const filter = await screen.findByRole("dialog", { name: "Filters" });
  await user.click(within(filter).getByRole("textbox"));
  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("combobox");
  await waitFor(() => expect(filter.isConnected).toBe(false));
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("main")));
  await user.keyboard("{Control>}k{/Control}");
  await user.type(await screen.findByRole("combobox"), "Help");
  await user.keyboard("{Enter}");
  await waitFor(() => expect(router.state.location.pathname).toBe("/help"));
});

test("a preference requested by tapping a search result opens from the mobile header", async () => {
  const { user } = await open(false);
  await user.click(within(screen.getByRole("banner")).getByRole("button", { name: "Search workspace" }));
  await user.type(await screen.findByRole("combobox"), "Language");
  await user.click(screen.getByRole("option", { name: "Language" }));
  expect(await screen.findByRole("menuitemradio", { name: "Français" })).toBeTruthy();
});

test("dismissing search opened from the account menu returns focus to its trigger", async () => {
  const { user } = await open();
  const opener = screen.getByRole("button", { name: /Account menu/ });
  await user.click(opener);
  await screen.findByRole("menu");
  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("combobox");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

test("the keyboard shortcut also navigates from an open account menu", async () => {
  const { user, router } = await open();
  await user.click(screen.getByRole("button", { name: /Account menu/ }));
  await screen.findByRole("menu");
  await user.keyboard("{Control>}k{/Control}");
  const input = await screen.findByRole("combobox");
  await user.type(input, "Plugins");
  await user.keyboard("{Enter}");
  await waitFor(() => expect(router.state.location.pathname).toBe("/settings/plugins"));
  expect(screen.queryByRole("menu")).toBeNull();
});
