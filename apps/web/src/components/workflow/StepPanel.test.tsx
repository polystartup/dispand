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

test("StepPanel › the arrow keys only move through the trigger's types; Space, Enter or a click picks one, and picking it again keeps it", async () => {
  fake.spending.workspace.mockResolvedValue({ timeZone: "UTC", timeZoneSet: true } as never);
  const onChange = vi.fn();
  function Harness() {
    const [def, setDef] = useState<WorkflowDef>({
      ...button,
      trigger: { type: "schedule", field: { type: "schedule", id: "start", key: "start", label: "Start", cron: "0 9 * * *", timezone: "UTC" } },
    });
    const change = (next: WorkflowDef) => {
      onChange(next.trigger.field.type);
      setDef(next);
    };
    return <StepPanel def={def} nodeId="start" agents={[]} expected={{}} issues={[]} tables={[]} tableList={[]} onChange={change} onClose={() => {}} />;
  }
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Harness />
    </QueryClientProvider>,
  );
  const [toButton, toChat, toSchedule] = ["Button", "Chat", "Schedule"].map((name) => screen.getByRole<HTMLButtonElement>("radio", { name })) as [
    HTMLButtonElement,
    HTMLButtonElement,
    HTMLButtonElement,
  ];
  await waitFor(() => expect(toSchedule.disabled).toBe(false));
  const arrowTo = async (key: string, to: HTMLElement) => {
    // Held until the focus has moved, as a key press is.
    await userEvent.keyboard(`{${key}>}`);
    await waitFor(() => expect(document.activeElement).toBe(to));
    await userEvent.keyboard(`{/${key}}`);
  };
  toSchedule.focus();
  await arrowTo("ArrowLeft", toChat);
  // A type picked in passing would be saved, and the saved schedule deleted with its pause and its owner.
  expect(onChange).not.toHaveBeenCalled();
  expect(toSchedule.getAttribute("aria-checked")).toBe("true");
  await userEvent.keyboard(" ");
  expect(onChange.mock.calls).toEqual([["chat"]]);
  expect(toChat.getAttribute("aria-checked")).toBe("true");
  await arrowTo("ArrowLeft", toButton);
  await userEvent.keyboard("{Enter}");
  await userEvent.click(toSchedule);
  await userEvent.click(toSchedule);
  expect(onChange.mock.calls).toEqual([["chat"], ["button"], ["schedule"]]);
  expect(toSchedule.getAttribute("aria-checked")).toBe("true");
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

test("StepPanel › a schedule that waits for its person says so, can't be resumed, and can be taken over", async () => {
  fake.runners.subscriptions.mockResolvedValue([]);
  const apply = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <StepPanel
        {...{ nodeId: "start", agents: [], expected: {}, issues: [], tables: [], tableList: [], onChange: () => {}, onClose: () => {} }}
        def={{
          ...button,
          trigger: { type: "schedule", field: { type: "schedule", id: "start", key: "start", label: "Start", cron: "0 9 * * *", timezone: "UTC" } },
        }}
        schedule={{ enabled: false, nextFireAt: new Date(), waitsFor: "Bob", owner: { name: "Bob", you: false }, workspaceKey: false }}
        ownership={{ apply, busy: false, failed: false }}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByText("Off until Bob accepts their invitation.")).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>("switch", { name: "Paused" }).disabled).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Make it mine" }));
  expect(apply).toHaveBeenCalledWith({ takeOver: true });
});
