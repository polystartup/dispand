// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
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
    return <DoneWhenPanel value={value} rowTableId={null} onChange={setValue} />;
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
