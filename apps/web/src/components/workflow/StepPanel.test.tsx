// @vitest-environment jsdom
import type { WorkflowDef } from "@dispand/domain/workflows/model";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { StepPanel } = await import("./StepPanel.tsx");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const button: WorkflowDef = { trigger: { type: "manual", field: { type: "button", id: "start", key: "start", label: "Start" } }, steps: [], edges: [] };

test("StepPanel › a workflow's new schedule starts in the workspace's budget time zone, once that is known, and otherwise in the browser's", async () => {
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ timeZone: "Asia/Tokyo" } as Intl.ResolvedDateTimeFormatOptions);
  for (const [read, timezone] of [
    [{ timeZone: "America/Denver", timeZoneSet: true }, "America/Denver"],
    [{ timeZone: "UTC", timeZoneSet: false }, "Asia/Tokyo"],
  ] as const) {
    fake.spending.workspace.mockResolvedValue(read as never);
    const onChange = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <StepPanel def={button} nodeId="start" agents={[]} expected={{}} issues={[]} tables={[]} tableList={[]} onChange={onChange} onClose={() => {}} />
      </QueryClientProvider>,
    );
    const schedule = screen.getByRole<HTMLButtonElement>("radio", { name: "Schedule" });
    expect(schedule.disabled).toBe(true);
    await waitFor(() => expect(schedule.disabled).toBe(false));
    await userEvent.click(schedule);
    expect(onChange).toHaveBeenCalledWith({
      ...button,
      trigger: { type: "schedule", field: { id: "start", key: "start", label: "Start", type: "schedule", cron: "0 9 * * 1-5", timezone } },
    });
    cleanup();
  }
});

test("StepPanel › the arrow keys move through the trigger's types and pick one", async () => {
  fake.spending.workspace.mockResolvedValue({ timeZone: "UTC", timeZoneSet: true } as never);
  function Harness() {
    const [def, setDef] = useState(button);
    return <StepPanel def={def} nodeId="start" agents={[]} expected={{}} issues={[]} tables={[]} tableList={[]} onChange={setDef} onClose={() => {}} />;
  }
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Harness />
    </QueryClientProvider>,
  );
  screen.getByRole("radio", { name: "Button" }).focus();
  await userEvent.keyboard("{ArrowRight>}");
  const chat = screen.getByRole("radio", { name: "Chat" });
  // Held until the focus has moved, as a key press is.
  await waitFor(() => expect(document.activeElement).toBe(chat));
  expect(chat.getAttribute("aria-checked")).toBe("true");
});

test.each([
  [
    "a chat's agent and prompt",
    "Chat",
    { type: "manual", field: { type: "chat", id: "start", key: "start", label: "Start", agentId: "agent_1", prompt: "Answer briefly." } },
  ],
  [
    "a schedule's cron and time zone",
    "Schedule",
    { type: "schedule", field: { type: "schedule", id: "start", key: "start", label: "Start", cron: "*/7 8-18 * * 1-5", timezone: "Asia/Tokyo" } },
  ],
] as [string, string, WorkflowDef["trigger"]][])("StepPanel › %s come back with the trigger's type, under its current name", async (_, type, trigger) => {
  fake.spending.workspace.mockResolvedValue({ timeZone: "UTC", timeZoneSet: true } as never);
  const onChange = vi.fn();
  function Harness() {
    const [def, setDef] = useState<WorkflowDef>({ ...button, trigger });
    onChange(def);
    return <StepPanel def={def} nodeId="start" agents={[]} expected={{}} issues={[]} tables={[]} tableList={[]} onChange={setDef} onClose={() => {}} />;
  }
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Harness />
    </QueryClientProvider>,
  );
  const back = screen.getByRole<HTMLButtonElement>("radio", { name: type });
  await waitFor(() => expect(back.disabled).toBe(false));
  await userEvent.click(screen.getByRole("radio", { name: "Button" }));
  expect(onChange).toHaveBeenLastCalledWith(button);
  await userEvent.type(screen.getByLabelText("Name"), "ed");
  await userEvent.click(back);
  expect(onChange).toHaveBeenLastCalledWith({ ...button, trigger: { ...trigger, field: { ...trigger.field, key: "started", label: "Started" } } });
});
