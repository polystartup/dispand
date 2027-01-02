// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: React.ReactNode }) => <a href="#run">{children}</a> }));
const workspace = { role: "manager" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));
const { fake } = await import("../../test/fake-api.ts");
const { runnerRow } = await import("../../test/fixtures.ts");
const { RunnerSheet } = await import("./RunnerSheet.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  workspace.role = "manager";
});

function sheet(runner: ReturnType<typeof runnerRow>) {
  fake.runners.list.mockResolvedValue([runner]);
  fake.runners.subscriptions.mockResolvedValue([]);
  fake.runners.work.mockResolvedValue({ work: [], otherWork: false, tools: [] });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunnerSheet runner={runner} onClose={() => {}} />
    </QueryClientProvider>,
  );
}

test("RunnerSheet › a manager sees who registered a member's Private runner, that it is paused, and what holding a machine means", async () => {
  sheet({ ...runnerRow({ name: "Pat's laptop" }), access: "private", paused: true, owner: { name: "Pat" } });
  expect(screen.getByText("Registered by Pat")).toBeTruthy();
  expect(screen.getByText(/Its owner is Read-only/)).toBeTruthy();
  expect(screen.getByText(/Whoever holds a runner’s machine can read everything that runs on it/)).toBeTruthy();
  // Its access line reads the runner's own dialog state.
  await waitFor(() => expect(fake.access.get).toHaveBeenCalledWith({ kind: "runner", id: "runner_1" }));
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Runner name" }).readOnly).toBe(false);
  expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
});

test("RunnerSheet › a member sees a Workspace runner but neither renames nor deletes it", () => {
  workspace.role = "member";
  sheet(runnerRow());
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Runner name" }).readOnly).toBe(true);
  expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  expect(screen.queryByText(/Registered by/)).toBeNull();
});

test("RunnerSheet › a member renames and deletes their own Private runner", () => {
  workspace.role = "member";
  sheet({ ...runnerRow(), access: "private", mine: true });
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Runner name" }).readOnly).toBe(false);
  expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
});
