// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { createQueryClient } from "../../lib/query-client.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const workspace = { role: "manager" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));
const { ClosedPages } = await import("./ClosedPages.tsx");

afterEach(cleanup);

const show = () => {
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ClosedPages />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return userEvent.setup();
};

test("whoever oversees private items reads that another person's private page is there, its kind and date, and may delete it; a member reads nothing", async () => {
  fake.pages.closed.mockResolvedValue([
    { id: "page_9", access: "private" as const, built: false, owner: { name: "Ann" }, createdAt: new Date("2026-12-01T10:00:00Z") },
    { id: "page_8", access: "private" as const, built: true, owner: null, createdAt: new Date("2026-12-02T10:00:00Z") },
  ]);
  fake.pages.delete.mockResolvedValue(undefined as never);
  const user = show();
  expect(await screen.findByText("Private page, Ann's")).toBeTruthy();
  expect(screen.getByText("Private page, someone's")).toBeTruthy();
  expect(screen.getByText("Widgets · Made Dec 1, 2026")).toBeTruthy();
  expect(screen.getByText("Built by an agent · Made Dec 2, 2026")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Delete Ann's private page" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete Ann's private page?" });
  expect(within(dialog).getByText("It is deleted with its widgets or its versions, for Ann too. This can't be undone.")).toBeTruthy();
  expect(fake.pages.delete).not.toHaveBeenCalled();
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(fake.pages.delete.mock.calls[0]?.[0]).toEqual({ id: "page_9" }));

  cleanup();
  fake.pages.closed.mockClear();
  workspace.role = "member";
  show();
  expect(fake.pages.closed).not.toHaveBeenCalled();
});

test("the delete dialog closes with Escape or Cancel and deletes nothing", async () => {
  workspace.role = "manager";
  fake.pages.closed.mockResolvedValue([
    { id: "page_9", access: "private" as const, built: false, owner: { name: "Ann" }, createdAt: new Date("2026-12-01T10:00:00Z") },
  ]);
  fake.pages.delete.mockClear();
  const user = show();
  await user.click(await screen.findByRole("button", { name: "Delete Ann's private page" }));
  await screen.findByRole("dialog");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await user.click(screen.getByRole("button", { name: "Delete Ann's private page" }));
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(fake.pages.delete).not.toHaveBeenCalled();
});

test("a delete that fails says why and keeps the page; Cancel and Escape close the confirmation without deleting", async () => {
  workspace.role = "manager";
  fake.pages.closed.mockResolvedValue([
    { id: "page_9", access: "private" as const, built: false, owner: { name: "Ann" }, createdAt: new Date("2026-12-01T10:00:00Z") },
  ]);
  fake.pages.delete.mockReset();
  fake.pages.delete.mockRejectedValue(new Error("This page doesn't exist"));
  const user = show();
  await user.click(await screen.findByRole("button", { name: "Delete Ann's private page" }));
  let dialog = await screen.findByRole("dialog", { name: "Delete Ann's private page?" });
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("This page doesn't exist");
  expect(screen.getByText("Private page, Ann's")).toBeTruthy();

  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Delete Ann's private page" }));
  dialog = await screen.findByRole("dialog", { name: "Delete Ann's private page?" });
  expect(within(dialog).queryByRole("alert")).toBeNull();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(fake.pages.delete).toHaveBeenCalledTimes(1);
});

test("another person's Custom page is a restricted one, by its row and its delete", async () => {
  workspace.role = "manager";
  fake.pages.closed.mockResolvedValue([{ id: "page_7", access: "custom", built: false, owner: { name: "Ann" }, createdAt: new Date("2026-12-01T10:00:00Z") }]);
  const user = show();
  expect(await screen.findByText("Restricted page, Ann's")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Delete Ann's restricted page" }));
  expect(await screen.findByRole("dialog", { name: "Delete Ann's restricted page?" })).toBeTruthy();
});
