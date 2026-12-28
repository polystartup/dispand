// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { HeldNotice } = await import("./HeldNotice.tsx");
const { renderWorkspaceRouter, workspaceA } = await import("../../test/workspace-router.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("a held workspace's page says so at its top, in the page's language; any other's says nothing", async () => {
  fake.workspace.held.mockResolvedValue({ held: true, readying: false, exportedAt: null, late: 0 });
  await renderWorkspaceRouter([workspaceA], "/", HeldNotice);
  expect((await screen.findByRole("status")).textContent).toBe(
    `${workspaceA.name} is being moved. Work starts again in a few minutes. You can read everything, but not change anything.`,
  );
  cleanup();
  await renderWorkspaceRouter([workspaceA], "/", () => (
    <I18nextProvider i18n={createI18n("fr")}>
      <HeldNotice />
    </I18nextProvider>
  ));
  expect((await screen.findByRole("status")).textContent).toBe(
    `${workspaceA.name} est en cours de déplacement. Le travail reprend dans quelques minutes. Vous pouvez tout lire, mais rien modifier.`,
  );
  cleanup();
  fake.workspace.held.mockResolvedValue({ held: false, readying: true, exportedAt: null, late: 0 });
  await renderWorkspaceRouter([workspaceA], "/", HeldNotice);
  expect((await screen.findByRole("status")).textContent).toBe(`${workspaceA.name} is getting ready to be moved. New Jobs wait, and those at work go on.`);
  cleanup();
  fake.workspace.held.mockClear().mockResolvedValue({ held: false, readying: false, exportedAt: null, late: 0 });
  await renderWorkspaceRouter([workspaceA], "/", HeldNotice);
  await waitFor(() => expect(fake.workspace.held).toHaveBeenCalled());
  expect(screen.queryByRole("status")).toBeNull();
});

test("a workspace held by an export that was refused is released by its owner too, and by nobody else", async () => {
  fake.workspace.held.mockResolvedValue({ held: true, readying: false, exportedAt: null, late: 0 });
  await renderWorkspaceRouter([{ ...workspaceA, role: "manager" }], "/", HeldNotice);
  await screen.findByRole("status");
  expect(screen.queryByRole("button")).toBeNull();
  cleanup();

  fake.organization.confirmation.mockResolvedValue({ by: "password", confirmed: false });
  fake.organization.confirm.mockResolvedValue({ confirmed: true });
  fake.organization.releaseWorkspace.mockResolvedValue({ held: false });
  await renderWorkspaceRouter([{ ...workspaceA, role: "owner" }], "/", HeldNotice);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: `Release ${workspaceA.name}` }));
  const dialog = within(screen.getByRole("dialog"));
  const release = dialog.getByRole<HTMLButtonElement>("button", { name: `Release ${workspaceA.name}` });
  // Confirmed again, as ever.
  await user.type(await dialog.findByLabelText("Enter your password to continue"), "her password");
  await user.click(release);
  await waitFor(() => expect(fake.organization.releaseWorkspace).toHaveBeenCalledWith({ workspaceId: workspaceA.workspaceId }, expect.anything()));
  expect(fake.organization.confirm).toHaveBeenCalledBefore(fake.organization.releaseWorkspace);
});

test("a workspace exported to move says since when, and its owner alone releases it, confirmed again", async () => {
  fake.workspace.held.mockResolvedValue({ held: true, readying: false, exportedAt: new Date("2026-03-04T12:00:00Z"), late: 0 });
  await renderWorkspaceRouter([{ ...workspaceA, role: "manager" }], "/", HeldNotice);
  expect((await screen.findByRole("status")).textContent).toBe(`${workspaceA.name} was exported to move on Mar 4, 2026. This copy is read-only.`);
  expect(screen.queryByRole("button")).toBeNull();
  cleanup();

  fake.organization.confirmation.mockResolvedValue({ by: "password", confirmed: false });
  fake.organization.confirm.mockResolvedValue({ confirmed: true });
  fake.organization.releaseWorkspace.mockResolvedValue({ held: false });
  await renderWorkspaceRouter([{ ...workspaceA, role: "owner" }], "/", HeldNotice);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: `Release ${workspaceA.name}` }));
  const dialog = within(screen.getByRole("dialog", { name: `Release ${workspaceA.name}?` }));
  expect(dialog.getByText("If the copy was already loaded elsewhere, both will run the same triggers and schedules.")).toBeTruthy();
  await user.type(await dialog.findByLabelText("Enter your password to continue"), "her password");
  fake.workspace.held.mockResolvedValue({ held: false, readying: false, exportedAt: null, late: 0 });
  await user.click(dialog.getByRole("button", { name: `Release ${workspaceA.name}` }));
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(fake.organization.confirm).toHaveBeenCalledBefore(fake.organization.releaseWorkspace);
  expect(fake.organization.releaseWorkspace).toHaveBeenCalledWith({ workspaceId: workspaceA.workspaceId }, expect.anything());
});

test("a workspace exported to move says how many webhook deliveries arrived after the copy was made", async () => {
  const exportedAt = new Date("2026-03-04T12:00:00Z");
  const exported = `${workspaceA.name} was exported to move on Mar 4, 2026. This copy is read-only.`;
  for (const [late, said] of [
    [3, "3 deliveries arrived after the copy was made. They are kept here."],
    [1, "1 delivery arrived after the copy was made. It is kept here."],
  ] as const) {
    fake.workspace.held.mockResolvedValue({ held: true, readying: false, exportedAt, late });
    await renderWorkspaceRouter([workspaceA], "/", HeldNotice);
    expect((await screen.findByRole("status")).textContent).toBe(`${exported} ${said}`);
    cleanup();
  }
});
