// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const workspace = { role: "manager" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));
const { fake } = await import("../../test/fake-api.ts");
const { runnerRow } = await import("../../test/fixtures.ts");
const { RunnerDrain } = await import("./RunnerDrain.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  workspace.role = "manager";
});

function shown(draining: { leftMs: number } | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidated = vi.spyOn(client, "invalidateQueries");
  render(
    <QueryClientProvider client={client}>
      <RunnerDrain runner={{ ...runnerRow({ id: "r1" }), draining }} />
    </QueryClientProvider>,
  );
  return invalidated;
}

test("RunnerDrain › a runner that isn't stopping shows nothing", () => {
  shown(null);
  expect(screen.queryByRole("status")).toBeNull();
});

test("RunnerDrain › a manager sees the runner finishing its turns and stops waiting, and the runners are read again", async () => {
  fake.runners.stopWaiting.mockResolvedValue(undefined as never);
  const user = userEvent.setup();
  const invalidated = shown({ leftMs: 4 * 60_000 });
  expect(screen.getByRole("status").textContent).toMatch(/lets its turns end/);
  await user.click(screen.getByRole("button", { name: "Stop waiting" }));
  expect(fake.runners.stopWaiting.mock.calls[0]?.[0]).toEqual({ runnerId: "r1" });
  await vi.waitFor(() => expect(invalidated.mock.calls.flat()).toContainEqual({ queryKey: expect.arrayContaining([["runners", "list"]]) }));
});

test("RunnerDrain › a failed stop says the runner couldn't be reached", async () => {
  fake.runners.stopWaiting.mockRejectedValue(new Error("no"));
  const user = userEvent.setup();
  shown({ leftMs: 60_000 });
  await user.click(screen.getByRole("button", { name: "Stop waiting" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not reach the runner. Try again.");
});

test("RunnerDrain › a member sees the stop but can't end the wait, and past the deadline nobody can", () => {
  workspace.role = "member";
  shown({ leftMs: 60_000 });
  expect(screen.queryByRole("button")).toBeNull();
  cleanup();
  workspace.role = "manager";
  shown({ leftMs: 0 });
  expect(screen.getByRole("status").textContent).toMatch(/its turns pause/);
  expect(screen.queryByRole("button")).toBeNull();
});
