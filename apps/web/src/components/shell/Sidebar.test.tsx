// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { ChatSessions } from "../../lib/chat-sessions.tsx";
import { ChatSessionsContext } from "../../lib/chat-sessions-context.ts";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, params, children }: { to: string; params?: { pageId: string }; children: React.ReactNode }) => (
    <a href={params ? to.replace("$pageId", params.pageId) : to}>{children}</a>
  ),
  retainSearchParams: () => () => ({}),
  useNavigate: () => navigate,
}));
vi.mock("./UserMenu.tsx", () => ({ UserMenu: () => null }));
vi.mock("./SidebarConversations.tsx", () => ({ SidebarConversations: () => <section aria-label="Conversations" /> }));
const { Sidebar } = await import("./Sidebar.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test.each([
  { language: "en", home: "Home", inbox: "Inbox", add: "Add page", fresh: "New conversation", search: "Search workspace" },
  {
    language: "fr",
    home: "Accueil",
    inbox: "Boîte de réception",
    add: "Ajouter une page",
    fresh: "Nouvelle conversation",
    search: "Rechercher dans l’espace de travail",
  },
] as const)("the $language sidebar puts custom pages after Inbox and opens search", async ({ language, home, inbox, add, fresh, search }) => {
  fake.pages.list.mockResolvedValue([{ id: "page_1", title: "Support", kind: "page" }] as never);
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
          <Sidebar user={{ name: "Ada", email: "ada@example.com", language }} onNavigate={onNavigate} onSearch={onSearch} clearAction={() => {}} />
        </ChatSessionsContext.Provider>
      </QueryClientProvider>
    </I18nextProvider>,
  );
  const nav = within(screen.getByRole("navigation"));
  await nav.findByRole("link", { name: "Support" });
  expect([...screen.getByRole("navigation").querySelectorAll("button,a")].map((el) => el.textContent)).toEqual([fresh, home, inbox + "2", "Support", add]);
  await user.click(screen.getByRole("button", { name: search, exact: true }));
  expect(onSearch).toHaveBeenCalledOnce();
  await user.click(nav.getByRole("button", { name: fresh }));
  expect(onNavigate).toHaveBeenCalledOnce();
  expect(navigate).toHaveBeenCalledWith({ to: "/assistant", search: { run: "new" } });
  expect(sessions.get("assistant:stem", { runId: null, onRunStarted: () => {} })).not.toBe(original);
  expect(sessions.get("assistant:other", { runId: null, onRunStarted: () => {} })).toBe(other);
});
