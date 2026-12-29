// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { formatters } from "../../lib/format.ts";
import { createI18n } from "../../lib/i18n.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const role = vi.hoisted(() => ({ current: "member" }));
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({ workspaces: [], current: { role: role.current, permissions: permissionsAt(role.current) } }),
}));
const { fake } = await import("../../test/fake-api.ts");
const { ConnectedApps } = await import("./ConnectedApps.tsx");

const at = new Date("2026-12-01T10:00:00Z");
const used = new Date("2026-12-20T10:00:00Z");
// As the page writes them, in the time zone the test runs in.
const { date } = formatters("en");
const mine = [{ grantId: "g1", label: "Claude", workspaceId: "ws_1", workspaceName: "Operations", connectedAt: at, lastUsedAt: used }];
const others = [{ grantId: "g2", label: "Claude Code", connectedAt: at, lastUsedAt: null, person: "Pat" }];

afterEach(() => {
  role.current = "member";
  cleanup();
  vi.resetAllMocks();
});

function mount() {
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={new QueryClient()}>
        <ConnectedApps />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

test("a person's connections show client, workspace and dates; Disconnect asks first, then ends it and reads the list again", async () => {
  fake.connectedApps.list.mockResolvedValue({ mine, others: null });
  fake.connectedApps.disconnect.mockResolvedValue({ ended: true });
  mount();
  expect(await screen.findByText(`Claude: Operations, connected ${date(at)}, last used ${date(used)}`)).toBeTruthy();
  expect(screen.queryByText("Other people's connections")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Disconnect Claude (Operations)" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("Disconnect Claude?")).toBeTruthy();
  expect(within(dialog).getByText("It loses access at once. Changes already made stay.")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(fake.connectedApps.disconnect).toHaveBeenCalledWith({ grantId: "g1" }, expect.anything()));
  await waitFor(() => expect(fake.connectedApps.list).toHaveBeenCalledTimes(2));
});

test("a manager also sees the workspace's other connections, by person; nothing connected says where connecting starts", async () => {
  fake.connectedApps.list.mockResolvedValue({ mine: [], others });
  mount();
  expect(await screen.findByText("No connected apps")).toBeTruthy();
  expect(screen.getByText("Other people's connections")).toBeTruthy();
  expect(screen.getByText(`Pat, Claude Code: connected ${date(at)}, not used yet`)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Disconnect Claude Code (Pat)" })).toBeTruthy();
});

test("a Read-only person sees no AI apps section, and the list is not asked for", async () => {
  role.current = "reader";
  fake.connectedApps.list.mockRejectedValue(new Error("forbidden"));
  mount();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(fake.connectedApps.list).not.toHaveBeenCalled();
});
