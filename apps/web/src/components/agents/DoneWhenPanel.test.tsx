// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { DoneWhenPanel, doneWhenOf } = await import("./DoneWhenPanel.tsx");
type DoneWhen = Parameters<typeof doneWhenOf>[0];

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const passes = { command: "npm test", repository: "https://github.com/acme/shop", branch: "fix/login" };

test("GitHub's checks are asked for with a switch, then their time limit; saved with the command, gone once switched off", () => {
  let saved: DoneWhen = null;
  function Panel() {
    const [value, setValue] = useState<DoneWhen>({ passes });
    saved = doneWhenOf(value, null);
    return <DoneWhenPanel agentId="agt_c" value={value} rowTableId={null} onChange={setValue} />;
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Panel />
    </QueryClientProvider>,
  );
  const wait = screen.getByRole("switch", { name: "Then wait for GitHub's checks" });
  expect(screen.queryByLabelText("Wait at most, in minutes")).toBeNull();
  fireEvent.click(wait);
  expect(saved).toEqual({ passes: { ...passes, github: {} } });
  fireEvent.change(screen.getByLabelText("Wait at most, in minutes"), { target: { value: "90" } });
  expect(saved).toEqual({ passes: { ...passes, github: { minutes: 90 } } });
  fireEvent.click(wait);
  expect(saved).toEqual({ passes });
  // Without a whole command, nothing of it is saved.
  expect(doneWhenOf({ passes: { ...passes, command: " ", github: {} } }, null)).toBeNull();
  // A decider the trigger names stays through a save.
  expect(doneWhenOf({ passes: { ...passes, decider: "agt_1" } }, null)).toEqual({ passes: { ...passes, decider: "agt_1" } });
});

test("when tries run out, its person is asked, or first an agent the trigger's agent may consult: never itself nor a private one", async () => {
  fake.agents.list.mockResolvedValue([
    { id: "agt_c", name: "Clerk", access: "workspace" },
    { id: "agt_r", name: "Reviewer", access: "workspace" },
    { id: "agt_p", name: "Mine", access: "private" },
    { id: "agt_o", name: "Other", access: "workspace" },
  ] as never);
  fake.agents.get.mockResolvedValue({ id: "agt_c", consultMode: "whitelist", consults: [{ agentId: "agt_r" }, { agentId: "agt_p" }] } as never);
  let saved: DoneWhen = null;
  function Panel() {
    const [value, setValue] = useState<DoneWhen>({ passes });
    saved = doneWhenOf(value, null);
    return <DoneWhenPanel agentId="agt_c" value={value} rowTableId={null} onChange={setValue} />;
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Panel />
    </QueryClientProvider>,
  );
  const field = screen.getByLabelText("When tries run out");
  await screen.findByRole("option", { name: "Let Reviewer send it back first" });
  expect(
    within(field)
      .getAllByRole("option")
      .map((o) => o.textContent),
  ).toEqual(["Ask the person the Job runs for", "Let Reviewer send it back first"]);
  fireEvent.change(field, { target: { value: "agt_r" } });
  expect(saved).toEqual({ passes: { ...passes, decider: "agt_r" } });
  expect(screen.getByText(/Reviewer can only send the Job back with guidance/)).toBeTruthy();
  fireEvent.change(field, { target: { value: "" } });
  expect(saved).toEqual({ passes });
});
