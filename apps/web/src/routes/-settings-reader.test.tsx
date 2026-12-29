// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../test/permissions.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
vi.mock("../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: "reader", permissions: permissionsAt("reader") },
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: () => unknown }) => ({ options, useSearch: () => ({}), useNavigate: () => vi.fn() }),
  Link: ({ children, to }: { children: unknown; to: string }) => <a href={to}>{children as string}</a>,
  useNavigate: () => vi.fn(),
  useRouter: () => null,
}));
const { createI18n } = await import("../lib/i18n.ts");
const { ChatSessions } = await import("../lib/chat-sessions.tsx");
const { ChatSessionsContext } = await import("../lib/chat-sessions-context.ts");
const { Route: Data } = await import("./_app.settings.data.index.tsx");
const { Route: Pages } = await import("./_app.settings.pages.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function show(Route: unknown, language: "en" | "fr") {
  const Page = (Route as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ChatSessionsContext.Provider value={new ChatSessions()}>
          <Page />
        </ChatSessionsContext.Provider>
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

test.each([
  {
    language: "en",
    heading: "Data",
    banner: "You have read-only access. Ask a manager if you need to change something.",
    empty: "A manager or member can create one.",
  },
  {
    language: "fr",
    heading: "Données",
    banner: "Vous avez un accès en lecture seule. Demandez à un gestionnaire si vous devez modifier quelque chose.",
    empty: "Un gestionnaire ou un membre peut en créer une.",
  },
] as const)(
  "the $language Data list of a Read-only person opens with the banner, and offers no table to make",
  async ({ language, heading, banner, empty }) => {
    fake.tables.list.mockResolvedValue([{ id: "t1", name: "Clients", rowCount: 2, plugin: null }] as never);
    show(Data, language);
    await screen.findByText("Clients");
    expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
    // Plain text, no live region, the first text after the heading.
    const text = screen.getByText(banner);
    expect(text.closest("[role=status],[role=alert],[aria-live]")).toBeNull();
    expect(screen.getByRole("heading", { name: heading }).closest("header")!.parentElement!.nextElementSibling).toBe(text);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
    cleanup();
    fake.tables.list.mockResolvedValue([]);
    show(Data, language);
    expect(await screen.findByText(empty)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  },
);

test("the Pages list of a Read-only person has no way to ask for or make a page", async () => {
  fake.pages.list.mockResolvedValue([]);
  show(Pages, "en");
  expect(await screen.findByText("A manager or member can create one.")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});
