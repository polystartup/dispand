// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { HarnessLimits } = await import("./HarnessLimits.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const mount = (manages = true) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <HarnessLimits manages={manages} />
    </QueryClientProvider>,
  );

test("each harness shows what works and waits, and its limit changes in place", async () => {
  fake.harnesses.limits.mockResolvedValue([
    {
      id: "harness_1",
      name: "Claude",
      type: "cli",
      kind: "claude-code",
      model: null,
      runner: null,
      maxWorking: 5,
      working: 2,
      queued: 1,
      access: "workspace",
      mine: false,
    },
  ]);
  fake.harnesses.setLimit.mockResolvedValue({ id: "harness_1", maxWorking: 8 });
  mount();
  expect(await screen.findByText("2 working · 1 waiting")).toBeTruthy();
  const input = screen.getByLabelText("At most at once");
  const user = userEvent.setup();
  await user.clear(input);
  await user.type(input, "0");
  expect(screen.getByRole("alert").textContent).toBe("A whole number from 1 to 100");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);
  await user.clear(input);
  await user.type(input, "8");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.harnesses.setLimit.mock.calls[0]![0]).toEqual({ id: "harness_1", maxWorking: 8 });
});

test("a member reads each harness's limit as text, with no field to change it", async () => {
  fake.harnesses.limits.mockResolvedValue([
    {
      id: "harness_1",
      name: "Claude",
      type: "cli",
      kind: "claude-code",
      model: null,
      runner: null,
      maxWorking: 5,
      working: 2,
      queued: 1,
      access: "workspace",
      mine: false,
    },
  ]);
  mount(false);
  expect(await screen.findByText("At most 5 at once")).toBeTruthy();
  expect(screen.queryByLabelText("At most at once")).toBeNull();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  screen.getByText("Managers change these.");
});

test("someone else's Private harness shows its limit as text, even to a manager: only its owner changes it", async () => {
  const row = { type: "cli", kind: "claude-code", model: null, runner: null, maxWorking: 5, working: 0, queued: 0, access: "private" } as const;
  fake.harnesses.limits.mockResolvedValue([
    { ...row, id: "harness_theirs", name: "Pat's Claude", mine: false },
    { ...row, id: "harness_mine", name: "My Claude", mine: true, maxWorking: 2 },
  ]);
  mount(true);
  expect(await screen.findByText("At most 5 at once")).toBeTruthy();
  expect(screen.getAllByLabelText("At most at once")).toHaveLength(1);
});
