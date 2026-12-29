// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { ChatSessions } from "../../lib/chat-sessions.tsx";
import { ChatSessionsContext } from "../../lib/chat-sessions-context.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, params, className, children }: { className?: string; to: string; params?: { pageId: string }; children: React.ReactNode }) => (
    <a className={className} href={params ? to.replace("$pageId", params.pageId) : to}>
      {children}
    </a>
  ),
  retainSearchParams: () => () => ({}),
  useNavigate: () => vi.fn(),
}));
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "Acme", role: "reader", permissions: permissionsAt("reader") },
  }),
}));
vi.mock("./UserMenu.tsx", () => ({ UserMenu: () => null }));
const { Sidebar } = await import("./Sidebar.tsx");

afterEach(cleanup);

test.each([
  { language: "en", data: "Data", pages: "Pages" },
  { language: "fr", data: "Données", pages: "Pages" },
] as const)("the $language sidebar of a Read-only person has Data and Pages, and asks for nothing else", ({ language, data, pages }) => {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={new QueryClient()}>
        <ChatSessionsContext.Provider value={new ChatSessions()}>
          <Sidebar user={{ name: "Ada", email: "ada@example.com", language }} onNavigate={() => {}} onSearch={() => {}} />
        </ChatSessionsContext.Provider>
      </QueryClientProvider>
    </I18nextProvider>,
  );
  const nav = screen.getByRole("navigation");
  expect([...nav.querySelectorAll("a,button")].map((el) => [el.textContent, el.getAttribute("href")])).toEqual([
    [data, "/settings/data"],
    [pages, "/settings/pages"],
  ]);
  expect(screen.queryByRole("button", { name: /search|rechercher/i })).toBeNull();
  for (const refused of [fake.questions.count, fake.runs.conversations, fake.pages.list]) expect(refused).not.toHaveBeenCalled();
});
