// @vitest-environment jsdom
import type { ChatSelection } from "@dispand/domain/harnesses/model";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import "../../test/jsdom-shims.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { agentRow, cloudHarness } = await import("../../test/fixtures.ts");
const { AssistantSettings } = await import("./AssistantSettings.tsx");

const onChange = vi.fn();
const onPickAgent = vi.fn();
let phone = true;

beforeEach(() => {
  phone = true;
  vi.stubGlobal("matchMedia", () => ({ matches: phone, addEventListener: () => {}, removeEventListener: () => {} }));
  fake.agents.list.mockResolvedValue([
    agentRow({ model: "model-1" }),
    agentRow({ id: "agent_2", name: "Reviewer" }),
    agentRow({ id: "agent_3", name: "Scout", plugin: { id: "plugin_1", name: "news" } }),
  ]);
  fake.harnesses.list.mockResolvedValue([cloudHarness(), cloudHarness({ id: "harness_2", name: "Local model", kind: "openai-compatible" })]);
  fake.harnesses.models.mockResolvedValue([
    { id: "model-1", label: "Model One" },
    { id: "model-2", label: "Model Two" },
  ]);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function Host({ disabled = false, initial }: { disabled?: boolean; initial?: ChatSelection }) {
  const [selection, setSelection] = useState(initial);
  return (
    <AssistantSettings
      agentId="agent_1"
      selection={selection}
      disabled={disabled}
      saving={false}
      onPickAgent={onPickAgent}
      onChange={(next) => {
        onChange(next);
        setSelection(next);
      }}
    />
  );
}

async function open(props: Parameters<typeof Host>[0] = {}) {
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Host {...props} />
    </QueryClientProvider>,
  );
  const trigger = await screen.findByRole("button", { name: /model-1.*Clerk settings/ });
  await user.click(trigger);
  return { user, trigger, sheet: screen.getByRole("dialog") };
}

const row = (sheet: HTMLElement, name: RegExp) => within(sheet).findByRole("button", { name });

test("a phone's sheet names each setting with its value, and a picked model returns to them", async () => {
  const { user, sheet } = await open();
  expect(within(sheet).getByRole("heading", { name: "Conversation settings" })).toBeTruthy();
  await row(sheet, /^Agent Clerk$/);
  await row(sheet, /^Harness Claude API$/);
  await row(sheet, /^Reasoning Default$/);
  expect(within(sheet).getByText("Agent default")).toBeTruthy();

  await user.click(await row(sheet, /^Model Model One$/));
  expect(document.activeElement).toBe(within(sheet).getByRole("button", { name: "Back" }));
  expect(within(sheet).getByRole("button", { name: "Custom model…" })).toBeTruthy();
  await user.type(within(sheet).getByRole("searchbox", { name: "Search models" }), "two");
  expect(within(sheet).queryByRole("button", { name: /Model One/ })).toBeNull();
  await user.click(within(sheet).getByRole("button", { name: "Model Two" }));

  expect(onChange).toHaveBeenCalledWith({ harnessId: "harness_1", model: "model-2", effort: null });
  expect(document.activeElement).toBe(await row(sheet, /^Model Model Two$/));
  expect(within(sheet).getByText("This conversation")).toBeTruthy();
});

test("Escape leaves a picker for the summary, then closes the sheet and returns to its button", async () => {
  const { user, sheet, trigger } = await open();
  await user.click(await row(sheet, /^Harness/));
  // The ticked harness changes nothing, and still returns.
  await user.click(within(sheet).getByRole("button", { name: /^Claude API/, pressed: true }));
  expect(onChange).not.toHaveBeenCalled();
  await user.click(await row(sheet, /^Reasoning/));
  await user.keyboard("{Escape}");
  expect(document.activeElement).toBe(await row(sheet, /^Reasoning/));
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
});

test("a harness without reasoning has no Reasoning row", async () => {
  const { user, sheet } = await open();
  await user.click(await row(sheet, /^Harness/));
  await user.click(within(sheet).getByRole("button", { name: /^Local model/ }));
  expect(onChange).toHaveBeenCalledWith({ harnessId: "harness_2", model: null, effort: null });
  await row(sheet, /^Harness Local model$/);
  expect(within(sheet).queryByRole("button", { name: /^Reasoning/ })).toBeNull();
});

test("without any harness there is no Harness row, and the model says why", async () => {
  fake.harnesses.list.mockResolvedValue([]);
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Host />
    </QueryClientProvider>,
  );
  await user.click(await screen.findByRole("button", { name: /Clerk settings/ }));
  const sheet = screen.getByRole("dialog");
  await row(sheet, /^Agent Clerk$/);
  expect(within(sheet).queryByRole("button", { name: /^Harness/ })).toBeNull();
  expect(within(sheet).getByRole("status").textContent).not.toBe("");
});

test("a chat that can't change shows its choices disabled", async () => {
  const { user, sheet } = await open({ disabled: true });
  await user.click(await row(sheet, /^Model/));
  const two = await within(sheet).findByRole("button", { name: "Model Two" });
  expect((two as HTMLButtonElement).disabled).toBe(true);
});

test.each([
  ["another agent", "Reviewer", [["agent_2"]]],
  ["the chat's own agent", "Clerk", []],
])("picking %s closes the sheet", async (_, name, picked) => {
  const { user, sheet } = await open();
  await user.click(await row(sheet, /^Agent/));
  expect(within(sheet).getByRole("searchbox", { name: "Search agents" })).toBeTruthy();
  await user.click(within(sheet).getByRole("button", { name }));
  expect(onPickAgent.mock.calls).toEqual(picked);
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a wider screen keeps the columns", async () => {
  phone = false;
  const { sheet } = await open();
  expect(await within(sheet).findByRole("button", { name: "Models" })).toBeTruthy();
  expect(within(sheet).queryByRole("button", { name: /^Model Model One$/ })).toBeNull();
  expect(within(sheet).queryByRole("button", { name: "Done" })).toBeNull();
});
