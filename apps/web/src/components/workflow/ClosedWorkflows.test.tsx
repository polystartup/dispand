// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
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
const { ClosedWorkflows } = await import("./ClosedWorkflows.tsx");

beforeEach(() => {
  workspace.role = "manager";
  fake.workflows.closed.mockReset().mockResolvedValue([
    { id: "wf_9", owner: { name: "Ann" }, createdAt: new Date("2026-12-01T09:00:00Z"), running: true },
    { id: "wf_8", owner: null, createdAt: new Date("2026-12-01T09:00:00Z"), running: false },
  ]);
  fake.workflows.stopClosed.mockReset().mockResolvedValue(undefined as never);
  fake.workflows.delete.mockReset().mockResolvedValue(undefined as never);
});
afterEach(cleanup);

const show = () => {
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ClosedWorkflows />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return userEvent.setup();
};

test("whoever oversees private items reads that another person's private workflow is there and whose, stops its runs and deletes it", async () => {
  const user = show();
  expect(await screen.findByText("Private workflow, Ann's")).toBeTruthy();
  expect(screen.getByText("Private workflow, someone's")).toBeTruthy();
  expect(screen.getByText("A run is going")).toBeTruthy();
  // Only a workflow with a run going offers to stop it.
  expect(screen.queryByRole("button", { name: "Stop the runs of someone's private workflow" })).toBeNull();
  fake.workflows.closed.mockResolvedValue([{ id: "wf_9", owner: { name: "Ann" }, createdAt: new Date("2026-12-01T09:00:00Z"), running: false }]);
  await user.click(screen.getByRole("button", { name: "Stop the runs of Ann's private workflow" }));
  expect(fake.workflows.stopClosed.mock.calls[0]?.[0]).toEqual({ id: "wf_9" });
  await waitFor(() => expect(screen.queryByText("A run is going")).toBeNull());

  await user.click(screen.getByRole("button", { name: "Delete Ann's private workflow" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete Ann's private workflow?" });
  expect(within(dialog).getByText(/^It is deleted with its schedule and its buttons on pages, for Ann too\./)).toBeTruthy();
  expect(fake.workflows.delete).not.toHaveBeenCalled();
  fake.workflows.closed.mockResolvedValue([{ id: "wf_8", owner: null, createdAt: new Date("2026-12-01T09:00:00Z"), running: false }]);
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(fake.workflows.delete.mock.calls[0]?.[0]).toEqual({ id: "wf_9" }));
  await waitFor(() => expect(screen.queryByText("Private workflow, Ann's")).toBeNull());
  // The focus stays in the list, not on the deleted row's Delete, gone with it.
  await waitFor(() => expect(document.activeElement).toBe(screen.getByText("Private workflow, someone's").closest("[tabindex='-1']")));
});

test("one on a list they aren't on reads as restricted, with when it was made, and is deleted the same way", async () => {
  fake.workflows.closed.mockResolvedValue([
    { id: "wf_7", owner: { name: "Ann" }, createdAt: new Date("2026-12-01T09:00:00Z"), running: false, restricted: true },
  ]);
  const user = show();
  expect(await screen.findByText("Restricted workflow, Ann's")).toBeTruthy();
  expect(screen.getByText(/^Made /)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Delete Ann's restricted workflow" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete Ann's restricted workflow?" });
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(fake.workflows.delete.mock.calls[0]?.[0]).toEqual({ id: "wf_7" }));
});

test("refusals are said as the server says them: a stop, and a delete while a run is going, which keeps the workflow", async () => {
  fake.workflows.stopClosed.mockRejectedValue(new Error("This workflow doesn't exist"));
  fake.workflows.delete.mockRejectedValue(new Error("Stop its runs first"));
  const user = show();
  await user.click(await screen.findByRole("button", { name: "Stop the runs of Ann's private workflow" }));
  expect((await screen.findByRole("alert")).textContent).toBe("This workflow doesn't exist");

  await user.click(screen.getByRole("button", { name: "Delete Ann's private workflow" }));
  let dialog = await screen.findByRole("dialog", { name: "Delete Ann's private workflow?" });
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("Stop its runs first");
  // Read again: a run started since shows with its Stop its runs.
  await waitFor(() => expect(fake.workflows.closed).toHaveBeenCalledTimes(3));
  // Cancel, then Escape, close it without deleting; opened again, it forgets the refusal.
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Delete Ann's private workflow" })));
  await user.click(screen.getByRole("button", { name: "Delete Ann's private workflow" }));
  dialog = await screen.findByRole("dialog", { name: "Delete Ann's private workflow?" });
  expect(within(dialog).queryByRole("alert")).toBeNull();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(fake.workflows.delete).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Private workflow, Ann's")).toBeTruthy();
});

test("someone who doesn't oversee private items reads nothing of them", async () => {
  workspace.role = "member";
  show();
  await new Promise((r) => setTimeout(r, 0));
  expect(fake.workflows.closed).not.toHaveBeenCalled();
});
