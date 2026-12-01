// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  retainSearchParams: () => () => ({}),
  useNavigate: () => vi.fn(),
}));
// What sits around the navigation, which this test doesn't read.
vi.mock("./NotificationsBell.tsx", () => ({ NotificationsBell: () => null }));
vi.mock("./UserMenu.tsx", () => ({ UserMenu: () => null }));
vi.mock("./WorkspaceSwitcher.tsx", () => ({ WorkspaceSwitcherSlot: () => null }));
vi.mock("./NewPageRow.tsx", () => ({ NewPageRow: () => null }));
const { Sidebar } = await import("./Sidebar.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("Spending follows Harnesses in the Settings group, in both languages", async () => {
  for (const [language, harnesses, spending] of [
    ["en", "Harnesses", "Spending"],
    ["fr", "Harnais", "Dépenses"],
  ] as const) {
    fake.workspace.managed.mockResolvedValue([]);
    fake.pages.list.mockResolvedValue([]);
    render(
      <I18nextProvider i18n={createI18n(language)}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <Sidebar user={{ name: "Ada", email: "ada@example.com", language }} onNavigate={() => {}} />
        </QueryClientProvider>
      </I18nextProvider>,
    );
    const links = within(screen.getByRole("navigation")).getAllByRole("link");
    const names = links.map((l) => l.textContent);
    expect(names[names.indexOf(harnesses) + 1]).toBe(spending);
    expect(links[names.indexOf(spending)]!.getAttribute("href")).toBe("/settings/spending");
    cleanup();
  }
});
