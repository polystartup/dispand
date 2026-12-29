// @vitest-environment jsdom
import type { LimitRule } from "@dispand/domain/agents/limits";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";
import "../../test/jsdom-shims.ts";
import type { ActionLimits } from "./ToolLimits.tsx";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { ToolAsk } = await import("./ToolAsk.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const SMALL: LimitRule = { argument: "amount", operator: "atMost", value: 50 };
const THEIRS: LimitRule = { argument: "to", operator: "endsWith", value: "@example.com" };
const none: ActionLimits = {
  runWhen: [],
  neverWhen: [],
  ended: null,
  schema: "print",
  arguments: [
    { name: "amount", type: "number", description: "In euros." },
    { name: "to", type: "text", description: "" },
  ],
};
const RUN = "Run without asking when…";
const NEVER = "Never when…";
/** A control of the first rule of a list, by its name. */
const first = (what: string, list: string) => `${what} rule ${1}, ${list}`;

function mount(limits: Partial<ActionLimits> | null = {}, permission: "ask" | "run" | "off" = "ask", alwaysAsks = false) {
  const last30Days = { asked: 0, allowed: 0, declined: 0, people: 0, ran: 0 };
  const client = createQueryClient();
  const outer = vi.fn((e: React.SyntheticEvent) => e.preventDefault());
  const page = (given: Partial<ActionLimits> | null) => (
    <QueryClientProvider client={client}>
      <form onSubmit={outer}>
        <ToolAsk
          tool="Bank"
          actions={[
            {
              name: "pay",
              description: "",
              readOnly: false,
              permission,
              last30Days,
              limits: given && { ...none, ...given },
              ...(alwaysAsks ? { alwaysAsks: true as const } : {}),
            },
          ]}
          onChange={() => {}}
          limited={{ agentId: "agent_1", toolId: "tool_1" }}
        />
      </form>
    </QueryClientProvider>
  );
  const { rerender } = render(page(limits));
  for (const d of document.querySelectorAll("details")) if (d.querySelector("details")) d.open = true;
  return { user: userEvent.setup(), outer, refresh: (given: Partial<ActionLimits>) => rerender(page(given)) };
}

const group = (name: string) => within(screen.getByRole("group", { name }));
const disclosure = () => screen.getByText(/^(Limits|\d limits?)$/).closest("details")!;

test("limits start closed, count what is set, and are offered only where they can be", () => {
  mount();
  expect(disclosure().open).toBe(false);
  expect(screen.getByText("Limits")).toBeTruthy();
  cleanup();
  mount({ runWhen: [SMALL], neverWhen: [THEIRS] });
  expect(screen.getByText("2 limits")).toBeTruthy();
  // Off, on a runner's tool, or with nothing to set one on: none.
  const without: Parameters<typeof mount>[] = [[{}, "off"], [null], [{ arguments: [] }]];
  for (const [limits, permission] of without) {
    cleanup();
    mount(limits, permission);
    expect(screen.queryByText("Limits")).toBeNull();
  }
});

test("a rule is added to each list and both are saved at once, never the form around them", async () => {
  fake.agents.setToolLimits.mockResolvedValue({ ok: true });
  const { user, outer } = mount();
  await user.click(screen.getByText("Limits"));
  expect(screen.getByText(/^A call missing one of these, or with something unexpected, asks\./)).toBeTruthy();
  await user.click(group(RUN).getByRole("button"));
  await user.type(group(RUN).getByLabelText(first("Value of", RUN)), "50");
  await user.click(group(NEVER).getByRole("button"));
  await user.click(group(NEVER).getByRole("combobox", { name: first("Argument of", NEVER) }));
  await user.click(screen.getByRole("option", { name: "to" }));
  // Its comparisons are the text's.
  await user.click(group(NEVER).getByRole("combobox", { name: first("Comparison of", NEVER) }));
  expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["is one of", "is not one of", "ends with"]);
  await user.click(screen.getByRole("option", { name: "is one of" }));
  await user.type(group(NEVER).getByLabelText(first("Value of", NEVER)), "ana, bo,, ana{Enter}");
  expect(fake.agents.setToolLimits.mock.calls.map((c) => c[0])).toEqual([
    {
      agentId: "agent_1",
      toolId: "tool_1",
      action: "pay",
      schema: "print",
      runWhen: [SMALL],
      neverWhen: [{ argument: "to", operator: "oneOf", value: ["ana", "bo"] }],
    },
  ]);
  expect(await screen.findByText("Saved")).toBeTruthy();
  expect(outer).not.toHaveBeenCalled();
});

test("what isn't filled in says so in its row, and nothing is sent; a list holds three", async () => {
  const { user } = mount();
  await user.click(screen.getByText("Limits"));
  const add = () => group(RUN).queryByRole("button", { name: `Add to “${RUN}”` });
  await user.click(add()!);
  await user.click(screen.getByRole("button", { name: "Save limits" }));
  expect(screen.getByRole("alert").textContent).toBe("Enter a number.");
  expect(group(RUN).getByLabelText(first("Value of", RUN)).getAttribute("aria-invalid")).toBe("true");
  expect(fake.agents.setToolLimits).not.toHaveBeenCalled();
  await user.click(add()!);
  await user.click(add()!);
  expect(add()).toBeNull();
});

test("a save names the tool and input the rules were read from, not one refreshed since", async () => {
  fake.agents.setToolLimits.mockResolvedValue({ ok: true });
  const { user, refresh } = mount({ runWhen: [SMALL] });
  refresh({ runWhen: [SMALL], schema: "moved" });
  await user.click(screen.getByText("1 limit"));
  await user.click(screen.getByRole("button", { name: "Save limits" }));
  expect(fake.agents.setToolLimits.mock.calls[0]![0]).toMatchObject({ schema: "print", runWhen: [SMALL] });
});

test("removing the last rules saves none", async () => {
  fake.agents.setToolLimits.mockResolvedValue({ ok: true });
  const { user } = mount({ neverWhen: [THEIRS] });
  await user.click(screen.getByText("1 limit"));
  expect(group(NEVER).getByLabelText<HTMLInputElement>(first("Value of", NEVER)).value).toBe("@example.com");
  await user.click(screen.getByRole("button", { name: first("Remove", NEVER) }));
  await user.click(screen.getByRole("button", { name: "Save limits" }));
  expect(fake.agents.setToolLimits.mock.calls[0]![0]).toMatchObject({ runWhen: [], neverWhen: [] });
});

test("on Run, what lets a call run waits for Ask and is kept; what refuses one is set as ever", async () => {
  fake.agents.setToolLimits.mockResolvedValue({ ok: true });
  const { user } = mount({ runWhen: [SMALL] }, "run");
  await user.click(screen.getByText("1 limit"));
  expect(group(RUN).getByText("Applies when set to Ask.")).toBeTruthy();
  expect(group(RUN).getByLabelText<HTMLInputElement>(first("Value of", RUN)).disabled).toBe(true);
  expect(group(NEVER).getByRole<HTMLButtonElement>("button").disabled).toBe(false);
  await user.click(screen.getByRole("button", { name: "Save limits" }));
  expect(fake.agents.setToolLimits.mock.calls[0]![0]).toMatchObject({ runWhen: [SMALL] });
});

test("ended, the old rules are listed to read, and set again from nothing", async () => {
  const { user } = mount({ runWhen: [SMALL], neverWhen: [THEIRS], ended: "input" });
  await user.click(screen.getByText("2 limits"));
  expect(screen.getByText("These limits ended because the action's input changed. Set them again.")).toBeTruthy();
  expect(screen.getByText("Run without asking when amount is at most 50")).toBeTruthy();
  expect(screen.getByText("Never when to ends with @example.com")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("spinbutton")).toBeNull();
});

test("an action that always asks offers no “run when”: only what refuses a call, and a save drops any older one", async () => {
  fake.agents.setToolLimits.mockResolvedValue({ ok: true });
  const { user } = mount({ runWhen: [SMALL], neverWhen: [THEIRS] }, "ask", true);
  // The older "run when" isn't counted: it doesn't apply.
  await user.click(screen.getByText("1 limit"));
  expect(screen.queryByRole("group", { name: RUN })).toBeNull();
  expect(screen.getByText("Always asks: only “Never when…” applies.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Save limits" }));
  expect(fake.agents.setToolLimits.mock.calls[0]![0]).toMatchObject({ runWhen: [], neverWhen: [THEIRS] });
});
