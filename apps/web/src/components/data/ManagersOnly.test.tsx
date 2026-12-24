// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import "../../test/jsdom-shims.ts";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { ManagersOnlyBadge, ManagersOnlySwitch } = await import("./ManagersOnly.tsx");

afterEach(cleanup);

const none = { agents: [], triggers: [], workflows: [], pages: [], fields: [] };
const view = (managersOnly: boolean) => ({ id: "t", name: "Salaries", fields: [], primitive: false, parent: null, managersOnly, uses: none });

function mount(managersOnly: boolean) {
  const root = createRootRoute({ component: () => <ManagersOnlySwitch table={{ id: "t", name: "Salaries", managersOnly }} /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ["/"] }) });
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test("the badge says it in words", () => {
  render(<ManagersOnlyBadge />);
  expect(screen.getByText("Managers only")).toBeTruthy();
});

test("the switch is a switch with its help linked, off while the table is open", async () => {
  mount(false);
  const control = await screen.findByRole<HTMLInputElement>("switch", { name: "Managers only" });
  expect(control.checked).toBe(false);
  expect(control.getAttribute("aria-describedby")).toBeTruthy();
  expect(document.getElementById(control.getAttribute("aria-describedby")!)?.textContent).toBe("Only managers and the owner can open this table.");
});

test("turning it on asks first, with what names the table, focus on Keep it open; Keep it open changes nothing", async () => {
  fake.tables.uses.mockResolvedValue({
    ...none,
    agents: [{ id: "a1", name: "Payroll agent" }],
    triggers: [{ id: "tr1", name: "New hire", agentId: "a1" }],
  } as never);
  const user = mount(false);
  await user.click(await screen.findByRole("switch"));
  const dialog = await screen.findByRole("dialog", { name: "Make “Salaries” managers only?" });
  expect(within(dialog).getByText(/Members and Read-only people won't see this table, its rows or its files anywhere/)).toBeTruthy();
  expect(within(dialog).getByText("These keep using it, and only managers can change them from now on:")).toBeTruthy();
  const items = within(within(dialog).getByRole("list")).getAllByRole("link");
  expect(items.map((a) => a.textContent)).toEqual(["Payroll agent", "Trigger: New hire"]);
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Keep it open" }));
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(fake.tables.setManagersOnly).not.toHaveBeenCalled();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("switch")));
});

test("with nothing naming the table, the list is left out; Make managers only saves and the status line says so", async () => {
  fake.tables.uses.mockResolvedValue(none as never);
  fake.tables.setManagersOnly.mockResolvedValue(view(true) as never);
  const user = mount(false);
  await user.click(await screen.findByRole("switch"));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).queryByRole("list")).toBeNull();
  await user.click(within(dialog).getByRole("button", { name: "Make managers only" }));
  expect((await screen.findByRole("status")).textContent).toBe("Salaries is now managers only.");
  expect(fake.tables.setManagersOnly.mock.calls[0]![0]).toEqual({ id: "t", managersOnly: true });
});

test("turning it off needs no confirmation, and says the table is open again", async () => {
  fake.tables.setManagersOnly.mockResolvedValue(view(false) as never);
  const user = mount(true);
  await user.click(await screen.findByRole("switch"));
  expect((await screen.findByRole("status")).textContent).toBe("Salaries is open to members again.");
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a refused save puts the switch back and says so, for each direction", async () => {
  fake.tables.uses.mockResolvedValue(none as never);
  fake.tables.setManagersOnly.mockRejectedValue(new Error("offline"));
  const user = mount(false);
  await user.click(await screen.findByRole("switch"));
  await user.click(await screen.findByRole("button", { name: "Make managers only" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Couldn't make Salaries managers only. Try again.");
  expect(screen.getByRole<HTMLInputElement>("switch").checked).toBe(false);
  cleanup();
  const again = mount(true);
  await again.click(await screen.findByRole("switch"));
  expect((await screen.findByRole("alert")).textContent).toBe("Couldn't make Salaries open to members again. Try again.");
  expect(screen.getByRole<HTMLInputElement>("switch").checked).toBe(true);
});
