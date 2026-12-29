// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { generatedPlugin, marketplacePlugin } = await import("../../test/fixtures.ts");
const workspace = vi.hoisted(() => ({ role: "manager" }));
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));
const { NativePlugins } = await import("./NativePlugins.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  workspace.role = "manager";
});

const plugins = [
  marketplacePlugin({ id: "plugin_a", name: "forge" }),
  marketplacePlugin({ id: "plugin_b", name: "scribe", nativeBehind: true }),
  generatedPlugin({ id: "plugin_g", name: "Generated: Acme" }),
];

function mount() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NativePlugins agentId="agent_1" />
    </QueryClientProvider>,
  );
}

test("a manager grants the workspace's marketplace plugins one by one, each saved at once", async () => {
  fake.plugins.list.mockResolvedValue(plugins);
  fake.agents.nativePlugins.mockResolvedValue(["plugin_a"]);
  fake.agents.setNativePlugins.mockResolvedValue({ ok: true });
  mount();
  const forge = await screen.findByRole("checkbox", { name: /forge/ });
  await waitFor(() => expect((forge as HTMLInputElement).checked).toBe(true));
  // A generated plugin has nothing to run natively.
  expect(screen.queryByRole("checkbox", { name: /Generated/ })).toBeNull();
  expect(screen.getByRole("checkbox", { name: /scribe/ }).closest("label")!.textContent).toContain("wait for a manager's approval");
  await userEvent.click(screen.getByRole("checkbox", { name: /scribe/ }));
  expect(fake.agents.setNativePlugins).toHaveBeenCalledWith({ agentId: "agent_1", pluginIds: ["plugin_a", "plugin_b"] }, expect.anything());
});

test("a member sees which plugins are granted, and can't change them", async () => {
  workspace.role = "member";
  fake.plugins.list.mockResolvedValue(plugins);
  fake.agents.nativePlugins.mockResolvedValue(["plugin_b"]);
  mount();
  await waitFor(() => expect(screen.getByRole("region", { name: "Native plugins" }).textContent).toContain("scribe"));
  expect(screen.queryByRole("checkbox")).toBeNull();
});

test("granting a community plugin says it is one, that the agent's Jobs then ask before each change, and that it never runs natively", async () => {
  fake.plugins.list.mockResolvedValue([
    marketplacePlugin({ id: "plugin_a", name: "forge" }),
    marketplacePlugin({ id: "plugin_c", name: "review-kit", community: true }),
  ]);
  fake.agents.nativePlugins.mockResolvedValue([]);
  mount();
  const review = (await screen.findByRole("checkbox", { name: /review-kit/ })).closest("label")!.textContent;
  expect(review).toContain("Community plugin.");
  expect(review).toContain("Every Job of an agent given it asks you before each change it makes.");
  expect(review).toContain("runs in no Job");
  expect(screen.getByRole("checkbox", { name: /forge/ }).closest("label")!.textContent).not.toContain("Community");
});
