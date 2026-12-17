// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import "../test/jsdom-shims.ts";
import { createI18n } from "../lib/i18n.ts";
import { createQueryClient } from "../lib/query-client.ts";
import { ChatSessionsContext } from "../lib/chat-sessions-context.ts";
import type { ChatSessions } from "../lib/chat-sessions.tsx";
import { agentRow } from "../test/fixtures.ts";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<object>()),
  createFileRoute: () => (options: { component: () => unknown }) => ({ options, useParams: () => ({ pageId: "page_1" }) }),
  Link: ({ to, params, children }: { to: string; params?: { pageId: string }; children: React.ReactNode }) => (
    <a href={to.replace("$pageId", params?.pageId ?? "")}>{children}</a>
  ),
  useNavigate: () => navigate,
}));
const { Route } = await import("./_app.settings.pages.tsx");
const { Route: OnePage } = await import("./_app.p.$pageId.tsx");

type Page = Awaited<ReturnType<typeof fake.pages.list>>[number];
let pages: Page[];
const newAssistantConversation = vi.fn<ChatSessions["newAssistantConversation"]>();
beforeEach(() => {
  pages = [
    { id: "page_1", title: "Support", built: false, builtBy: null, builtById: null, pinnedAt: new Date() },
    { id: "page_2", title: "Orders", built: false, builtBy: null, builtById: null, pinnedAt: null },
  ];
  fake.pages.list.mockImplementation(async () => pages);
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_stem", triggerId: "trigger_chat" });
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_stem", name: "Stem", bundles: ["configure"] })]);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

let client: ReturnType<typeof createQueryClient>;
function show(language: "en" | "fr" = "en", route: unknown = Route) {
  const Page = (route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={client}>
        <ChatSessionsContext.Provider value={{ newAssistantConversation } as unknown as ChatSessions}>
          <Page />
        </ChatSessionsContext.Provider>
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return userEvent.setup();
}

test("lists the person's pages, and pins one", async () => {
  const user = show();
  expect((await screen.findByRole("link", { name: /^Support/ })).getAttribute("href")).toBe("/p/page_1");
  expect(screen.getByRole("button", { name: "Pin Support to your sidebar" }).getAttribute("aria-pressed")).toBe("true");
  const pin = screen.getByRole("button", { name: "Pin Orders to your sidebar" });
  expect(pin.getAttribute("aria-pressed")).toBe("false");

  fake.pages.setPinned.mockImplementation(async ({ id }) => void (pages = pages.map((p) => (p.id === id ? { ...p, pinnedAt: new Date() } : p))));
  await user.click(pin);
  expect(fake.pages.setPinned.mock.calls[0]![0]).toEqual({ id: "page_2", pinned: true });
  await vi.waitFor(() => expect(pin.getAttribute("aria-pressed")).toBe("true"));

  // A refusal says so, and the button goes back.
  fake.pages.setPinned.mockRejectedValue(new Error("offline"));
  await user.click(pin);
  expect((await screen.findByRole("alert")).textContent).toBe("Could not change your sidebar. Try again.");
  expect(pin.getAttribute("aria-pressed")).toBe("true");
});

test("the menu unpins and renames; Escape keeps the title; the focus goes back to the menu", async () => {
  const user = show();
  const options = await screen.findByRole("button", { name: "Options for Support" });
  fake.pages.setPinned.mockResolvedValue(undefined);
  fake.pages.rename.mockResolvedValue(undefined);
  await user.click(options);
  await user.click(await screen.findByRole("menuitem", { name: "Unpin" }));
  expect(fake.pages.setPinned.mock.calls[0]![0]).toEqual({ id: "page_1", pinned: false });

  const rename = async (typed: string) => {
    await user.click(options);
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const input = await screen.findByRole("textbox", { name: "Page title" });
    expect(document.activeElement).toBe(input);
    await user.clear(input);
    await user.keyboard(typed);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(document.activeElement).toBe(options);
  };
  await rename("Other{Escape}");
  expect(fake.pages.rename).not.toHaveBeenCalled();
  await rename("Help desk{Enter}");
  expect(fake.pages.rename.mock.calls.map(([input]) => input)).toEqual([{ id: "page_1", title: "Help desk" }]);
});

test("with no page, says what a page is for and makes the first one; Cancel goes back to the button", async () => {
  pages = [];
  const user = show();
  expect(await screen.findByText("No pages yet")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "New widget page" }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "New widget page" }));

  await user.keyboard("{Enter}");
  // A failure says so and keeps what was typed.
  fake.pages.create.mockRejectedValueOnce(new Error("offline"));
  await user.keyboard("Drafts{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe("Could not create the page. Try again.");
  const title = screen.getByRole<HTMLInputElement>("textbox", { name: "New page title" });
  expect(title.value).toBe("Drafts");
  await user.clear(title);

  fake.pages.create.mockReset();
  fake.pages.create.mockResolvedValue({ id: "page_9", title: "Projects" });
  await user.keyboard(" Projects {Enter}");
  expect(fake.pages.create.mock.calls[0]![0]).toEqual({ title: "Projects" });
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/p/$pageId", params: { pageId: "page_9" } }));
});

test("deleting asks first, in French too", async () => {
  const user = show("fr");
  await user.click(await screen.findByRole("button", { name: "Options de Support" }));
  await user.click(await screen.findByRole("menuitem", { name: "Supprimer" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Supprimer « Support » et ses widgets ?" }));
  expect(fake.pages.delete).not.toHaveBeenCalled();
  fake.pages.delete.mockResolvedValue(undefined);
  await user.click(dialog.getByRole("button", { name: "Supprimer la page" }));
  expect(fake.pages.delete.mock.calls[0]![0]).toEqual({ id: "page_1" });
});

test("a page shows its title, renamed in place from its menu; one that is gone says so", async () => {
  fake.pages.get.mockResolvedValue({ id: "page_1", ownerId: "user_1", title: "Support", built: null, widgets: [] });
  const user = show("en", OnePage);
  expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Support");
  expect(screen.getByText("Nothing here yet")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Add widget" }));
  expect(await screen.findByRole("dialog", { name: "Add widget" })).toBeTruthy();
  await user.keyboard("{Escape}");
  fake.pages.rename.mockRejectedValue(new Error("offline"));
  await user.click(screen.getByRole("button", { name: "Options for Support" }));
  await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
  await user.clear(await screen.findByRole("textbox", { name: "Page title" }));
  await user.keyboard("Help desk{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe("Could not rename the page. Try again.");
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Support");
  cleanup();

  fake.pages.get.mockRejectedValue(Object.assign(new Error("gone"), { code: "NOT_FOUND" }));
  show("en", OnePage);
  expect((await screen.findByRole("alert")).textContent).toBe("This page doesn't exist");
});

test("a page an agent built says who built it and who can open it, and is deleted for everyone", async () => {
  pages = [
    { id: "page_1", title: "Refunds", built: true, builtBy: "Support agent", builtById: "agent_1", pinnedAt: null },
    { id: "page_2", title: "Stock", built: true, builtBy: null, builtById: null, pinnedAt: null },
  ];
  const user = show();
  expect(await screen.findByText("Built by Support agent · Everyone in this workspace")).toBeTruthy();
  expect(screen.getByText("Built by an agent · Everyone in this workspace")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Options for Refunds" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
  expect((await screen.findByRole("dialog", { name: "Delete “Refunds” for everyone?" })).textContent).toContain("The rows in your tables stay.");
});

test("a page is asked of Stem, and a change of one, of the agent that built it while it can make pages", async () => {
  pages = [{ id: "page_1", title: "Refunds", built: true, builtBy: "Builder", builtById: "agent_1", pinnedAt: null }];
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_stem", bundles: ["configure"] }), agentRow({ id: "agent_1", bundles: ["configure"] })]);
  const list = await fake.agents.list();
  let read!: (agents: typeof list) => void;
  fake.agents.list.mockReturnValue(new Promise((resolve) => (read = resolve)));
  const user = show();
  const change = async () => {
    await user.click(await screen.findByRole("button", { name: "Options for Refunds" }));
    await user.click(await screen.findByRole("menuitem", { name: "Ask for a change" }));
  };
  await change();
  // Before the agents are read nobody knows which one can change it: the click waits for them.
  expect(newAssistantConversation).not.toHaveBeenCalled();
  read(list);
  await vi.waitFor(() => expect(newAssistantConversation).toHaveBeenCalled());
  expect(newAssistantConversation).toHaveBeenLastCalledWith("agent_1", "Change the page “Refunds” (page_1): ");
  expect(navigate).toHaveBeenLastCalledWith({ to: "/assistant", search: { run: "new", agent: "agent_1" } });
  await user.click(screen.getByRole("button", { name: "Ask an agent for a page" }));
  await vi.waitFor(() => expect(newAssistantConversation).toHaveBeenLastCalledWith(undefined, "Build a page that "));
  expect(navigate).toHaveBeenLastCalledWith({ to: "/assistant", search: { run: "new" } });
  cleanup();

  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", bundles: [] })]);
  show();
  await change();
  await vi.waitFor(() => expect(newAssistantConversation).toHaveBeenCalledTimes(3));
  expect(newAssistantConversation).toHaveBeenLastCalledWith(undefined, "Change the page “Refunds” (page_1): ");
});

test("an open page keeps its version until its reader takes the new one", async () => {
  const at = (version: number) => ({
    id: "page_1",
    ownerId: null,
    title: "Refunds",
    built: { version, code: `<p>Version ${version}</p>`, by: "Support agent" },
    widgets: [],
  });
  fake.pages.get.mockResolvedValue(at(1));
  const user = show("en", OnePage);
  // A frame runs one version's code: the same frame is the same version.
  const frame = () => document.querySelector("iframe");
  const first = await vi.waitFor(() => frame() ?? Promise.reject(new Error("no frame yet")));
  expect(screen.queryByText("A new version is ready")).toBeNull();
  fake.pages.get.mockResolvedValue(at(2));
  // Read again as when the window gets the focus back.
  await client.invalidateQueries();
  expect(await screen.findByText("A new version is ready")).toBeTruthy();
  expect(frame()).toBe(first);
  await user.click(screen.getByRole("button", { name: "Reload" }));
  await vi.waitFor(() => expect(frame()).not.toBe(first));
  expect(screen.queryByText("A new version is ready")).toBeNull();
});

test("a built page runs as soon as it is opened, alone in its frame, with the approved scripts only", async () => {
  fake.pages.get.mockResolvedValue({
    id: "page_1",
    ownerId: null,
    title: "Refunds",
    built: { version: 1, code: "<p>Refunds</p><script>go()</script>", by: "Support agent" },
    widgets: [],
  });
  show("en", OnePage);
  expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Refunds");
  expect(screen.getByText("Built by Support agent. Don't enter passwords or secrets in it.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Add widget" })).toBeNull();
  const frame = await vi.waitFor(() => document.querySelector("iframe") ?? Promise.reject(new Error("no frame yet")));
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.srcdoc).toMatch(/script-src 'nonce-[^']+' 'sha256-[^']+';/);
});
