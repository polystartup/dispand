// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type { ProposalView } from "./ProposalItems.tsx";
import { ProposalSummary } from "./ProposalSummary.tsx";

afterEach(cleanup);

const routing: ProposalView = {
  id: "prop_route",
  status: "asked",
  outcome: "Route urgent requests to On-call",
  difference: "Today, every request goes to Support. With this change, urgent ones reach On-call.",
  groups: [
    { name: "Urgent requests reach On-call", items: [0, 1] },
    { name: "Support keeps the rest", items: [2] },
  ],
  consequences: [
    { item: 0, kind: "access" },
    { item: 1, kind: "running" },
    { item: 2, kind: "loss" },
  ],
  items: [
    {
      tool: "agents_create",
      input: { name: "On-call", dataTables: ["table_1"] },
      refs: ["dataTables"],
      used: false,
      tools: [{ toolId: "tool_mail", runs: ["send_email"] }],
    },
    {
      tool: "triggers_create",
      input: { agentId: { $item: 0 }, name: "Monday", config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } },
      refs: ["agentId"],
      used: false,
    },
    { tool: "triggers_delete", input: { id: "trigger_1" }, refs: ["id"], used: false },
  ],
  names: {
    table_1: { kind: "table", name: "Requests" },
    tool_mail: { kind: "tool", name: "Mail" },
    trigger_1: { kind: "trigger", name: "Everything to Support" },
  },
};

test("a proposal leads with its outcome, and states what approving does before any group is opened", () => {
  render(<ProposalSummary proposal={routing} />);
  expect(screen.getByText("Route urgent requests to On-call")).toBeTruthy();
  expect(screen.getByText(/urgent ones reach On-call/)).toBeTruthy();
  // Read from the items: who gains access, what starts and when, what is lost.
  expect(screen.getByText("Who gains access")).toBeTruthy();
  expect(screen.getByText("Runs without asking: send_email", { exact: false })).toBeTruthy();
  expect(screen.getByText("Requests")).toBeTruthy();
  expect(screen.getByText("What starts running, and when")).toBeTruthy();
  expect(screen.getByText("Every Monday at 09:00")).toBeTruthy();
  expect(screen.getByText("What will be lost")).toBeTruthy();
  expect(screen.getByText(/Delete the trigger/)).toBeTruthy();
  expect(screen.queryByText("Who receives information")).toBeNull();
  // The items themselves wait in their groups, numbered as in the proposal.
  expect(screen.queryByRole("list", { name: "Support keeps the rest" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Support keeps the rest/ }));
  const group = screen.getByRole("list", { name: "Support keeps the rest" });
  expect(within(group).getAllByRole("listitem")).toHaveLength(1);
  expect(within(group).getByText("3.")).toBeTruthy();
  expect(screen.getByText(/Approving covers every change listed/)).toBeTruthy();
});

test("without groups, the changes wait in one; a group naming something not yours opens", () => {
  render(<ProposalSummary proposal={{ ...routing, groups: null }} />);
  expect(screen.getByRole("button", { name: "Review 3 changes" })).toBeTruthy();
  cleanup();
  render(<ProposalSummary proposal={{ ...routing, names: { ...routing.names, trigger_1: undefined! } }} />);
  expect(screen.getByRole("list", { name: "Support keeps the rest" })).toBeTruthy();
  expect(within(screen.getByRole("list", { name: "Support keeps the rest" })).getAllByRole("alert")[0]!.textContent).toContain("trigger_1");
});

test("a single change shows its before and after directly", () => {
  render(
    <ProposalSummary
      proposal={{
        id: "prop_digest",
        status: "asked",
        outcome: "Move the Monday digest one hour later",
        difference: "The new time takes effect with your next Monday digest.",
        groups: null,
        consequences: [{ item: 0, kind: "running" }],
        items: [
          {
            tool: "triggers_update",
            input: { id: "trigger_1", config: { kind: "schedule", cron: "0 10 * * 1", timezone: "Europe/Paris" } },
            before: { config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } },
            refs: ["id"],
            used: false,
          },
        ],
        names: { trigger_1: { kind: "trigger", name: "Monday digest" } },
      }}
    />,
  );
  const item = screen.getByRole("listitem");
  expect(within(item).getByText("Was:").parentElement!.textContent).toContain("Every Monday at 09:00");
  expect(within(item).getByText("Becomes:").parentElement!.textContent).toContain("Every Monday at 10:00");
  expect(screen.queryByRole("button", { name: /Review/ })).toBeNull();
  // What approving does, without the change said twice.
  expect(screen.getByText("What starts running, and when")).toBeTruthy();
  expect(screen.getAllByText(/Change the trigger/)).toHaveLength(1);
});

test("a poll shows what each call sends, and a trigger turned on when it starts again", () => {
  const poll = { kind: "poll", toolId: "tool_mail", action: "search_emails", arguments: { query: "from:bank" }, idPath: "id", interval: 600 };
  render(
    <ProposalSummary
      proposal={{
        ...routing,
        groups: null,
        consequences: [
          { item: 0, kind: "running" },
          { item: 1, kind: "running" },
        ],
        items: [
          { tool: "triggers_create", input: { agentId: "agent_1", name: "Bank", config: poll }, refs: ["agentId"], used: false },
          {
            tool: "triggers_update",
            input: { id: "trigger_1", enabled: true },
            before: { enabled: false, config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } },
            refs: ["id"],
            used: false,
          },
        ],
        names: { ...routing.names, agent_1: { kind: "agent", name: "Clerk" } },
      }}
    />,
  );
  expect(screen.getByText("Each poll calls search_emails with:")).toBeTruthy();
  expect(screen.getByText(/"query": "from:bank"/)).toBeTruthy();
  expect(screen.getByText(/every 10 minutes/)).toBeTruthy();
  expect(screen.getByText("Every Monday at 09:00")).toBeTruthy();
});
