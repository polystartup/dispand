// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../../lib/query-client.ts";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import "../../test/jsdom-shims.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { PluginSetupSheet } = await import("./PluginSetupSheet.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const plugin = {
  id: "plugin_1",
  name: "law-firm",
  definitions: {
    primitives: [
      { name: "Clients", setUp: true },
      { name: "Matters", setUp: false },
    ],
    agents: [],
    triggers: [],
  },
};

test("from a conversation's card, Set up wakes it; a ticked agent that didn't get the tool is named, with why, and one the sheet didn't offer by its id", async () => {
  fake.harnesses.list.mockResolvedValue([]);
  fake.plugins.setupPreview.mockResolvedValue({
    reviewed: "r",
    items: [{ tool: "tables_create", input: { name: "Matters" }, used: false, pending: false, failed: false, refs: [], creates: "table", createdId: null }],
    names: {},
    waiting: [],
    offers: [{ tool: "case-law", agents: [{ id: "agent_1", name: "Intake" }] }],
  });
  fake.plugins.setUp.mockResolvedValue({
    outcomes: [],
    waiting: [],
    given: [
      { agentId: "agent_1", toolId: "tool_1", refused: { text: "Intake changed since: open it again" } },
      { agentId: "agent_9", toolId: "tool_1", refused: { text: "Not found" } },
      { agentId: "agent_2", toolId: "tool_1" },
    ],
  });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <PluginSetupSheet plugin={plugin as never} runId="run_1" onClose={() => undefined} />
    </QueryClientProvider>,
  );
  await screen.findByRole("region", { name: "Give to the agents that ask for it" });
  await userEvent.click(screen.getByRole("button", { name: "Set up" }));
  expect(fake.plugins.setUp.mock.calls[0]![0]).toMatchObject({ runId: "run_1", give: [{ tool: "case-law", agentId: "agent_1" }] });
  const notGiven = await screen.findByRole("list", { name: "Not given the tool" });
  expect([...notGiven.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["Intake Intake changed since: open it again", "agent_9 Not found"]);
});
