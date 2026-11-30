// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { RunFailure } = await import("./RunFailure.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const mount = (access: Parameters<typeof RunFailure>[0]["access"]) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunFailure runId="run_1" access={access} />
    </QueryClientProvider>,
  );

test("whoever may acknowledges the failure from its page", async () => {
  fake.runs.acknowledge.mockResolvedValue({ acknowledged: true });
  mount({ acknowledged: null, canAcknowledge: true });
  await userEvent.click(screen.getByRole("button", { name: "Acknowledge" }));
  expect(fake.runs.acknowledge.mock.calls[0]![0]).toEqual({ runId: "run_1" });
});

test("an acknowledged failure says by whom and when, or only when, and offers nothing more", () => {
  const at = new Date("2026-11-29T10:00:00Z");
  mount({ acknowledged: { at, by: "Max" }, canAcknowledge: false });
  expect(screen.getByText(/^Failure acknowledged by Max on /)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  cleanup();
  mount({ acknowledged: { at, by: null }, canAcknowledge: false });
  expect(screen.getByText(/^Failure acknowledged on /)).toBeTruthy();
});

test("someone who may not acknowledge it sees nothing of it", () => {
  const { container } = mount({ acknowledged: null, canAcknowledge: false });
  expect(container.textContent).toBe("");
});
