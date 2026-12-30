// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { ChatSessions } from "../../lib/chat-sessions.tsx";
import { ChatSessionsContext } from "../../lib/chat-sessions-context.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params,
    search,
    onClick,
    className,
    children,
  }: {
    className?: string;
    to: string;
    params?: { pageId: string };
    search?: { run: string };
    onClick?: (event: React.MouseEvent) => void;
    children: React.ReactNode;
  }) => (
    <a
      className={className}
      href={(params ? to.replace("$pageId", params.pageId) : to) + (search ? `?run=${search.run}` : "")}
      onClick={(event) => {
        // jsdom doesn't navigate.
        event.preventDefault();
        onClick?.(event);
      }}
    >
      {children}
    </a>
  ),
  retainSearchParams: () => () => ({}),
  useNavigate: () => vi.fn(),
}));
vi.mock("./UserMenu.tsx", () => ({ UserMenu: () => null }));
vi.mock("./SidebarConversations.tsx", () => ({ SidebarConversations: () => <section aria-label="Conversations" /> }));
const { Sidebar } = await import("./Sidebar.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test.each([
  { language: "en", inbox: "Inbox", fresh: "New conversation", search: "Search workspace" },
  {
    language: "fr",
    inbox: "Boîte de réception",
    fresh: "Nouvelle conversation",
    search: "Rechercher dans l’espace de travail",
  },
] as const)(
  "the $language sidebar puts the pinned pages after Inbox, in the order they were pinned, and opens search",
  async ({ language, inbox, fresh, search }) => {
    fake.pages.list.mockResolvedValue([
      { id: "page_1", title: "Support", access: "private", built: false, builtBy: null, builtById: null, edits: true, pinnedAt: new Date("2026-12-02") },
      { id: "page_2", title: "Drafts", access: "private", built: false, builtBy: null, builtById: null, edits: true, pinnedAt: null },
      { id: "page_3", title: "Orders", access: "private", built: false, builtBy: null, builtById: null, edits: true, pinnedAt: new Date("2026-12-01") },
    ]);
    fake.questions.count.mockResolvedValue({ count: 2 });
    const sessions = new ChatSessions();
    const original = sessions.get("assistant:stem", { runId: null, assistantAgentId: "stem", onRunStarted: () => {} });
    const other = sessions.get("assistant:other", { runId: null, onRunStarted: () => {} });
    const user = userEvent.setup();
    const onSearch = vi.fn();
    const onNavigate = vi.fn();
    render(
      <I18nextProvider i18n={createI18n(language)}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <ChatSessionsContext.Provider value={sessions}>
            <Sidebar user={{ name: "Ada", email: "ada@example.com", language }} onNavigate={onNavigate} onSearch={onSearch} />
          </ChatSessionsContext.Provider>
        </QueryClientProvider>
      </I18nextProvider>,
    );
    expect(screen.getByRole("img", { name: "Dispand" })).toBeTruthy();
    const nav = within(screen.getByRole("navigation"));
    await nav.findByRole("link", { name: "Support" });
    expect([...screen.getByRole("navigation").querySelectorAll("button,a")].map((el) => el.textContent)).toEqual([fresh, inbox + " 2", "Orders", "Support"]);
    expect(nav.queryByRole("heading", { name: "Pages" })).toBeNull();
    await user.click(screen.getByRole("button", { name: search }));
    expect(onSearch).toHaveBeenCalledOnce();
    // A link: a click before the page is hydrated still goes there.
    const start = nav.getByRole("link", { name: fresh });
    expect(start.getAttribute("href")).toBe("/assistant?run=new");
    // Opened in another tab, it leaves this tab's conversation alone.
    await user.keyboard("{Control>}");
    await user.click(start);
    await user.keyboard("{/Control}");
    expect(onNavigate).not.toHaveBeenCalled();
    expect(sessions.get("assistant:stem", { runId: null, onRunStarted: () => {} })).toBe(original);
    await user.click(start);
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(sessions.get("assistant:stem", { runId: null, onRunStarted: () => {} })).not.toBe(original);
    expect(sessions.get("assistant:other", { runId: null, onRunStarted: () => {} })).toBe(other);
  },
);

test("a page pinned while the sidebar is shown opens its space; those pinned before it loaded just show", async () => {
  const page = { access: "private", built: false, builtBy: null, builtById: null, edits: true } as const;
  fake.pages.list.mockResolvedValue([{ ...page, id: "page_1", title: "Weekly report", pinnedAt: new Date("2026-12-01") }]);
  fake.questions.count.mockResolvedValue({ count: 0 });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={client}>
        <ChatSessionsContext.Provider value={new ChatSessions()}>
          <Sidebar user={{ name: "Ada", email: "ada@example.com", language: "en" }} onNavigate={() => {}} onSearch={() => {}} />
        </ChatSessionsContext.Provider>
      </QueryClientProvider>
    </I18nextProvider>,
  );
  const nav = within(screen.getByRole("navigation"));
  expect((await nav.findByRole("link", { name: "Weekly report" })).className).not.toContain("row-open");
  fake.pages.list.mockResolvedValue([
    { ...page, id: "page_1", title: "Weekly report", pinnedAt: new Date("2026-12-01") },
    { ...page, id: "page_2", title: "Editorial calendar", pinnedAt: new Date("2026-12-02") },
  ]);
  await client.invalidateQueries();
  const added = await nav.findByRole("link", { name: "Editorial calendar" });
  // With reduced motion, the row is simply there.
  expect(added.className).toContain("motion-safe:animate-[row-open_230ms");
  expect(nav.getByRole("link", { name: "Weekly report" }).className).not.toContain("row-open");
});
