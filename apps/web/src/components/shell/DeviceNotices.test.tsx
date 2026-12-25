// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { DeviceNotices } = await import("./DeviceNotices.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

/** This browser allowed notifications and holds a subscription (or none); the server lists two devices. */
function pushBrowser(subscribed: boolean, permission: NotificationPermission = "granted") {
  const subscription = {
    endpoint: "https://push.example.com/laptop",
    toJSON: () => ({ endpoint: "https://push.example.com/laptop", keys: { p256dh: "p", auth: "a" } }),
    unsubscribe: vi.fn(async () => true),
  };
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", { permission, requestPermission: vi.fn(async () => "granted") });
  // Turn on subscribes: from then on, this browser has a subscription.
  const pushManager = { getSubscription: async () => (subscribed ? subscription : null), subscribe: async () => ((subscribed = true), subscription) };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: async () => ({ pushManager }), register: async () => ({ pushManager }), ready: Promise.resolve() },
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
    localStorage.clear();
  });
  fake.push.list.mockResolvedValue({
    publicKey: "AAAA",
    devices: [
      { id: "push_phone", label: "Chrome on Android", language: "en", createdAt: new Date("2026-12-12T09:00:00Z") },
      { id: "push_laptop", label: "Firefox on Linux", language: "en", createdAt: new Date("2026-12-01T09:00:00Z") },
    ],
  });
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DeviceNotices />
    </QueryClientProvider>,
  );
  return subscription;
}

test("each device that gets notifications is listed, this browser marked; Remove takes another one off, Turn off this one", async () => {
  fake.push.refresh.mockResolvedValue({ id: "push_laptop" });
  const subscription = pushBrowser(true);
  const card = await screen.findByRole("region", { name: "Browser notifications" });
  expect(await within(card).findByText("Chrome on Android · since Dec 12, 2026")).toBeTruthy();
  expect(within(card).getByText("This browser")).toBeTruthy();
  await userEvent.click(within(card).getByRole("button", { name: "Remove Chrome on Android" }));
  expect(fake.push.remove).toHaveBeenCalledWith({ id: "push_phone" });
  await userEvent.click(within(card).getByRole("button", { name: "Turn off" }));
  expect(fake.push.unsubscribe).toHaveBeenCalledWith({ endpoint: "https://push.example.com/laptop" });
  expect(subscription.unsubscribe).toHaveBeenCalledOnce();
  expect(await within(card).findByRole("button", { name: "Turn on" })).toBeTruthy();
  // The open tab stops alerting by itself too (`NotificationsBell.tsx`).
  expect(localStorage.getItem("dispand-push-off")).toBe("1");
});

test("a browser removed from the list on another device drops its subscription and reads off, never adding itself back", async () => {
  fake.push.refresh.mockResolvedValue({ id: null });
  const subscription = pushBrowser(true);
  const card = await screen.findByRole("region", { name: "Browser notifications" });
  expect(await within(card).findByRole("button", { name: "Turn on" })).toBeTruthy();
  expect(subscription.unsubscribe).toHaveBeenCalledOnce();
  expect(fake.push.subscribe).not.toHaveBeenCalled();
  expect(localStorage.getItem("dispand-push-off")).toBe("1");
});

test("a Turn off the server didn't take leaves this browser on and says so", async () => {
  fake.push.refresh.mockResolvedValue({ id: "push_laptop" });
  fake.push.unsubscribe.mockRejectedValue(new Error("offline"));
  const subscription = pushBrowser(true);
  const card = await screen.findByRole("region", { name: "Browser notifications" });
  await userEvent.click(await within(card).findByRole("button", { name: "Turn off" }));
  expect((await within(card).findByRole("alert")).textContent).toBe("That didn't go through. Try again.");
  expect(subscription.unsubscribe).not.toHaveBeenCalled();
  expect(within(card).getByRole("button", { name: "Turn off" })).toBeTruthy();
});

test("Turn on in a browser turned off before: once the server takes it, it is on, offers Turn off, and the open tab stays quiet", async () => {
  localStorage.setItem("dispand-push-off", "1");
  fake.push.subscribe.mockResolvedValue({ id: "push_laptop" });
  pushBrowser(false, "default");
  const card = await screen.findByRole("region", { name: "Browser notifications" });
  await userEvent.click(await within(card).findByRole("button", { name: "Turn on" }));
  expect(await within(card).findByRole("button", { name: "Turn off" })).toBeTruthy();
  expect(fake.push.subscribe).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "https://push.example.com/laptop" }));
  expect(localStorage.getItem("dispand-push-off")).toBeNull();
  expect(within(card).queryByRole("alert")).toBeNull();
});

test("a Turn on the server gives to another person's browser stays off and says so", async () => {
  localStorage.setItem("dispand-push-off", "1");
  fake.push.subscribe.mockResolvedValue({ id: null });
  pushBrowser(false, "default");
  const card = await screen.findByRole("region", { name: "Browser notifications" });
  await userEvent.click(await within(card).findByRole("button", { name: "Turn on" }));
  expect((await within(card).findByRole("alert")).textContent).toBe("Notifications could not be turned on in this browser. Try again.");
  expect(within(card).queryByRole("button", { name: "Turn off" })).toBeNull();
  expect(localStorage.getItem("dispand-push-off")).toBe("1");
});

test.each([true, false])(
  "Safari on an iPhone outside the Home Screen app says how to get notifications there, unless it needs HTTPS first (secure: %s)",
  async (secure) => {
    Object.defineProperty(navigator, "standalone", { configurable: true, value: false });
    onTestFinished(() => void delete (navigator as { standalone?: unknown }).standalone);
    vi.stubGlobal("isSecureContext", secure);
    onTestFinished(() => void vi.unstubAllGlobals());
    fake.push.list.mockResolvedValue({ publicKey: "AAAA", devices: [] });
    render(
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <DeviceNotices />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(secure ? /^On iPhone or iPad: tap Share, then Add to Home Screen/ : /need HTTPS/)).toBeTruthy();
    expect(screen.queryByText(secure ? /need HTTPS/ : /^On iPhone or iPad: tap Share/)).toBeNull();
  },
);
