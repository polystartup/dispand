// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { NotifyPrompt } = await import("./NotifyPrompt.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  localStorage.clear();
});

/** A browser that can get pushes, with notification permission `permission` and no subscription yet. */
function browser(permission: NotificationPermission) {
  const subscription = {
    endpoint: "https://push.example.com/phone",
    toJSON: () => ({ endpoint: "https://push.example.com/phone", keys: { p256dh: "p", auth: "a" } }),
    unsubscribe: vi.fn(async () => true),
  };
  const requestPermission = vi.fn(async () => "granted");
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", { permission, requestPermission });
  const pushManager = { getSubscription: async () => null, subscribe: async () => subscription };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: async () => ({ pushManager }), register: async () => ({ pushManager }), ready: Promise.resolve() },
  });
  fake.push.list.mockResolvedValue({ publicKey: "AAAA", devices: [] });
  fake.push.subscribe.mockResolvedValue({ id: "push_phone" });
  return { requestPermission };
}

test("asked once, the browser's own dialog comes only from Turn on, and the device is subscribed", async () => {
  const { requestPermission } = browser("default");
  render(<NotifyPrompt />);
  const group = await screen.findByRole("group", { name: "Notifications on this device" });
  expect(requestPermission).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Turn on" }));
  expect(requestPermission).toHaveBeenCalledOnce();
  expect(fake.push.subscribe).toHaveBeenCalledOnce();
  expect((await screen.findByRole("status")).textContent).toBe("On: this device tells you when an agent asks.");
  expect(group.isConnected).toBe(false);
  cleanup();
  render(<NotifyPrompt />);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByRole("group")).toBeNull();
});

test("Not now answers it for good on this browser", async () => {
  browser("default");
  render(<NotifyPrompt />);
  await userEvent.click(await screen.findByRole("button", { name: "Not now" }));
  expect(screen.queryByRole("group")).toBeNull();
  cleanup();
  render(<NotifyPrompt />);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByRole("group")).toBeNull();
});

test("not offered where Turn on can't work or wasn't wanted: refused in the browser, or turned off here", async () => {
  browser("denied");
  render(<NotifyPrompt />);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByRole("group")).toBeNull();
  cleanup();
  vi.stubGlobal("Notification", { permission: "granted" });
  localStorage.setItem("dispand-push-off", "1");
  render(<NotifyPrompt />);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByRole("group")).toBeNull();
});

test("a Turn on that fails stays offered and says so, and Turn on again works", async () => {
  browser("default");
  fake.push.subscribe.mockRejectedValueOnce(new Error("offline"));
  render(<NotifyPrompt />);
  await userEvent.click(await screen.findByRole("button", { name: "Turn on" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Notifications could not be turned on in this browser. Try again.");
  await userEvent.click(screen.getByRole("button", { name: "Turn on" }));
  expect((await screen.findByRole("status")).textContent).toBe("On: this device tells you when an agent asks.");
});

test("refused in the browser's own dialog: answered, and no line says it is on", async () => {
  const { requestPermission } = browser("default");
  requestPermission.mockResolvedValueOnce("denied");
  render(<NotifyPrompt />);
  await userEvent.click(await screen.findByRole("button", { name: "Turn on" }));
  expect(screen.queryByRole("group")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(fake.push.subscribe).not.toHaveBeenCalled();
});
