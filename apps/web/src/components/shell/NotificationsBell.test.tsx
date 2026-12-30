// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { questionRow } = await import("../../test/fixtures.ts");
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ to, onClick, children, ...rest }: { to: string; onClick?: () => void; children: React.ReactNode }) => (
    <a
      href={to}
      onClick={(event) => {
        // jsdom doesn't navigate.
        event.preventDefault();
        onClick?.();
      }}
      {...rest}
    >
      {children}
    </a>
  ),
}));
const { InboxRow, usePendingQuestionsStream } = await import("./NotificationsBell.tsx");
const { orpc } = await import("../../lib/api.ts");

beforeEach(() => {
  fake.questions.pageRequests.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
});

function Count() {
  usePendingQuestionsStream();
  const { data } = useQuery(orpc.questions.count.queryOptions());
  return <p data-testid="count">{data?.count ?? "-"}</p>;
}

test("a count request still in flight can't overwrite the newer streamed count", async () => {
  // The first count read the database before the question came, and answers only late.
  let late!: (v: { count: number }) => void;
  fake.questions.count.mockImplementation(() => new Promise((resolve) => (late = resolve)));
  fake.questions.list.mockResolvedValue([questionRow({ id: "q1" })]);
  fake.questions.stream.mockImplementation(async (_i, options) =>
    (async function* () {
      const signal = options!.signal!;
      yield { count: 1, permissions: [] };
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
    })(),
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Count />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByTestId("count").textContent).toBe("1"));
  late({ count: 0 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.getByTestId("count").textContent).toBe("1");
});

/** A stream the test feeds: what the server pushes when an item is asked, answered or expires. */
function streamed() {
  const buffer: number[] = [];
  let wake: (() => void) | undefined;
  fake.questions.stream.mockImplementation(async (_i, options) =>
    (async function* () {
      const signal = options!.signal!;
      while (!signal.aborted) {
        while (buffer.length > 0) yield { count: buffer.shift()!, permissions: [] };
        await new Promise<void>((resolve) => {
          wake = resolve;
          signal.addEventListener("abort", () => resolve());
        });
      }
    })(),
  );
  return (count: number) => {
    buffer.push(count);
    wake?.();
  };
}

function Bell({ onNavigate = () => {} }: { onNavigate?: () => void }) {
  usePendingQuestionsStream();
  return <InboxRow onNavigate={onNavigate} />;
}

function renderBell(onNavigate?: () => void) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Bell onNavigate={onNavigate} />
    </QueryClientProvider>,
  );
}

const badge = () => screen.queryByTestId("pending-badge")?.textContent;

test("the count follows an item asked, answered and expired, and says so in the bell's name", async () => {
  fake.questions.count.mockResolvedValue({ count: 0 });
  fake.questions.list.mockResolvedValue([]);
  const push = streamed();
  renderBell();
  const bell = () => screen.getByRole("link", { name: /^Inbox/ });
  expect(bell().getAttribute("aria-label")).toBe("Inbox");
  push(1);
  await waitFor(() => expect(badge()).toBe("1"));
  expect(bell().getAttribute("aria-label")).toBe("Inbox, 1 waiting");
  push(3); // two more asked
  await waitFor(() => expect(badge()).toBe("3"));
  expect(bell().getAttribute("aria-label")).toBe("Inbox, 3 waiting");
  push(2); // one answered
  await waitFor(() => expect(badge()).toBe("2"));
  push(0); // the others expired
  await waitFor(() => expect(badge()).toBeUndefined());
  expect(bell().getAttribute("aria-label")).toBe("Inbox");
});

test("zero hides the badge", async () => {
  fake.questions.count.mockResolvedValue({ count: 0 });
  fake.questions.list.mockResolvedValue([]);
  streamed();
  renderBell();
  await waitFor(() => expect(fake.questions.count).toHaveBeenCalled());
  expect(badge()).toBeUndefined();
});

test("a long count reads 99+", async () => {
  fake.questions.count.mockResolvedValue({ count: 120 });
  fake.questions.list.mockResolvedValue([]);
  streamed();
  renderBell();
  await waitFor(() => expect(badge()).toBe("99+"));
});

test("the bell opens the Inbox and closes the sheet it is in", async () => {
  fake.questions.count.mockResolvedValue({ count: 2 });
  fake.questions.list.mockResolvedValue([]);
  streamed();
  const onNavigate = vi.fn();
  renderBell(onNavigate);
  const inbox = await screen.findByRole("link", { name: "Inbox, 2 waiting" });
  // A link: a click before the page is hydrated still goes there.
  expect(inbox.getAttribute("href")).toBe("/inbox");
  fireEvent.click(inbox);
  expect(onNavigate).toHaveBeenCalledOnce();
});

test("the open tab's notification names the newest item's agent and kind, under the push's tag", async () => {
  const shown: [string, NotificationOptions | undefined][] = [];
  class FakeNotification {
    static permission = "granted";
    constructor(title: string, options?: NotificationOptions) {
      shown.push([title, options]);
    }
  }
  vi.stubGlobal("Notification", FakeNotification);
  vi.stubGlobal("isSecureContext", true);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  fake.questions.count.mockResolvedValue({ count: 0 });
  fake.questions.list.mockResolvedValue([]);
  fake.notifications.get.mockResolvedValue({
    waiting: true,
    jobFailed: true,
    note: false,
    push: true,
    email: false,
    summaryHour: null,
    summaryTimeZone: null,
    mail: "noMail",
    address: "ada@example.com",
  });
  const push = streamed();
  renderBell();
  push(0); // learns what already waits
  await waitFor(() => expect(fake.questions.list).toHaveBeenCalled());
  fake.questions.list.mockResolvedValue([questionRow({ id: "q2", kind: "approval", agent: { id: "a1", name: "Drafting" } })]);
  push(1);
  await waitFor(() => expect(shown).toEqual([["Dispand", { body: "Drafting needs your decision.", tag: "dispand-inbox" }]]));
  // A page's request names nobody, as its push doesn't.
  fake.questions.pageRequests.mockResolvedValue([{ id: "q_req", askedAt: new Date() } as never]);
  push(1);
  await waitFor(() => expect(shown[1]).toEqual(["Dispand", { body: "A page asks for your approval.", tag: "dispand-inbox" }]));
  shown.splice(1, 1);
  // A trial's says that what is approved happens for real.
  fake.questions.list.mockResolvedValue([questionRow({ id: "q3", kind: "approval", trial: true, agent: { id: "a1", name: "Drafting" } })]);
  push(2);
  await waitFor(() =>
    expect(shown[1]).toEqual([
      "Dispand",
      { body: "Drafting's trial needs your decision. Nothing happens unless you approve, and what you approve happens for real.", tag: "dispand-inbox" },
    ]),
  );
  // Your profile's switch off: no more alerts from the open tab.
  fake.notifications.get.mockResolvedValue({
    waiting: false,
    jobFailed: true,
    note: false,
    push: true,
    email: false,
    summaryHour: null,
    summaryTimeZone: null,
    mail: "noMail",
    address: "ada@example.com",
  });
  fake.questions.list.mockResolvedValue([questionRow({ id: "q3", kind: "question", agent: { id: "a1", name: "Drafting" } })]);
  push(2);
  await waitFor(() => expect(fake.notifications.get).toHaveBeenCalledTimes(3));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(shown).toHaveLength(2);
});

test("a browser that gets pushes shows no second notification from the open tab", async () => {
  const shown: string[] = [];
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      constructor(title: string) {
        shown.push(title);
      }
    },
  );
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PushManager", class {});
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: async () => ({ pushManager: { getSubscription: async () => ({ endpoint: "https://push.example.com/x" }) } }) },
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "serviceWorker");
  });
  fake.questions.count.mockResolvedValue({ count: 0 });
  fake.questions.list.mockResolvedValue([]);
  const push = streamed();
  renderBell();
  push(0);
  await waitFor(() => expect(fake.questions.list).toHaveBeenCalledTimes(1));
  fake.questions.list.mockResolvedValue([questionRow({ id: "q2", kind: "question", agent: { id: "a1", name: "Drafting" } })]);
  push(1);
  await waitFor(() => expect(fake.questions.list).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(shown).toEqual([]);
});

test("the count shifts in place, up as it grows and down as it shrinks, but not as it loads or first shows", async () => {
  fake.questions.count.mockResolvedValue({ count: 2 });
  fake.questions.list.mockResolvedValue([]);
  const push = streamed();
  renderBell();
  const el = () => screen.getByTestId("pending-badge");
  await waitFor(() => expect(badge()).toBe("2"));
  // Loaded with the page: it doesn't move.
  expect(el().dataset.shift).toBeUndefined();
  push(3);
  await waitFor(() => expect(badge()).toBe("3"));
  // The count left is drawn, not written: the badge reads the new count alone.
  expect(el().dataset).toMatchObject({ shift: "up", was: "2" });
  const shiftUp = el();
  push(1);
  await waitFor(() => expect(el().dataset).toMatchObject({ shift: "down", was: "3" }));
  // A new badge for each change, so its shift plays again.
  expect(el()).not.toBe(shiftUp);
  // Every movement and its delay sits behind motion-safe; the drawn count is hidden with reduced motion.
  const moves = [el(), el().firstElementChild!].flatMap((node) => node.className.split(" ").filter((c) => /animate-|slide-|fade-|delay-|duration-/.test(c)));
  expect(moves.length).toBeGreaterThan(0);
  expect(moves.every((c) => c.startsWith("motion-safe:"))).toBe(true);
  expect(el().className).toContain("motion-reduce:before:hidden");
  push(0);
  await waitFor(() => expect(badge()).toBeUndefined());
  push(4);
  // Appearing from nothing, the badge shows without a shift.
  await waitFor(() => expect(badge()).toBe("4"));
  expect(el().dataset.shift).toBeUndefined();
});

test("a browser whose notifications were turned off shows none from the open tab either", async () => {
  const shown: string[] = [];
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      constructor(title: string) {
        shown.push(title);
      }
    },
  );
  vi.stubGlobal("isSecureContext", true);
  localStorage.setItem("dispand-push-off", "1");
  onTestFinished(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem("dispand-push-off");
  });
  fake.questions.count.mockResolvedValue({ count: 0 });
  fake.questions.list.mockResolvedValue([]);
  const push = streamed();
  renderBell();
  push(0);
  await waitFor(() => expect(fake.questions.list).toHaveBeenCalledTimes(1));
  fake.questions.list.mockResolvedValue([questionRow({ id: "q2", kind: "question", agent: { id: "a1", name: "Drafting" } })]);
  push(1);
  await waitFor(() => expect(fake.questions.list).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(shown).toEqual([]);
});

test("the app icon's badge follows the count while the app is open, cleared at zero", async () => {
  const set = vi.fn(async () => {});
  const clear = vi.fn(async () => {});
  Object.assign(navigator, { setAppBadge: set, clearAppBadge: clear });
  vi.stubGlobal("Notification", { permission: "granted" });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    delete (navigator as { setAppBadge?: unknown }).setAppBadge;
    delete (navigator as { clearAppBadge?: unknown }).clearAppBadge;
  });
  fake.questions.count.mockResolvedValue({ count: 0 });
  fake.questions.list.mockResolvedValue([]);
  const push = streamed();
  renderBell();
  push(2);
  await waitFor(() => expect(set).toHaveBeenCalledWith(2));
  push(0);
  await waitFor(() => expect(clear).toHaveBeenCalled());
});

test("no badge on the app icon where notifications aren't allowed", async () => {
  const set = vi.fn(async () => {});
  Object.assign(navigator, { setAppBadge: set, clearAppBadge: vi.fn(async () => {}) });
  vi.stubGlobal("Notification", { permission: "default" });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    delete (navigator as { setAppBadge?: unknown }).setAppBadge;
    delete (navigator as { clearAppBadge?: unknown }).clearAppBadge;
  });
  fake.questions.count.mockResolvedValue({ count: 0 });
  fake.questions.list.mockResolvedValue([]);
  const push = streamed();
  renderBell();
  push(2);
  await waitFor(() => expect(badge()).toBe("2"));
  expect(set).not.toHaveBeenCalled();
});

test("the open tab tells a page's request only from when it may alert, and a failed read of them holds no count back", async () => {
  const shown: string[] = [];
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      constructor(_title: string, options?: NotificationOptions) {
        shown.push(options?.body ?? "");
      }
    },
  );
  vi.stubGlobal("isSecureContext", true);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  fake.questions.count.mockResolvedValue({ count: 0 });
  fake.questions.list.mockResolvedValue([]);
  fake.notifications.get.mockResolvedValue({
    waiting: true,
    jobFailed: true,
    note: false,
    push: true,
    email: false,
    summaryHour: null,
    summaryTimeZone: null,
    mail: "noMail",
    address: "ada@example.com",
  });
  fake.questions.pageRequests.mockRejectedValue(new Error("offline"));
  const push = streamed();
  renderBell();
  push(1);
  await waitFor(() => expect(badge()).toBe("1"));
  // What waited before the first read that worked isn't new.
  fake.questions.pageRequests.mockResolvedValue([{ id: "q_old", askedAt: new Date() } as never]);
  push(2);
  await waitFor(() => expect(badge()).toBe("2"));
  fake.questions.pageRequests.mockResolvedValue([{ id: "q_old", askedAt: new Date() } as never, { id: "q_new", askedAt: new Date() } as never]);
  push(3);
  await waitFor(() => expect(shown).toEqual(["A page asks for your approval."]));
});
