// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { ScheduleOwnership, firstChoice, ownershipAsk } = await import("./RunsOn.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function mount(current: Parameters<typeof ScheduleOwnership>[0]["current"]) {
  const onApply = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ScheduleOwnership current={current} onApply={onApply} busy={false} failed={false} />
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), onApply };
}

test("a workflow's schedule: Make it mine takes it over; a picked Runs on waits for Apply, saying first what it does", async () => {
  fake.runners.subscriptions.mockResolvedValue([{ id: "enr_1", runnerId: "r1", harness: "codex", mine: true, createdAt: new Date() }]);
  const { user, onApply } = mount({ owner: { name: "Ada", you: false }, workspaceKey: false });
  expect(screen.getByText(/^Its runs are Ada's/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Make it mine" }));
  expect(onApply).toHaveBeenLastCalledWith({ takeOver: true });
  expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  await user.click(screen.getByRole("combobox", { name: "Runs on" }));
  await user.click(await screen.findByRole("option", { name: "Your subscription" }));
  expect(screen.getByText(/makes this schedule yours, not Ada's/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Apply" }));
  expect(onApply).toHaveBeenLastCalledWith({ takeOver: true });
});

test("a workflow's own schedule on the key: its owner takes it off", async () => {
  fake.runners.subscriptions.mockResolvedValue([{ id: "enr_1", runnerId: "r1", harness: "codex", mine: true, createdAt: new Date() }]);
  const { user, onApply } = mount({ owner: { name: "Me", you: true }, workspaceKey: true });
  await user.click(screen.getByRole("combobox", { name: "Runs on" }));
  await user.click(await screen.findByRole("option", { name: "Your subscription" }));
  await user.click(screen.getByRole("button", { name: "Apply" }));
  expect(onApply).toHaveBeenLastCalledWith({ workspaceKey: false });
});

test("a schedule whose owner left isn't pinned to the key by a save: it becomes the saver's, on their subscription when they have one", () => {
  const left = { owner: null, workspaceKey: false };
  expect(firstChoice(left, true)).toBe("mine");
  expect(firstChoice(left, false)).toBe("key");
  expect(ownershipAsk(left, firstChoice(left, false), false, false)).toEqual({});
  expect(ownershipAsk(left, "key", false, true)).toEqual({ workspaceKey: true });
  expect(ownershipAsk(left, "mine", false, true)).toEqual({});
  // Made yours on the key, with no subscription of yours: kept there, whatever you enroll later.
  expect(ownershipAsk({ owner: { name: "Ada", you: false }, workspaceKey: false }, "key", true, false)).toEqual({ takeOver: true, workspaceKey: true });
});

test("a workflow's schedule whose owner left: Make it mine claims it", async () => {
  fake.runners.subscriptions.mockResolvedValue([]);
  const { user, onApply } = mount({ owner: null, workspaceKey: false });
  await user.click(screen.getByRole("button", { name: "Make it mine" }));
  expect(onApply).toHaveBeenLastCalledWith({ takeOver: true });
});
