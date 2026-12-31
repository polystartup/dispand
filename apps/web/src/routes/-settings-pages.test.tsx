// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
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
import { agentRow, tableView } from "../test/fixtures.ts";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
vi.mock("../components/data/Grid.tsx", () => ({ Grid: () => null }));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<object>()),
  createFileRoute: () => (options: { component: () => unknown }) => ({
    options,
    useParams: () => ({ pageId: "page_1", tableId: "table_1" }),
    useRouteContext: () => ({ user: { id: "user_1" } }),
    useSearch: () => ({}),
  }),
  Link: ({ to, params, children }: { to: string; params?: { pageId: string }; children: React.ReactNode }) => (
    <a href={to.replace("$pageId", params?.pageId ?? "")}>{children}</a>
  ),
  useNavigate: () => navigate,
}));
const { failedRead } = await import("../test/failed-read.ts");
const { orpc } = await import("../lib/api.ts");
const { Route } = await import("./_app.settings.pages.tsx");
const { Route: Help } = await import("./_app.help.tsx");
const { Route: Table } = await import("./_app.settings.data.$tableId.tsx");
const { Route: OnePage } = await import("./_app.p.$pageId.tsx");

type Page = Awaited<ReturnType<typeof fake.pages.list>>[number];
let pages: Page[];
const newAssistantConversation = vi.fn<ChatSessions["newAssistantConversation"]>();
beforeEach(() => {
  pages = [
    { id: "page_1", title: "Support", access: "private", built: false, builtBy: null, builtById: null, edits: true, pinnedAt: new Date() },
    { id: "page_2", title: "Orders", access: "private", built: false, builtBy: null, builtById: null, edits: true, pinnedAt: null },
  ];
  fake.pages.list.mockImplementation(async () => pages);
  fake.pages.closed.mockResolvedValue([]);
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

test("a page's tab is named after its heading, in the reader's language, and only while it is open", async () => {
  show();
  expect(document.title).toBe("Pages · Dispand");
  cleanup();
  expect(document.title).toBe("Dispand");
  show("fr", Help);
  expect(document.title).toBe("Aide · Dispand");
});

test("a table's tab drops its name once the table can't be read anymore", async () => {
  fake.tables.get.mockResolvedValueOnce(tableView({ name: "Customers" })).mockRejectedValue(new ORPCError("NOT_FOUND", { message: "Not found" }));
  show("en", Table);
  await screen.findByDisplayValue("Customers");
  expect(document.title).toBe("Customers · Dispand");
  await client.invalidateQueries();
  expect((await screen.findByRole("alert")).textContent).toBe("This table doesn't exist or you can't open it.Go to Data");
  expect(document.title).toBe("Dispand");
});

test("a table's tab keeps its name while a failed read leaves the table on the page", async () => {
  fake.tables.get.mockResolvedValueOnce(tableView({ name: "Customers" })).mockRejectedValue(new Error("offline"));
  show("en", Table);
  await screen.findByDisplayValue("Customers");
  await failedRead(client, orpc.tables.get.key());
  expect(screen.getByDisplayValue("Customers")).toBeTruthy();
  expect(document.title).toBe("Customers · Dispand");
});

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
  expect(document.querySelector('[data-illustration="pages"]')).toBeTruthy();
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

test("someone who may only view a page gets no Add widget, Edit, Rename or Delete; its pin stays theirs", async () => {
  fake.pages.get.mockResolvedValue({ id: "page_1", ownerId: "user_2", title: "Support", edits: false, built: null, widgets: [] });
  const user = show("en", OnePage);
  expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Support");
  expect(screen.getByText("Nothing here yet")).toBeTruthy();
  expect(screen.queryByText("Add a widget to start a workflow from this page.")).toBeNull();
  expect(screen.queryByRole("button", { name: "Add widget" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Options for Support" }));
  expect((await screen.findAllByRole("menuitem")).map((m) => m.textContent?.trim())).toEqual([expect.stringMatching(/^(Pin to sidebar|Unpin)$/)]);
});

test("a page shows its title, renamed in place from its menu; one that is gone says so", async () => {
  fake.pages.get.mockResolvedValue({ id: "page_1", ownerId: "user_1", title: "Support", edits: true, built: null, widgets: [] });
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

test("each page says who has access to it, and who built it; one is deleted for everyone", async () => {
  pages = [
    { id: "page_1", title: "Refunds", access: "workspace", built: true, builtBy: "Support agent", builtById: "agent_1", edits: true, pinnedAt: null },
    { id: "page_2", title: "Stock", access: "workspace", built: true, builtBy: null, builtById: null, edits: true, pinnedAt: null },
    { id: "page_3", title: "Desk", access: "private", built: false, builtBy: null, builtById: null, edits: true, pinnedAt: null },
  ];
  const user = show();
  expect(await screen.findByText("Built by Support agent · Workspace")).toBeTruthy();
  expect(screen.getByText("Built by an agent · Workspace")).toBeTruthy();
  expect(screen.getByText("Widgets · Private")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Options for Refunds" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
  expect((await screen.findByRole("dialog", { name: "Delete “Refunds” for everyone?" })).textContent).toContain("The rows in your tables stay.");
});

test("a page is asked of Stem, and a change of one, of the agent that built it while it can make pages", async () => {
  pages = [{ id: "page_1", title: "Refunds", access: "workspace", built: true, builtBy: "Builder", builtById: "agent_1", edits: true, pinnedAt: null }];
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
  expect(newAssistantConversation).toHaveBeenLastCalledWith("agent_1", "Change the page “Refunds”: ");
  expect(navigate).toHaveBeenLastCalledWith({ to: "/assistant", search: { run: "new", agent: "agent_1" } });
  await user.click(screen.getByRole("button", { name: "Ask an agent for a page" }));
  await vi.waitFor(() => expect(newAssistantConversation).toHaveBeenLastCalledWith(undefined, "Build a page that "));
  expect(navigate).toHaveBeenLastCalledWith({ to: "/assistant", search: { run: "new" } });
  cleanup();

  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", bundles: [] })]);
  show();
  await change();
  await vi.waitFor(() => expect(newAssistantConversation).toHaveBeenCalledTimes(3));
  expect(newAssistantConversation).toHaveBeenLastCalledWith(undefined, "Change the page “Refunds”: ");
});

test("an open page keeps its version until its reader takes the new one", async () => {
  const at = (version: number) => ({
    id: "page_1",
    ownerId: null,
    title: "Refunds",
    edits: true,
    built: { version, code: `<p>Version ${version}</p>`, tableGone: false },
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

/** Two versions of the page, the latest first: the first one adds rows to Orders. */
const twoVersions = () => {
  const version = (n: number, powers: object) => ({
    version: n,
    createdAt: new Date(2026, 0, n, 9, 30),
    approvedBy: n === 1 ? "Pat" : null,
    page: {
      tool: "pages_build",
      input: { powers },
      shown: { starts: [] },
      used: false,
      pending: false,
      failed: false,
      refs: [],
      creates: null,
      createdId: null,
    },
  });
  return { versions: [version(2, {}), version(1, { addRows: ["table_1"] })], names: { table_1: { kind: "table" as const, name: "Orders" } } };
};

test("going back to a version says who approved it and what it may do, from the list of pages", async () => {
  pages = [{ id: "page_1", title: "Refunds", access: "workspace", built: true, builtBy: "Builder", builtById: "agent_1", edits: true, pinnedAt: null }];
  fake.pages.versions.mockResolvedValue(twoVersions());
  const user = show();
  await user.click(await screen.findByRole("button", { name: "Options for Refunds" }));
  await user.click(await screen.findByRole("menuitem", { name: "Versions" }));
  const list = within(await screen.findByRole("dialog", { name: "Versions of Refunds" }));
  const [latest, first] = await list.findAllByRole("listitem");
  expect(latest!.textContent).toContain("In use");
  expect(latest!.textContent).toContain("Approved by someone who was removed");
  expect(first!.textContent).toContain("Approved by Pat");
  expect(list.getAllByRole("button", { name: /^Use the version of/ })).toHaveLength(1);
  await user.click(list.getByRole("button", { name: /^Use the version of Jan 1, 2026/ }));
  const confirm = within(await screen.findByRole("dialog", { name: /^Use the version of Jan 1, 2026/ }));
  expect(confirm.getByText("Add rows to Orders")).toBeTruthy();
  expect(confirm.getByText(/Anyone in this workspace/)).toBeTruthy();
  expect(fake.pages.restore).not.toHaveBeenCalled();

  // Back in the tab, what it may do is read again; the choice stays the one made when version 2 was in use.
  const now = twoVersions();
  fake.pages.versions.mockResolvedValue({
    versions: [{ ...now.versions[0]!, version: 3 }, ...now.versions],
    names: { table_1: { kind: "table" as const, name: "Invoices" } },
  });
  document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  expect(await confirm.findByText("Add rows to Invoices")).toBeTruthy();

  // Another version came in meanwhile: it says so, and they choose again from the list.
  fake.pages.restore.mockRejectedValueOnce(Object.assign(new Error("changed"), { code: "CONFLICT" }));
  await user.click(confirm.getByRole("button", { name: "Use this version" }));
  expect((await screen.findByRole("alert")).textContent).toContain("The page may have changed");
  expect(fake.pages.restore.mock.lastCall![0]).toEqual({ id: "page_1", version: 1, latest: 2 });
  fake.pages.restore.mockResolvedValue({ version: 4 });
  await user.click(screen.getByRole("button", { name: /^Use the version of Jan 1, 2026/ }));
  await user.click(screen.getByRole("button", { name: "Use this version" }));
  expect(fake.pages.restore.mock.lastCall![0]).toEqual({ id: "page_1", version: 1, latest: 3 });
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Options for Refunds" })));
});

test("someone who may only view a built page whose table was deleted is told so, with no way to fix it offered", async () => {
  pages = [{ id: "page_1", title: "Refunds", access: "custom", built: true, builtBy: "Builder", builtById: "agent_1", edits: false, pinnedAt: null }];
  fake.pages.get.mockResolvedValue({
    id: "page_1",
    ownerId: "user_2",
    title: "Refunds",
    edits: false,
    built: { version: 2, code: "<p>Version 2</p>", tableGone: true },
    widgets: [],
  });
  show("en", OnePage);
  expect(await screen.findByText("This page uses a table that was deleted.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Ask for a fix" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Use the previous version" })).toBeNull();
});

test("a page whose table was deleted says so, and goes back to the version before, which runs at once", async () => {
  const at = (version: number, tableGone: boolean) => ({
    id: "page_1",
    ownerId: null,
    title: "Refunds",
    edits: true,
    built: { version, code: `<p>Version ${version}</p>`, tableGone },
    widgets: [],
  });
  pages = [{ id: "page_1", title: "Refunds", access: "workspace", built: true, builtBy: "Builder", builtById: "agent_1", edits: true, pinnedAt: null }];
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", bundles: ["configure"] })]);
  fake.pages.get.mockResolvedValue(at(2, true));
  fake.pages.versions.mockResolvedValue(twoVersions());
  const user = show("fr", OnePage);
  expect(await screen.findByText("Cette page utilise une table qui a été supprimée.")).toBeTruthy();
  const first = await vi.waitFor(() => document.querySelector("iframe") ?? Promise.reject(new Error("no frame yet")));
  await user.click(screen.getByRole("button", { name: "Demander une correction" }));
  expect(newAssistantConversation).toHaveBeenLastCalledWith("agent_1", "Corrige la page « Refunds », elle contient une erreur : ");

  await user.click(screen.getByRole("button", { name: "Utiliser la version précédente" }));
  const confirm = within(await screen.findByRole("dialog", { name: /^Utiliser la version du 1er janv. 2026/ }));
  fake.pages.restore.mockRejectedValueOnce(Object.assign(new Error("changed"), { code: "CONFLICT" }));
  await user.click(confirm.getByRole("button", { name: "Utiliser cette version" }));
  expect((await screen.findByRole("alert")).textContent).toContain("La page a peut-être changé");
  await user.click(screen.getByRole("button", { name: /^Utiliser la version du 1er janv. 2026/ }));
  fake.pages.restore.mockImplementation(async () => {
    fake.pages.get.mockResolvedValue(at(3, false));
    return { version: 3 };
  });
  await user.click(confirm.getByRole("button", { name: "Utiliser cette version" }));
  expect(fake.pages.restore.mock.lastCall![0]).toEqual({ id: "page_1", version: 1, latest: 2 });
  await vi.waitFor(() => expect(document.querySelector("iframe")).not.toBe(first));
  expect(screen.queryByText("Une nouvelle version est prête")).toBeNull();
  expect(screen.queryByText("Cette page utilise une table qui a été supprimée.")).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }).closest("header")));

  // Someone else's version came in right after the one they chose: it waits for them, as any does.
  const shown = document.querySelector("iframe");
  await user.click(screen.getByRole("button", { name: "Options de Refunds" }));
  await user.click(await screen.findByRole("menuitem", { name: "Versions" }));
  await user.click(await screen.findByRole("button", { name: /^Utiliser la version du 1er janv. 2026/ }));
  fake.pages.restore.mockImplementation(async () => {
    fake.pages.get.mockResolvedValue(at(5, false));
    return { version: 4 };
  });
  await user.click(await screen.findByRole("button", { name: "Utiliser cette version" }));
  expect(await screen.findByText("Une nouvelle version est prête")).toBeTruthy();
  expect(document.querySelector("iframe")).toBe(shown);
});

test("a built page runs as soon as it is opened, alone in its frame, with the approved scripts only", async () => {
  fake.pages.get.mockResolvedValue({
    id: "page_1",
    ownerId: null,
    title: "Refunds",
    edits: true,
    built: { version: 1, code: "<p>Refunds</p><script>go()</script>", tableGone: false },
    widgets: [],
  });
  show("en", OnePage);
  const title = await screen.findByRole("heading", { level: 1 });
  expect(title.textContent).toBe("Refunds");
  // On a phone the title stays a visible line, not screen-reader-only text.
  expect(title.className).not.toContain("sr-only");
  expect(document.title).toBe("Refunds · Dispand");
  expect(screen.queryByRole("button", { name: "Add widget" })).toBeNull();
  const frame = await vi.waitFor(() => document.querySelector("iframe") ?? Promise.reject(new Error("no frame yet")));
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.srcdoc).toMatch(/script-src 'nonce-[^']+' 'sha256-[^']+';/);
});
