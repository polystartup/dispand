// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { triggerRow } from "../../test/fixtures.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { DecidedBy, DecidesFor } = await import("./Deciders.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const passes = { command: "npm test", repository: "https://github.com/acme/shop", branch: "main", minutes: 20, tries: 3 };
const mount = (node: React.ReactNode) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);

test("an agent's triggers that name a decider: counted, and all taken back, each keeping the rest of its check as it is now", async () => {
  fake.triggers.update.mockResolvedValue({} as never);
  const named = triggerRow({ id: "trg_1", name: "Fix", doneWhen: { wroteIn: "tbl_1", passes: { ...passes, decider: "agt_r" } } });
  // Changed since it was listed: GitHub's checks turned on, which taking back the decider keeps.
  fake.triggers.get.mockResolvedValue({ ...named, doneWhen: { wroteIn: "tbl_1", passes: { ...passes, github: {}, decider: "agt_r" } } } as never);
  mount(<DecidedBy triggers={[named, triggerRow({ id: "trg_2", doneWhen: { passes } }), triggerRow({ id: "trg_3", doneWhen: null })]} />);
  expect(screen.getByText(/^Agents decide for 1 trigger:/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Take back all" }));
  await waitFor(() => expect(fake.triggers.update).toHaveBeenCalledTimes(1));
  expect(fake.triggers.update.mock.calls[0]![0]).toEqual({ id: "trg_1", doneWhen: { wroteIn: "tbl_1", passes: { ...passes, github: {} } } });
});

test("the triggers of other agents this agent decides for, each with Remove", async () => {
  fake.agents.list.mockResolvedValue([
    { id: "agt_r", name: "Reviewer", access: "workspace" },
    { id: "agt_c", name: "Clerk", access: "workspace" },
  ] as never);
  const fix = triggerRow({ id: "trg_1", name: "Fix", agentId: "agt_c", doneWhen: { passes: { ...passes, decider: "agt_r" } } });
  fake.triggers.get.mockResolvedValue(fix as never);
  fake.triggers.list.mockResolvedValue([
    fix,
    triggerRow({ id: "trg_2", name: "Other", agentId: "agt_c", doneWhen: { passes: { ...passes, decider: "agt_x" } } }),
  ]);
  fake.triggers.update.mockResolvedValue({} as never);
  mount(<DecidesFor agentId="agt_r" />);
  expect(await screen.findByText("Fix, of Clerk")).toBeTruthy();
  expect(screen.queryByText("Other, of Clerk")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Stop deciding for Fix" }));
  await waitFor(() => expect(fake.triggers.update.mock.calls[0]![0]).toEqual({ id: "trg_1", doneWhen: { passes } }));
});

test("a trigger whose decider changed since it was listed keeps it", async () => {
  const named = triggerRow({ id: "trg_1", doneWhen: { passes: { ...passes, decider: "agt_r" } } });
  fake.triggers.get.mockResolvedValue({ ...named, doneWhen: { passes: { ...passes, decider: "agt_other" } } } as never);
  mount(<DecidedBy triggers={[named]} />);
  fireEvent.click(screen.getByRole("button", { name: "Take back all" }));
  await waitFor(() => expect(fake.triggers.get).toHaveBeenCalledTimes(1));
  expect(fake.triggers.update).not.toHaveBeenCalled();
});
