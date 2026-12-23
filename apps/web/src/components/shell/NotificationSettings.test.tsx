// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { NotificationSettings } = await import("./NotificationSettings.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function show() {
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <NotificationSettings />
    </QueryClientProvider>,
  );
}

test("Notifications › what to hear about and how, each switch saved as it is flipped, and a word when no device gets them", async () => {
  fake.notifications.get.mockResolvedValue({ waiting: true, jobFailed: true, push: true });
  fake.notifications.update.mockResolvedValue({ waiting: true, jobFailed: false, push: true });
  fake.push.list.mockResolvedValue({ publicKey: "AAAA", devices: [] });
  show();
  const section = await screen.findByRole("region", { name: "Notifications" });
  const when = within(section).getByRole("group", { name: "Tell me when" });
  const failed = await within(when).findByRole<HTMLInputElement>("switch", { name: "A Job of mine fails" });
  await vi.waitFor(() => expect(failed.checked).toBe(true));
  expect(within(when).getByRole<HTMLInputElement>("switch", { name: "An approval or question waits for me" }).checked).toBe(true);
  const by = within(section).getByRole("group", { name: "Tell me by" });
  expect(within(by).getByRole<HTMLInputElement>("switch", { name: "Notifications on my devices" }).checked).toBe(true);
  expect(await within(by).findByText("No device gets notifications yet. Turn them on here, on each phone or computer you use.")).toBeTruthy();
  await userEvent.click(failed);
  expect(fake.notifications.update.mock.calls[0]![0]).toEqual({ jobFailed: false });
  expect((await within(section).findByRole("status")).textContent).toBe("Saved.");
  await vi.waitFor(() => expect(failed.checked).toBe(false));
});

test("Notifications › a switch the server didn't save stays as it was and says so", async () => {
  fake.notifications.get.mockResolvedValue({ waiting: true, jobFailed: true, push: true });
  fake.notifications.update.mockRejectedValue(new Error("offline"));
  fake.push.list.mockResolvedValue({ publicKey: "AAAA", devices: [] });
  show();
  const waiting = await screen.findByRole<HTMLInputElement>("switch", { name: "An approval or question waits for me" });
  await vi.waitFor(() => expect(waiting.disabled).toBe(false));
  await userEvent.click(waiting);
  expect((await screen.findByRole("alert")).textContent).toBe("That didn't save. Try again.");
  expect(waiting.checked).toBe(true);
});
