// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { DataRetention } = await import("./DataRetention.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("the organization's data retention shows its three settings and saves them together, within 1 to 3,650 days", async () => {
  fake.organization.retention.mockResolvedValue({ personDays: 90, auditDays: 730, contentDays: 90 });
  fake.organization.setRetention.mockResolvedValue({ personDays: 30, auditDays: 365, contentDays: 30 });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DataRetention />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "Data retention" })).toBeTruthy();
  const person = screen.getByLabelText<HTMLInputElement>("Permanently delete users and their data");
  const audit = screen.getByLabelText<HTMLInputElement>("Prune audit records and runs older than");
  const content = screen.getByLabelText<HTMLInputElement>("Remove run transcripts, row change values and polled items older than");
  expect([person.value, audit.value, content.value]).toEqual(["90", "730", "90"]);
  expect(content.getAttribute("aria-describedby")).toBe("retention-content-kept");
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save" });
  expect(save.disabled).toBe(true);
  const user = userEvent.setup();
  await user.clear(audit);
  await user.type(audit, "3651");
  expect(screen.getByRole("alert").textContent).toBe("A whole number of days from 1 to 3,650");
  expect(save.disabled).toBe(true);
  await user.clear(audit);
  await user.type(audit, "365");
  await user.clear(content);
  await user.type(content, "0");
  expect(screen.getByRole("alert").textContent).toBe("A whole number of days from 1 to 3,650");
  expect(save.disabled).toBe(true);
  await user.clear(content);
  await user.type(content, "30");
  await user.clear(person);
  await user.type(person, "30");
  await user.click(save);
  expect(fake.organization.setRetention.mock.calls[0]![0]).toEqual({ personDays: 30, auditDays: 365, contentDays: 30 });
});
