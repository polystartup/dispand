// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import "../test/jsdom-shims.ts";
import { createI18n } from "../lib/i18n.ts";
import { createQueryClient } from "../lib/query-client.ts";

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
beforeEach(() => {
  pages = [
    { id: "page_1", title: "Support", pinnedAt: new Date() },
    { id: "page_2", title: "Orders", pinnedAt: null },
  ];
  fake.pages.list.mockImplementation(async () => pages);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function show(language: "en" | "fr" = "en", route: unknown = Route) {
  const Page = (route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Page />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return userEvent.setup();
}

test("lists the person's pages, and pins one", async () => {
  const user = show();
  expect((await screen.findByRole("link", { name: "Support" })).getAttribute("href")).toBe("/p/page_1");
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
  await user.click(screen.getByRole("button", { name: "New page" }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "New page" }));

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
  fake.pages.get.mockResolvedValue({ id: "page_1", ownerId: "user_1", title: "Support", widgets: [] });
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
