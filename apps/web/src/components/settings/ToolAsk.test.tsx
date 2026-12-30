// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { ToolAsk } from "./ToolAsk.tsx";

afterEach(cleanup);

const unused = { asked: 0, allowed: 0, declined: 0, people: 0, ran: 0 };
const actions = [
  { name: "search", description: "Finds messages.", readOnly: true, permission: "run" as const, last30Days: unused },
  { name: "send", description: "Sends a message.", readOnly: false, permission: "ask" as const, last30Days: unused },
];

test("ToolAsk says how many actions ask, and shows each with the tool's own read-only claim", async () => {
  render(<ToolAsk tool="Mail" actions={actions} onChange={() => {}} />);
  expect(screen.getByText("2 actions, 1 asks before use")).toBeTruthy();
  await userEvent.setup().click(screen.getByText("2 actions, 1 asks before use"));
  expect(screen.getByRole<HTMLInputElement>("switch", { name: "Ask before Mail search" }).checked).toBe(false);
  expect(screen.getByRole<HTMLInputElement>("switch", { name: "Ask before Mail send" }).checked).toBe(true);
  // The hint is the tool's claim, said as one, and only where the tool makes it.
  expect(screen.getAllByText("read-only, according to the tool")).toHaveLength(1);
  expect(screen.getByText("Finds messages.")).toBeTruthy();
});

test("ToolAsk hands each change over, and holds the switches while one is being saved", async () => {
  const seen = vi.fn();
  const { rerender } = render(<ToolAsk tool="Mail" actions={actions} onChange={seen} />);
  const user = userEvent.setup();
  await user.click(screen.getByText("2 actions, 1 asks before use"));
  await user.click(screen.getByRole("switch", { name: "Ask before Mail send" }));
  expect(seen).toHaveBeenLastCalledWith("send", "run");
  await user.click(screen.getByRole("switch", { name: "Ask before Mail search" }));
  expect(seen).toHaveBeenLastCalledWith("search", "ask");
  rerender(<ToolAsk tool="Mail" actions={actions} onChange={seen} busy />);
  expect(screen.getByRole<HTMLInputElement>("switch", { name: "Ask before Mail send" }).disabled).toBe(true);
});

test("ToolAsk says so when a tool lists no action", () => {
  render(<ToolAsk tool="Mail" actions={[]} onChange={() => {}} />);
  expect(screen.getByText("No actions listed.")).toBeTruthy();
});

test("disabled actions hide the Ask switch and re-enable as Ask, including read-only actions", async () => {
  const change = vi.fn();
  const off = [{ ...actions[0]!, permission: "off" as const }];
  const { rerender } = render(<ToolAsk tool="Mail" actions={off} onChange={change} />);
  const user = userEvent.setup();
  await user.click(screen.getByText("1 action, 0 ask before use, 1 off"));
  expect(screen.queryByRole("switch")).toBeNull();
  const enable = screen.getByRole<HTMLInputElement>("checkbox", { name: "Enable Mail search" });
  expect(enable.checked).toBe(false);
  await user.click(enable);
  expect(change).toHaveBeenLastCalledWith("search", "ask");
  rerender(<ToolAsk tool="Mail" actions={[actions[0]!]} onChange={change} />);
  await user.click(screen.getByRole("checkbox", { name: "Enable Mail search" }));
  expect(change).toHaveBeenLastCalledWith("search", "off");
});

test.each([
  ["ask", { asked: 41, allowed: 41, people: 2 }, "Asked 41 times in 30 days: 41 allowed, 0 declined, by 2 people."],
  ["ask", { asked: 3, allowed: 1, declined: 1, people: 1 }, "Asked 3 times in 30 days: 1 allowed, 1 declined, by 1 person."],
  // Nobody answered yet, or who did isn't known.
  ["ask", { asked: 1 }, "Asked 1 time in 30 days: 0 allowed, 0 declined."],
  ["run", { ran: 120 }, "Ran 120 times in 30 days without asking."],
  ["run", { ran: 1, asked: 4, allowed: 4, people: 1 }, "Ran 1 time in 30 days without asking."],
  ["ask", {}, "Not used in 30 days."],
  ["run", {}, "Not used in 30 days."],
  ["off", {}, "Not used in 30 days."],
  // Its permission changed since: what happened, never "Not used".
  ["run", { asked: 2, allowed: 2, people: 1 }, "Asked 2 times in 30 days: 2 allowed, 0 declined, by 1 person."],
  ["ask", { ran: 7 }, "Ran 7 times in 30 days without asking."],
  ["off", { asked: 2, declined: 2, people: 1, ran: 5 }, "Asked 2 times in 30 days: 0 allowed, 2 declined, by 1 person."],
  ["off", { ran: 5 }, "Ran 5 times in 30 days without asking."],
] as const)("an action on %s used %o reads as such, beside its checkbox", (permission, used, line) => {
  render(<ToolAsk tool="Mail" actions={[{ ...actions[1]!, permission, last30Days: { ...unused, ...used } }]} onChange={() => {}} />);
  const shown = screen.getByText(line);
  expect(screen.getByRole("group", { name: "Actions of Mail", hidden: true }).contains(shown)).toBe(true);
  expect(screen.getByRole("checkbox", { name: "Enable Mail send", hidden: true }).getAttribute("aria-describedby")).toBe(shown.id);
});

test.each(["run", "ask", "off"] as const)("an action on %s whose calls aren't known says nothing rather than that it wasn't used", (permission) => {
  render(<ToolAsk tool="Mail" actions={[{ ...actions[0]!, permission, last30Days: { ...unused, ran: null } }]} onChange={() => {}} />);
  expect(screen.queryByText(/30 days/)).toBeNull();
  expect(screen.getByRole("checkbox", { name: "Enable Mail search", hidden: true }).hasAttribute("aria-describedby")).toBe(false);
});

test("publish_branch set to run says plainly that pushes then land without anyone seeing their commits", () => {
  const publish = { name: "publish_branch", description: "Pushes a staged branch.", readOnly: false, last30Days: unused };
  const warning = "Running without asking: the agent's pushes go to GitHub without anyone seeing their commits first.";
  const { rerender } = render(<ToolAsk tool="GitHub" actions={[{ ...publish, permission: "ask" }]} onChange={() => {}} />);
  expect(screen.queryByText(warning)).toBeNull();
  rerender(<ToolAsk tool="GitHub" actions={[{ ...publish, permission: "run" }]} onChange={() => {}} />);
  expect(screen.getByText(warning)).toBeTruthy();
});

test("queue_merge asks by default; set to run, it says the agent must check the review itself", () => {
  const merge = { name: "queue_merge", description: "Merges a pull request.", readOnly: false, last30Days: unused };
  const warning = "Merges any pull request this account can merge, without asking you. Make sure this agent checks the review first.";
  const { rerender } = render(<ToolAsk tool="GitHub" actions={[{ ...merge, permission: "ask" }]} onChange={() => {}} />);
  expect(screen.getByRole("switch", { name: "Ask before GitHub queue_merge" })).toBeTruthy();
  expect(screen.queryByText(warning)).toBeNull();
  rerender(<ToolAsk tool="GitHub" actions={[{ ...merge, permission: "run" }]} onChange={() => {}} />);
  expect(screen.getByText(warning)).toBeTruthy();
});
