// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { triggerRow } from "../../test/fixtures.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const navigate = vi.fn();
vi.mock("@tanstack/react-router", async (original) => ({ ...(await original<typeof import("@tanstack/react-router")>()), useNavigate: () => navigate }));
const { fake } = await import("../../test/fake-api.ts");
const { isTrial, TrialActions, TrialBanner } = await import("./RunTrial.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

// After the fixture trigger's last save.
const STARTED = new Date("2026-11-12T11:00:00Z");

function mount(firing: { type: string; trial?: boolean; itemId?: string; eventId?: string }, startedAt = STARTED) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TrialActions triggerId="trigger_1" trigger={firing} startedAt={startedAt} />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

const poll = { kind: "poll", toolId: "tool_mail", action: "list_mail", arguments: {}, itemsPath: "value", idPath: "id", interval: 300 };

test("a trial's page turns its trigger on, saying a poll starts from now, and tries it once more on the same item", async () => {
  fake.triggers.get.mockResolvedValue(triggerRow({ kind: "poll", enabled: false, tryRefused: null, config: poll } as never));
  fake.triggers.update.mockResolvedValue(triggerRow({ kind: "poll", enabled: true, config: poll } as never));
  fake.jobs.try.mockResolvedValue({ runId: "run_9" });
  const user = mount({ type: "poll", trial: true, itemId: "m2" });
  const turnOn = await screen.findByRole("button", { name: "Turn it on" });
  expect(document.getElementById(turnOn.getAttribute("aria-describedby")!)!.textContent).toContain("The poll starts from now");
  await user.click(turnOn);
  expect(fake.triggers.update.mock.calls[0]![0]).toEqual({ id: "trigger_1", enabled: true });
  await user.click(screen.getByRole("button", { name: "Try once more" }));
  expect(fake.jobs.try.mock.calls[0]![0]).toEqual({ triggerId: "trigger_1", itemId: "m2" });
  await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/settings/workflows/runs/$runId", params: { runId: "run_9" } }));
});

test("a trial whose trigger is on says so, tries a change on the same change, and shows nothing once the trigger can't be read", async () => {
  const config = { kind: "primitive", tableId: "tbl_1", operations: ["updated"] };
  fake.triggers.get.mockResolvedValue(triggerRow({ kind: "primitive", enabled: true, tryRefused: null, config } as never));
  fake.jobs.try.mockResolvedValue({ runId: "run_9" });
  const user = mount({ type: "event", trial: true, eventId: "evt_1" });
  expect((await screen.findByRole("status")).textContent).toBe("The trigger is on.");
  expect(screen.queryByRole("button", { name: "Turn it on" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Try once more" }));
  expect(fake.jobs.try.mock.calls[0]![0]).toEqual({ triggerId: "trigger_1", eventId: "evt_1" });
  cleanup();

  fake.triggers.get.mockRejectedValue(new Error("Not found"));
  mount({ type: "schedule", trial: true });
  await waitFor(() => expect(fake.triggers.get).toHaveBeenCalled());
  expect(screen.queryByRole("button")).toBeNull();
});

test("a trial of a trigger saved since it started asks to try it once more before turning it on", async () => {
  fake.triggers.get.mockResolvedValue(triggerRow({ kind: "poll", enabled: false, tryRefused: null, config: poll } as never));
  mount({ type: "poll", trial: true, itemId: "m2" }, new Date("2026-11-12T09:00:00Z"));
  expect(await screen.findByText("It was changed since this trial: try it once more before you turn it on.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Turn it on" })).toBeNull();
  expect(screen.getByRole("button", { name: "Try once more" })).toBeTruthy();
});

test("an off schedule says it runs at its next time, and shows why it couldn't be turned on; an off change says which changes start a Job", async () => {
  const schedule = { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" };
  fake.triggers.get.mockResolvedValue(triggerRow({ kind: "schedule", enabled: false, tryRefused: null, config: schedule } as never));
  fake.triggers.update.mockRejectedValue(new Error("Its agent is paused."));
  const user = mount({ type: "schedule", trial: true });
  const turnOn = await screen.findByRole("button", { name: "Turn it on" });
  expect(document.getElementById(turnOn.getAttribute("aria-describedby")!)!.textContent).toBe("It runs at its next scheduled time.");
  await user.click(turnOn);
  expect((await screen.findByRole("alert")).textContent).toBe("Its agent is paused.");
  cleanup();

  const change = { kind: "primitive", tableId: "tbl_1", operations: ["updated"] };
  fake.triggers.get.mockResolvedValue(triggerRow({ kind: "primitive", enabled: false, tryRefused: null, config: change } as never));
  mount({ type: "event", trial: true, eventId: "evt_1" });
  expect(await screen.findByText(/^Changes made while it was off start no Job/)).toBeTruthy();
});

test("only a Job started by Try it is a trial", () => {
  expect(isTrial({ type: "schedule", trial: true })).toBe(true);
  expect(isTrial({ type: "schedule" })).toBe(false);
  expect(isTrial({ type: "manual", trial: false })).toBe(false);
});

test("a trial's page opens with a banner: a trial, its changes wait and approved ones are real, its trigger still off; its actions only for a manager", async () => {
  fake.triggers.get.mockResolvedValue(triggerRow({ kind: "poll", enabled: false, tryRefused: null, config: poll } as never));
  const banner = (canManage: boolean) => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TrialBanner canManage={canManage} triggerId="trigger_1" trigger={{ type: "poll", trial: true, itemId: "m2" }} startedAt={STARTED} />
    </QueryClientProvider>
  );
  render(banner(true));
  const region = screen.getByRole("region", { name: /This Job is a trial/ });
  expect(region.textContent).toContain("What you approve happens for real; what you skip doesn't happen.");
  expect(await screen.findByText("Its trigger is still off: nothing starts it on its own until you turn it on.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Turn it on" })).toBeTruthy();
  cleanup();

  render(banner(false));
  expect(screen.getByRole("region", { name: /This Job is a trial/ })).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

test("a trial of a saved case is told from a person's Try it", async () => {
  const { isCaseRun } = await import("./RunTrial.tsx");
  expect(isCaseRun({ type: "poll", trial: true, case: "case_1" })).toBe(true);
  expect(isCaseRun({ type: "poll", trial: true })).toBe(false);
});
