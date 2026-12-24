// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { createI18n, type Language } from "../../lib/i18n.ts";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { NotificationSettings } = await import("./NotificationSettings.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

function show(language: Language = "en") {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <NotificationSettings />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

test("Notifications › what to hear about and how, each switch saved as it is flipped, and a word when no device gets them", async () => {
  fake.notifications.get.mockResolvedValue({
    waiting: true,
    jobFailed: true,
    push: true,
    email: false,
    summaryHour: null,
    summaryTimeZone: null,
    mail: "noMail",
    address: "ada@example.com",
  });
  fake.notifications.update.mockResolvedValue({ waiting: true, jobFailed: false, push: true, email: false, summaryHour: null, summaryTimeZone: null });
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
  fake.notifications.get.mockResolvedValue({
    waiting: true,
    jobFailed: true,
    push: true,
    email: false,
    summaryHour: null,
    summaryTimeZone: null,
    mail: "noMail",
    address: "ada@example.com",
  });
  fake.notifications.update.mockRejectedValue(new Error("offline"));
  fake.push.list.mockResolvedValue({ publicKey: "AAAA", devices: [] });
  show();
  const waiting = await screen.findByRole<HTMLInputElement>("switch", { name: "An approval or question waits for me" });
  await vi.waitFor(() => expect(waiting.disabled).toBe(false));
  await userEvent.click(waiting);
  expect((await screen.findByRole("alert")).textContent).toBe("That didn't save. Try again.");
  expect(waiting.checked).toBe(true);
});

test("Notifications › e-mail: a switch with the address where it can go, else why not and what to do instead", async () => {
  const settings = { waiting: true, jobFailed: true, push: true, email: false, summaryHour: null, summaryTimeZone: null, address: "ada@example.com" };
  fake.notifications.get.mockResolvedValue({ ...settings, mail: "ready" });
  fake.notifications.update.mockResolvedValue({ waiting: true, jobFailed: true, push: true, email: true, summaryHour: null, summaryTimeZone: null });
  fake.push.list.mockResolvedValue({ publicKey: "AAAA", devices: [] });
  show();
  const email = await screen.findByRole<HTMLInputElement>("switch", { name: "E-mail to ada@example.com" });
  await vi.waitFor(() => expect(email.disabled).toBe(false));
  expect(email.checked).toBe(false);
  await userEvent.click(email);
  expect(fake.notifications.update.mock.calls[0]![0]).toEqual({ email: true });
  await vi.waitFor(() => expect(email.checked).toBe(true));
  cleanup();
  fake.notifications.get.mockResolvedValue({ ...settings, mail: "noMail" });
  show();
  expect(await screen.findByText("This Dispand doesn't send e-mail. Turn on notifications on your devices instead.")).toBeTruthy();
  expect(screen.queryByRole("switch", { name: /E-mail/ })).toBeNull();
  cleanup();
  fake.notifications.get.mockResolvedValue({ ...settings, mail: "unverified" });
  show();
  expect(await screen.findByText("Your e-mail address isn't verified, so nothing is sent to it.")).toBeTruthy();
});

/** The browser says it is in `zone`. */
const inZone = (zone: string) => {
  const { resolvedOptions } = Intl.DateTimeFormat.prototype;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...resolvedOptions.call(this), timeZone: zone };
  });
};
type Settings = import("../../test/fake-api.ts").Outputs["notifications"]["get"];
/** Your settings as the server keeps them: each update answers what it changed. */
function kept(over: Partial<Settings> = {}) {
  let settings: Settings = {
    waiting: true,
    jobFailed: true,
    push: true,
    email: false,
    summaryHour: null,
    summaryTimeZone: null,
    mail: "noMail",
    address: "",
    ...over,
  };
  fake.notifications.get.mockImplementation(async () => settings);
  fake.notifications.update.mockImplementation(async (change) => (settings = { ...settings, ...change }));
  fake.push.list.mockResolvedValue({ publicKey: "AAAA", devices: [] });
}

test("Notifications › a morning summary: off to start, on at 8:00 in this browser's zone, at another hour, and off again", async () => {
  inZone("Europe/Paris");
  kept();
  show();
  const when = await screen.findByRole("group", { name: "Tell me when" });
  const on = within(when).getByRole<HTMLInputElement>("switch", { name: "A morning summary, at 8:00" });
  await vi.waitFor(() => expect(on.disabled).toBe(false));
  expect(on.checked).toBe(false);
  expect(within(when).queryByText(/Europe/)).toBeNull();
  await userEvent.click(on);
  expect(fake.notifications.update.mock.lastCall![0]).toEqual({ summaryHour: 8, summaryTimeZone: "Europe/Paris" });
  expect(await within(when).findByText("8:00, Europe/Paris")).toBeTruthy();
  const hour = within(when).getByRole<HTMLSelectElement>("combobox", { name: "Hour of the morning summary" });
  expect([...hour.options].map((o) => o.text)).toEqual(["5:00", "6:00", "7:00", "8:00", "9:00", "10:00", "11:00"]);
  await userEvent.selectOptions(hour, "7:00");
  expect(fake.notifications.update.mock.lastCall![0]).toEqual({ summaryHour: 7, summaryTimeZone: "Europe/Paris" });
  expect(await within(when).findByText("7:00, Europe/Paris")).toBeTruthy();
  await userEvent.click(within(when).getByRole("switch", { name: "A morning summary, at 7:00" }));
  expect(fake.notifications.update.mock.lastCall![0]).toEqual({ summaryHour: null });
  await vi.waitFor(() => expect(within(when).queryByText(/Europe/)).toBeNull());
});

test("Notifications › the summary's zone: changed by hand, and this browser's offered when it differs, never taken by itself", async () => {
  inZone("America/New_York");
  kept({ summaryHour: 8, summaryTimeZone: "Europe/Paris" });
  show();
  expect(await screen.findByText("8:00, Europe/Paris")).toBeTruthy();
  expect(screen.getByText("Your browser is in America/New_York:")).toBeTruthy();
  expect(fake.notifications.update).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "use it?" }));
  expect(fake.notifications.update.mock.lastCall![0]).toEqual({ summaryTimeZone: "America/New_York" });
  expect(await screen.findByText("8:00, America/New_York")).toBeTruthy();
  expect(screen.queryByText(/Your browser is in/)).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Change" }));
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "Time zone" }), "Asia/Tokyo");
  expect(fake.notifications.update.mock.lastCall![0]).toEqual({ summaryTimeZone: "Asia/Tokyo" });
  expect(await screen.findByText("8:00, Asia/Tokyo")).toBeTruthy();
});

test("Notifications › the morning summary in French", async () => {
  inZone("America/New_York");
  kept({ summaryHour: 8, summaryTimeZone: "Europe/Paris" });
  show("fr");
  expect(await screen.findByRole("switch", { name: "Un résumé du matin, à 8:00" })).toBeTruthy();
  expect(await screen.findByText("Votre navigateur est à America/New_York :")).toBeTruthy();
  expect(screen.getByRole("button", { name: "l’utiliser ?" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Changer" })).toBeTruthy();
});
