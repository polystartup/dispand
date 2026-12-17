// @vitest-environment jsdom
import type { WorkflowDef } from "@dispand/domain/workflows/model";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
