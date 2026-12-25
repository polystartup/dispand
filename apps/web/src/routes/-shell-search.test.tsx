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
vi.mock("../lib/auth-call.ts", async (original) => ({
  ...(await original<typeof import("../lib/auth-call.ts")>()),
  signOut: vi.fn(),
  saveLanguage: vi.fn(),
  saveLastWorkspace: async () => null,
  linkedProviders: async () => [],
  twoFactorState: async () => ({ on: false, email: "ada@example.com" }),
}));
const { fake } = await import("../test/fake-api.ts");
const { Route: App } = await import("./_app.tsx");
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  localStorage.clear();
});
async function open(desktop = true, workspaces: Workspace[] = [workspaceA, workspaceB], pending?: Promise<void>, search = "") {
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
    workflows: [],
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
  const routes = ["/", "/help", "/settings/plugins", "/assistant", "/audit"].map((path) =>
    createRoute({
      getParentRoute: () => app,
      path,
      loader: path === "/audit" ? () => pending : undefined,
      component: () => <p>{path === "/assistant" ? "Chat" : "Destination"}</p>,
    }),
  );
  const router = createRouter({
    routeTree: root.addChildren([app.addChildren(routes) as never]),
    history: createMemoryHistory({ initialEntries: [`/?w=${workspaces[0]?.workspaceId ?? ""}${search}`] }),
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
    "Your usage",
    "Theme (System)",
    "Language (Browser's language)",
    "Workspace Alpha, switch workspace",
    "Your work",
    "Agents",
    "Data",
    "Workflows",
    "Pages",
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
  const switcher = within(menu).getByRole("menuitem", { name: /switch workspace/, description: "Current workspace" });
  expect(dividers[0]?.nextElementSibling).toBe(switcher);
  expect(within(switcher).getByText("Alpha")).toBeTruthy();
  expect(within(switcher).getByText("Current workspace")).toBeTruthy();
  expect(dividers[1]?.nextElementSibling?.textContent).toBe("Help");
  await user.click(switcher);
  const picker = await screen.findByRole("dialog", { name: "Switch workspace" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(within(picker).getByRole("button", { name: "Beta" })).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

test("back from a refused provider link, Your profile says so once: closed and opened again, it says nothing", async () => {
  fake.auth.status.mockResolvedValue({ needsSetup: false, enrollsAccounts: true, providers: [{ id: "google", name: "Google" }] });
  fake.profile.get.mockResolvedValue({ description: null });
  const { user } = await open(true, undefined, undefined, "&link=google&error=access_denied");
  expect(await screen.findByText("Google wasn't linked. Try again, or keep signing in with your e-mail address and password.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await user.click(await screen.findByRole("button", { name: /Account menu/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Your profile" }));
  expect(await screen.findByText("Google: not linked")).toBeTruthy();
  expect(screen.queryByText("Google wasn't linked. Try again, or keep signing in with your e-mail address and password.")).toBeNull();
});

test("back from a provider link with no workspace, Your profile says what came of it, once", async () => {
  fake.auth.status.mockResolvedValue({ needsSetup: false, enrollsAccounts: true, providers: [{ id: "google", name: "Google" }] });
  fake.profile.get.mockResolvedValue({ description: null });
  fake.workspace.contacts.mockResolvedValue([]);
  const { user } = await open(true, [], undefined, "&link=google&error=account_already_linked_to_different_user");
  const said = "This Google account is already linked to another Dispand account.";
  expect(await screen.findByText(said)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await user.click(await screen.findByRole("button", { name: /Account menu/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Your profile" }));
  expect(await screen.findByText("Google: not linked")).toBeTruthy();
  expect(screen.queryByText(said)).toBeNull();
});

test("Connected apps joins the account menu once the person has a connection", async () => {
  fake.connectedApps.list.mockResolvedValue({ mine: [{ grantId: "g1" }], others: null } as never);
  const { user } = await open();
  await user.click(screen.getByRole("button", { name: /Account menu/ }));
  const menu = await screen.findByRole("menu");
  expect(await within(menu).findByRole("menuitem", { name: "Connected apps" })).toBeTruthy();
});

test("members see workspace resources and a single self-hosted workspace has no heading or switch control", async () => {
  const { user } = await open(true, [workspaceB]);
  await user.click(screen.getByRole("button", { name: /Account menu/ }));
  const menu = await screen.findByRole("menu");
  for (const name of ["Audit", "People", "System", /switch workspace/]) expect(within(menu).queryByRole("menuitem", { name })).toBeNull();
  expect(within(menu).getByRole("menuitem", { name: "Agents" })).toBeTruthy();
  expect(within(menu).queryByText("Current workspace")).toBeNull();
  expect(within(menu).queryByText("Beta")).toBeNull();
});

test("mobile search from the drawer dismisses both on navigation", async () => {
  const { user, router } = await open(false);
  const headerMark = within(screen.getByRole("banner")).getByRole("img", { name: "Dispand" });
  await user.click(screen.getByRole("button", { name: "Open menu" }));
  const drawer = await screen.findByRole("dialog", { name: "Menu" });
  const drawerMark = within(drawer).getByRole("img", { name: "Dispand" });
  // Both wordmarks are mounted while the drawer is open. Each burst needs its own gradient.
  for (const mark of [headerMark, drawerMark]) {
    const gradient = mark.querySelector("linearGradient")!;
    expect(document.getElementById(gradient.id)).toBe(gradient);
    expect(mark.querySelectorAll(`g[fill="url(#${gradient.id})"] path`)).toHaveLength(8);
  }
  await user.keyboard("{Meta>}k{/Meta}");
  await screen.findByRole("combobox");
  await user.keyboard("{Escape}");
  await user.click(within(drawer).getByRole("button", { name: "Search workspace" }));
  await user.type(await screen.findByRole("combobox"), "Help");
  await user.keyboard("{Enter}");
  await waitFor(() => expect(router.state.location.pathname).toBe("/help"));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("main")));
  expect(screen.queryByRole("dialog")).toBeNull();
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

test("the page layout follows the rendered route while a navigation is pending", async () => {
  let release!: () => void;
  const { router } = await open(true, [workspaceA], new Promise((resolve) => (release = resolve)));
  await act(() => router.navigate({ to: "/assistant", search: { w: workspaceA.workspaceId } }));
  const main = () => screen.getByText("Chat").closest("main")!;
  expect(main().className).not.toContain("max-w-4xl");
  const leaving = router.navigate({ to: "/audit", search: { w: workspaceA.workspaceId } });
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  // Audit is still loading: the chat stays on screen with its own layout.
  expect(router.state.location.pathname).toBe("/audit");
  expect(main().className).not.toContain("max-w-4xl");
  release();
  await act(() => leaving);
  await waitFor(() => expect(screen.getByText("Destination").closest("main")!.className).toContain("max-w-4xl"));
});
