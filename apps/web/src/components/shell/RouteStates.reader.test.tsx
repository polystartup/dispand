// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  useRouter: () => null,
}));
const { ReaderCantOpen, readerMay } = await import("./RouteStates.tsx");

afterEach(cleanup);

test.each([
  { language: "en", title: "You can’t open this", text: "Read-only access opens Data and Pages only.", go: "Go to Data" },
  {
    language: "fr",
    title: "Vous ne pouvez pas ouvrir ceci",
    text: "L’accès en lecture seule ouvre uniquement les Données et les Pages.",
    go: "Aller aux Données",
  },
] as const)("the $language state for what a Read-only person can't open says so and leads to Data", ({ language, title, text, go }) => {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <ReaderCantOpen />
    </I18nextProvider>,
  );
  expect(screen.getByRole("heading", { name: title })).toBeTruthy();
  expect(screen.getByText(text)).toBeTruthy();
  expect(screen.getByRole("link", { name: go }).getAttribute("href")).toBe("/settings/data");
});

test("a Read-only person may open Data, a table, Pages, a page, their profile, Connected apps and pairing, nothing else", () => {
  for (const path of ["/settings/data", "/settings/data/tbl_1", "/settings/pages", "/p/page_1", "/profile", "/settings/connected-apps", "/pair"])
    expect(readerMay(path)).toBe(true);
  for (const path of ["/assistant", "/inbox", "/settings/agents", "/settings/people", "/settings/database", "/work", "/usage", "/profiles"])
    expect(readerMay(path)).toBe(false);
});
