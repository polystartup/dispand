// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { ChatSessions } from "../../lib/chat-sessions.tsx";
import { failing } from "../../shell/fixture.tsx";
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
  failing.notice = false;
});

function show(language: "en" | "fr") {
  fake.pages.list.mockResolvedValue([]);
  fake.questions.count.mockResolvedValue({ count: 0 });
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ChatSessionsContext.Provider value={new ChatSessions()}>
          <Sidebar user={{ name: "Ada", email: "ada@example.com", language }} onNavigate={() => {}} onSearch={() => {}} />
        </ChatSessionsContext.Provider>
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

test.each([
  { language: "en", notice: "Fixture notice" },
  { language: "fr", notice: "Avis de la fixture" },
] as const)("the shell's notice shows in the $language sidebar, before the navigation", ({ language, notice }) => {
  show(language);
  const shown = screen.getByRole("note");
  expect(shown.textContent).toBe(notice);
  expect(shown.compareDocumentPosition(screen.getByRole("navigation")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("a failing shell notice leaves the sidebar without it", () => {
  failing.notice = true;
  vi.spyOn(console, "error").mockImplementation(() => {});
  show("en");
  expect(screen.queryByRole("note")).toBeNull();
  expect(screen.getByRole("navigation")).toBeTruthy();
});
