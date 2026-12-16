// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import type { SubmitEvent } from "react";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { SeeWhatWaits, WhatWaitsHost } = await import("./WhatWaits.tsx");
type Waits = Awaited<ReturnType<typeof fake.spending.waits>>;

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const at = (hour: number, minute: number) => new Date(2026, 11, 5, hour, minute);
const time = (d: Date) => new Intl.DateTimeFormat("en", { timeStyle: "short" }).format(d);
const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}_${i + 1}`);

/** A flood held by Mail triage's daily budget, as a manager reads it: one chat is another person's. */
const flood = (over: Partial<Waits> = {}): Waits => ({
  started: { count: 2, since: at(15, 0), runIds: ["run_mine"] },
  triggers: [
    { triggerId: "trg_mail", name: "New mail", deleted: false, count: 3, since: at(14, 2), runIds: ids("run", 3) },
    { triggerId: "trg_old", name: "Old mail", deleted: true, count: 1, since: null, runIds: ["run_old"] },
  ],
  workflowRuns: { count: 1, since: at(14, 5), runIds: ["run_wf"] },
  consults: null,
  items: [
    {
      triggerId: "trg_mail",
      name: "New mail",
      pollItems: 23,
      tableChanges: 2,
      firstSeen: at(14, 10),
      lastSeen: at(14, 20),
      pollItemIds: ids("poll", 23),
      tableChangeIds: ids("fire", 2),
    },
  ],
  other: { jobs: 2, items: 5 },
  ...over,
});

const subject = { scope: "agent", agentId: "agt_mail" } as const;
const budget = { subject, period: "day", about: "Mail triage reached its daily budget at 2:02 PM" } as const;

const open = async (waits = flood(), opened: typeof budget | (Omit<typeof budget, "period"> & { period: "month" }) = budget, manages = true) => {
  fake.spending.waits.mockResolvedValue(waits);
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <SeeWhatWaits budgets={[opened]} manages={manages} />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "See what waits" }));
  const sheet = screen.getByRole("dialog", { name: "What waits" });
  await within(sheet).findByRole("heading", { name: "Jobs from New mail" });
  return { client, sheet };
};

/** A group of the sheet, by its heading. */
const group = (sheet: HTMLElement, name: string) => within(sheet).getByRole("heading", { name }).parentElement!;

test("What waits › groups and folded counts", async () => {
  const { sheet } = await open();
  expect(fake.spending.waits.mock.calls[0]![0]).toEqual({ subject });
  expect(within(sheet).getByRole("heading", { name: budget.about })).toBeTruthy();
  // Another person's chat is counted, never stopped from here.
  const started = group(sheet, "Chats and Jobs people started");
  expect(started.textContent).toContain(`2 paused since ${time(at(15, 0))}`);
  expect(started.textContent).toContain("A person's chat is stopped only by that person, from the chat.");
  expect(group(sheet, "Jobs from New mail").textContent).toContain(`3 paused since ${time(at(14, 2))}`);
  // A deleted trigger's Jobs keep its name; a Job with no pause time says none.
  expect(within(group(sheet, "Jobs from Old mail (Deleted)")).getByText("1 paused")).toBeTruthy();
  expect(group(sheet, "Workflow runs").textContent).toContain("1 paused");
  expect(group(sheet, "Workflow runs").textContent).not.toContain("You can stop only");
  expect(within(sheet).queryByRole("heading", { name: "Consults" })).toBeNull();
  const items = group(sheet, "Items from New mail");
  expect(items.textContent).toContain(`23 items and 2 table changes waiting · first ${time(at(14, 10))}, last ${time(at(14, 20))}`);
  expect(within(items).getByRole("button", { name: "Drop these items" })).toBeTruthy();
  expect(within(sheet).getAllByRole("button", { name: "Stop these Jobs" })).toHaveLength(4);
  // What the reader may not see, unnamed.
  expect(within(sheet).getByText("2 other Jobs")).toBeTruthy();
  expect(within(sheet).getByText("5 other items")).toBeTruthy();
});

test("What waits › a manager reads another person's paused workflow run, with no Stop and why", async () => {
  const { sheet } = await open(flood({ workflowRuns: { count: 2, since: null, runIds: ["run_mine"] } }));
  const runs = group(sheet, "Workflow runs");
  expect(runs.textContent).toContain("2 paused");
  expect(runs.textContent).toContain("You can stop only the ones you started.");
  cleanup();
  const theirs = await open(flood({ workflowRuns: { count: 1, since: null, runIds: [] } }));
  expect(within(group(theirs.sheet, "Workflow runs")).queryByRole("button")).toBeNull();
});

test("What waits › a member reads the items but can't drop them; nothing waiting says so", async () => {
  const member = flood({
    started: { count: 1, since: null, runIds: [] },
    items: flood().items.map((i) => ({ ...i, pollItemIds: [], tableChangeIds: [] })),
  });
  const { sheet } = await open(member, budget, false);
  const started = group(sheet, "Chats and Jobs people started");
  expect(started.textContent).not.toContain("Stop these Jobs");
  // Another person's Job, not a chat: a member stops only their own.
  expect(started.textContent).toContain("You can stop only the ones you started.");
  expect(started.textContent).not.toContain("chat");
  expect(group(sheet, "Items from New mail").textContent).toContain("23 items and 2 table changes waiting");
  expect(within(sheet).queryByRole("button", { name: "Drop these items" })).toBeNull();
  cleanup();
  fake.spending.waits.mockResolvedValue({ started: null, triggers: [], workflowRuns: null, consults: null, items: [], other: { jobs: 0, items: 0 } });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <SeeWhatWaits budgets={[budget]} manages={false} />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "See what waits" }));
  expect(await screen.findByText("Nothing waits now.")).toBeTruthy();
});

test('What waits › confirmations name their counts and open on "Keep them waiting"', async () => {
  const { sheet } = await open();
  await userEvent.click(within(group(sheet, "Jobs from New mail")).getByRole("button", { name: "Stop these Jobs" }));
  const stop = screen.getByRole("dialog", { name: "Stop 3 Jobs?" });
  expect(stop.textContent).toContain("They don't resume. Their items stay done; waiting items keep waiting.");
  expect(within(stop).getByRole("button", { name: "Keep them paused" })).toBe(document.activeElement);
  await userEvent.keyboard("{Escape}");
  await userEvent.click(within(group(sheet, "Items from New mail")).getByRole("button", { name: "Drop these items" }));
  const drop = screen.getByRole("dialog", { name: "Drop 23 items and 2 table changes from New mail?" });
  expect(drop.textContent).toContain("They start no Job.");
  expect(within(drop).getByRole("button", { name: "Keep them waiting" })).toBe(document.activeElement);
});

test("What waits › cancel returns focus to the opener", async () => {
  const { sheet } = await open();
  const opener = within(group(sheet, "Items from New mail")).getByRole("button", { name: "Drop these items" });
  await userEvent.click(opener);
  await userEvent.click(screen.getByRole("button", { name: "Keep them waiting" }));
  expect(screen.queryByRole("dialog", { name: /^Drop/ })).toBeNull();
  expect(opener).toBe(document.activeElement);
  const stop = within(group(sheet, "Workflow runs")).getByRole("button", { name: "Stop these Jobs" });
  await userEvent.click(stop);
  await userEvent.keyboard("{Escape}");
  expect(stop).toBe(document.activeElement);
  expect(fake.spending.stopJobs).not.toHaveBeenCalled();
  expect(fake.spending.dropItems).not.toHaveBeenCalled();
});

test("What waits › cancelled after its group went, the focus goes to the sheet's title", async () => {
  const { client, sheet } = await open();
  const opener = within(group(sheet, "Jobs from New mail")).getByRole("button", { name: "Stop these Jobs" });
  await userEvent.click(opener);
  // Read again while it asks: another reader stopped these Jobs, and their group, its opener with it, is gone.
  fake.spending.waits.mockResolvedValue(flood({ triggers: [flood().triggers[1]!] }));
  await client.invalidateQueries();
  // The confirmation hides the sheet from role queries: watch the button itself.
  await vi.waitFor(() => expect(opener.isConnected).toBe(false));
  await userEvent.click(screen.getByRole("button", { name: "Keep them paused" }));
  expect(within(sheet).getByRole("heading", { name: "What waits" })).toBe(document.activeElement);
  expect(fake.spending.stopJobs).not.toHaveBeenCalled();
});

test("What waits › stop and drop send exactly the counted ids", async () => {
  const { client, sheet } = await open();
  await userEvent.click(within(group(sheet, "Jobs from New mail")).getByRole("button", { name: "Stop these Jobs" }));
  // A Job joining while it asks isn't one it counted.
  fake.spending.waits.mockResolvedValue(flood({ triggers: [{ ...flood().triggers[0]!, count: 4, runIds: ids("run", 4) }] }));
  await client.invalidateQueries();
  await within(sheet).findByText(`4 paused since ${time(at(14, 2))}`);
  expect(screen.getByRole("dialog", { name: "Stop 3 Jobs?" })).toBeTruthy();
  // Read again before the stop answers, its group is gone: the confirmation and what it says outlive it.
  fake.spending.waits.mockResolvedValue(flood({ triggers: [flood().triggers[1]!] }));
  fake.spending.stopJobs.mockResolvedValue({ jobs: 3 });
  await userEvent.click(screen.getByRole("button", { name: "Stop them" }));
  expect(fake.spending.stopJobs.mock.calls[0]![0]).toEqual({ subject, runIds: ids("run", 3) });
  expect(await within(sheet).findByText("Stopped 3 Jobs.")).toBeTruthy();
  await vi.waitFor(() => expect(within(sheet).queryByRole("heading", { name: "Jobs from New mail" })).toBeNull());
  // Its opener is gone: the focus goes to the sheet's title.
  expect(within(sheet).getByRole("heading", { name: "What waits" })).toBe(document.activeElement);

  fake.spending.dropItems.mockResolvedValue({ items: 25 });
  await userEvent.click(within(group(sheet, "Items from New mail")).getByRole("button", { name: "Drop these items" }));
  await userEvent.click(screen.getByRole("button", { name: "Drop them" }));
  expect(fake.spending.dropItems.mock.calls[0]![0]).toEqual({ subject, pollItemIds: ids("poll", 23), tableChangeIds: ids("fire", 2) });
  // In the words its confirmation counted them in; some no longer waiting, as a number.
  expect(await within(sheet).findByText("Dropped 23 items and 2 table changes.")).toBeTruthy();
  fake.spending.dropItems.mockResolvedValue({ items: 20 });
  await userEvent.click(within(group(sheet, "Items from New mail")).getByRole("button", { name: "Drop these items" }));
  await userEvent.click(screen.getByRole("button", { name: "Drop them" }));
  expect(await within(sheet).findByText("Dropped 20 items.")).toBeTruthy();
});

test("What waits › a month's budget dates its times", async () => {
  const { sheet } = await open(flood(), { ...budget, period: "month" });
  const dated = (d: Date) => new Intl.DateTimeFormat("en", { day: "numeric", month: "long", hour: "numeric", minute: "2-digit" }).format(d);
  expect(group(sheet, "Jobs from New mail").textContent).toContain(`3 paused since ${dated(at(14, 2))}`);
  expect(group(sheet, "Items from New mail").textContent).toContain(`first ${dated(at(14, 10))}, last ${dated(at(14, 20))}`);
});

test("What waits › a failed stop says so and keeps the confirmation open", async () => {
  const { sheet } = await open();
  await userEvent.click(within(group(sheet, "Workflow runs")).getByRole("button", { name: "Stop these Jobs" }));
  fake.spending.stopJobs.mockRejectedValue(new Error("down"));
  await userEvent.click(screen.getByRole("button", { name: "Stop them" }));
  const dialog = screen.getByRole("dialog", { name: "Stop 1 Job?" });
  expect(await within(dialog).findByRole("alert")).toHaveProperty("textContent", "Couldn't stop these Jobs. Try again.");
});

test("What waits › a navigation elsewhere closes it as it starts, or as it ends if opened meanwhile, with its confirmation; coming back doesn't open it again", async () => {
  fake.spending.waits.mockResolvedValue(flood());
  const client = createQueryClient();
  // The router's navigations, as the app's shell hands them over: each kind heard apart.
  type Kind = "onBeforeNavigate" | "onResolved";
  const listeners: Record<Kind, Set<(event: { hrefChanged: boolean }) => void>> = { onBeforeNavigate: new Set(), onResolved: new Set() };
  const navigations = {
    subscribe: (kind: Kind, fn: (event: { hrefChanged: boolean }) => void) => {
      listeners[kind].add(fn);
      return () => void listeners[kind].delete(fn);
    },
  };
  const emit = (kind: Kind, hrefChanged = true) =>
    act(() => {
      for (const fn of listeners[kind]) fn({ hrefChanged });
    });
  // The app's shell: the page's main landmark, and the host around the page.
  const Shell = ({ button = true }: { button?: boolean }) => (
    <QueryClientProvider client={client}>
      <main>
        <WhatWaitsHost navigations={navigations}>{button && <SeeWhatWaits budgets={[budget]} manages />}</WhatWaitsHost>
      </main>
    </QueryClientProvider>
  );
  const sheet = () => screen.queryByRole("dialog", { name: "What waits" });
  const { rerender } = render(<Shell />);

  // Back, with a confirmation open: both close as the navigation starts.
  await userEvent.click(screen.getByRole("button", { name: "See what waits" }));
  await userEvent.click(within(await screen.findByRole("dialog", { name: "What waits" })).getAllByRole("button", { name: "Stop these Jobs" })[0]!);
  expect(screen.getByRole("dialog", { name: "Stop 1 Job?" })).toBeTruthy();
  emit("onBeforeNavigate");
  expect(screen.queryByRole("dialog", { name: "Stop 1 Job?" })).toBeNull();
  await vi.waitFor(() => expect(sheet()).toBeNull());
  // Coming back to the page doesn't open it again.
  emit("onResolved");
  rerender(<Shell />);
  expect(sheet()).toBeNull();

  // Opened on the page still shown while the next one loads: it closes as that navigation ends.
  await userEvent.click(screen.getByRole("button", { name: "See what waits" }));
  emit("onResolved");
  await vi.waitFor(() => expect(sheet()).toBeNull());

  // Reading the same page again, `router.invalidate()`, leaves it open.
  await userEvent.click(screen.getByRole("button", { name: "See what waits" }));
  emit("onBeforeNavigate", false);
  emit("onResolved", false);
  expect(sheet()).toBeTruthy();

  // Its opener gone while it is open: closed, the focus goes to the page's main landmark, until it moves on.
  rerender(<Shell button={false} />);
  await userEvent.keyboard("{Escape}");
  const main = screen.getByRole("main");
  expect(main).toBe(document.activeElement);
  act(() => main.blur());
  expect(main.hasAttribute("tabindex")).toBe(false);

  // Closed by a navigation, it leaves the focus to the next page.
  rerender(<Shell />);
  await userEvent.click(screen.getByRole("button", { name: "See what waits" }));
  const next = document.createElement("button");
  document.body.append(next);
  emit("onBeforeNavigate");
  act(() => next.focus());
  await vi.waitFor(() => expect(sheet()).toBeNull());
  // Radix gives the focus back on a timer once the sheet is gone: let it run.
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(next).toBe(document.activeElement);
  next.remove();
});

test("What waits › its button opens the sheet without submitting the form it sits in", async () => {
  fake.spending.waits.mockResolvedValue(flood());
  const submit = vi.fn((e: SubmitEvent) => e.preventDefault());
  render(
    <QueryClientProvider client={createQueryClient()}>
      <form onSubmit={submit}>
        <SeeWhatWaits budgets={[budget]} manages />
      </form>
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "See what waits" }));
  expect(screen.getByRole("dialog", { name: "What waits" })).toBeTruthy();
  expect(submit).not.toHaveBeenCalled();
});
