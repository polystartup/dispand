// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import "../../test/jsdom-shims.ts";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { widgetRow, triggerRow } = await import("../../test/fixtures.ts");
const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ children, params }: { children: ReactNode; params?: { pageId?: string } }) => <a href={params?.pageId}>{children}</a>,
  useNavigate: () => navigate,
}));
const { failedRead } = await import("../../test/failed-read.ts");
const { orpc } = await import("../../lib/api.ts");
const { TriggerList } = await import("./TriggerList.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const daily = triggerRow({
  id: "trigger_1",
  name: "Morning mail",
  kind: "schedule",
  config: { kind: "schedule", cron: "0 10 * * *", timezone: "Europe/Paris" },
  nextFireAt: new Date("2026-11-05T09:00:00Z"),
});
const ask = triggerRow({ id: "trigger_2", name: "Ask the clerk", kind: "manual", config: { kind: "manual", placement: "chat" } });

function mount(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  fake.pages.list.mockResolvedValue([
    { id: "page_1", title: "Support", access: "private", built: false, builtBy: null, builtById: null, edits: true, pinnedAt: null },
    { id: "page_9", title: "Refunds", access: "workspace", built: true, builtBy: "Clerk", builtById: "agent_1", edits: true, pinnedAt: null },
  ]);
  render(
    <QueryClientProvider client={client}>
      <TriggerList agentId="agent_1" />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test("TriggerList shows a schedule trigger's next run in its timezone", async () => {
  fake.triggers.list.mockResolvedValue([daily, ask]);
  mount();
  const row = (await screen.findByText("Morning mail")).closest("li")!;
  // 09:00 UTC is 10:00 in Paris.
  expect(within(row).getByText(/Next: Thu, Nov 5, 10:00 \(Europe\/Paris\)/)).toBeTruthy();
  expect(within(screen.getByText("Ask the clerk").closest("li")!).getByText("Chat")).toBeTruthy();
});

test("TriggerList says a schedule that is off is off, and an agent without trigger has none", async () => {
  fake.triggers.list.mockResolvedValue([{ ...daily, enabled: false }]);
  mount();
  expect(await screen.findByText("Schedule · Off")).toBeTruthy();
  cleanup();
  fake.triggers.list.mockResolvedValue([]);
  mount();
  expect(await screen.findByText("No trigger yet")).toBeTruthy();
});

test("TriggerList adds a manual trigger to a page of the person's, or to a new one named after it, and links that page", async () => {
  fake.triggers.list.mockResolvedValue([daily, ask]);
  fake.widgets.create.mockResolvedValue(widgetRow());
  const user = mount();
  // Only a manual trigger has a form.
  const add = await screen.findByRole("button", { name: "Add to a page: Ask the clerk" });
  expect(screen.getAllByRole("button", { name: /^Add to a page/ })).toEqual([add]);
  await user.click(add);
  // A page an agent built holds no widget.
  expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent.trim())).toEqual(["Support", "New page"]);
  await user.click(screen.getByRole("menuitem", { name: "Support" }));
  expect(fake.widgets.create.mock.calls[0]![0]).toEqual({ pageId: "page_1", type: "trigger-form", triggerId: "trigger_2" });
  await vi.waitFor(() => expect(document.querySelector("[aria-live]")!.textContent).toBe("Added to Support"));
  expect(screen.getByRole("link", { name: "Support" }).getAttribute("href")).toBe("page_1");

  fake.pages.create.mockResolvedValue({ id: "page_2", title: "Ask the clerk" });
  await user.click(add);
  await user.click(await screen.findByRole("menuitem", { name: "New page" }));
  await vi.waitFor(() => expect(document.querySelector("[aria-live]")!.textContent).toBe("Added to Ask the clerk"));
  expect(screen.getByRole("link", { name: "Ask the clerk" }).getAttribute("href")).toBe("page_2");
  expect(fake.pages.create.mock.calls[0]![0]).toEqual({ title: "Ask the clerk" });
  expect(fake.widgets.create.mock.calls[1]![0]).toEqual({ pageId: "page_2", type: "trigger-form", triggerId: "trigger_2" });

  fake.widgets.create.mockRejectedValue(new Error("offline"));
  await user.click(add);
  await user.click(await screen.findByRole("menuitem", { name: "Support" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not add it to the page. Try again.");
  expect(fake.pages.delete).not.toHaveBeenCalled();
  // A new page the form could not be put on doesn't stay behind, empty.
  await user.click(add);
  await user.click(await screen.findByRole("menuitem", { name: "New page" }));
  await vi.waitFor(() => expect(fake.pages.delete.mock.calls.map(([input]) => input)).toEqual([{ id: "page_2" }]));
});

/** The list, in French. */
async function renderFrench() {
  const { I18nextProvider } = await import("react-i18next");
  const { createI18n } = await import("../../lib/i18n.ts");
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TriggerList agentId="agent_1" />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

test("TriggerList is in French", async () => {
  fake.triggers.list.mockResolvedValue([{ ...daily, lastFires: [{ scheduledFor: new Date("2026-11-04T09:00:00Z"), status: "skipped-overlap" }] }, ask]);
  fake.pages.list.mockResolvedValue([]);
  await renderFrench();
  const row = (await screen.findByText("Morning mail")).closest("li")!;
  expect(within(row).getByText(/Planification · Prochaine : .*10:00 \(Europe\/Paris\)/)).toBeTruthy();
  expect(within(row).getByText(/Dernier : .*, ignoré, un Job était encore en cours/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Nouveau déclencheur" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Ajouter à une page : Ask the clerk" })).toBeTruthy();
});

test("TriggerList starts a manual button trigger and not a chat one", async () => {
  const press = { ...ask, id: "trigger_3", name: "Run the report", config: { kind: "manual" as const, placement: "button" as const } };
  fake.triggers.list.mockResolvedValue([ask, press]);
  fake.jobs.start.mockResolvedValue({ runId: "run_1" });
  const user = mount();
  await screen.findByText("Run the report");
  expect(screen.getAllByRole("button", { name: /^Start / })).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Start Run the report" }));
  expect(fake.jobs.start.mock.calls[0]![0]).toMatchObject({ triggerId: "trigger_3" });
  // The started Job's page opens.
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/settings/workflows/runs/$runId", params: { runId: "run_1" } }));
});

test("TriggerList › a trigger whose work a budget holds says it waits for a budget, never that it is off", async () => {
  fake.triggers.list.mockResolvedValue([{ ...daily, waitingForBudget: true }]);
  mount();
  const row = (await screen.findByText("Morning mail")).closest("li")!;
  expect(within(row).getByText("Waiting for a budget")).toBeTruthy();
  expect(within(row).queryByText(/Off/)).toBeNull();
});

const mail = triggerRow({
  id: "trigger_4",
  name: "New mail",
  kind: "poll",
  rateCap: 60,
  config: { kind: "poll", toolId: "tool_1", action: "list_mail", arguments: {}, itemsPath: "", idPath: "id", interval: 300 },
  heldAt: null,
  heldBy: null,
  waiting: 0,
  oldestWaiting: null,
});
const DAY = 86_400_000;
const held = { ...mail, heldAt: new Date(), heldBy: "Ada", waiting: 12, oldestWaiting: new Date(2026, 10, 2, 9) };
const lineOf = async (name: string) => (await screen.findByText(name)).closest("button")!;
const openMenu = async (user: ReturnType<typeof mount>, name: string) => user.click(await screen.findByRole("button", { name: `Options of ${name}` }));

test("TriggerList holds a trigger at once from its menu, and says since when and how many wait", async () => {
  fake.triggers.list.mockResolvedValue([mail, ask, { ...daily, enabled: false }]);
  const user = mount();
  // Neither a chat nor a trigger that is off has something to hold.
  await screen.findByText("New mail");
  expect(screen.getAllByRole("button", { name: /^Options of/ })).toHaveLength(1);
  fake.triggers.hold.mockRejectedValueOnce(new Error("This trigger is off: turn it on first, then put it on hold."));
  await openMenu(user, "New mail");
  await user.click(await screen.findByRole("menuitem", { name: "Hold" }));
  expect((await screen.findByRole("alert")).textContent).toBe("This trigger is off: turn it on first, then put it on hold.");
  expect(within(await lineOf("New mail")).getByText("Poll · list_mail")).toBeTruthy();
  fake.triggers.hold.mockResolvedValue(held);
  await openMenu(user, "New mail");
  await user.click(await screen.findByRole("menuitem", { name: "Hold" }));
  await vi.waitFor(() => expect(fake.triggers.hold).toHaveBeenCalledTimes(2));
  expect(fake.triggers.hold.mock.calls[1]![0]).toEqual({ id: "trigger_4" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("TriggerList › the line of a trigger on hold: its time today, its day before, its date and age from 7 days on", async () => {
  const lastWeek = new Date(Date.now() - 8 * DAY);
  const twoDaysAgo = new Date(Date.now() - 2 * DAY);
  fake.triggers.list.mockResolvedValue([
    held,
    { ...held, id: "t5", name: "Older", heldAt: twoDaysAgo },
    { ...held, id: "t6", name: "Oldest", heldAt: lastWeek },
    { ...held, id: "t7", name: "Both", waitingForBudget: true },
  ]);
  mount();
  expect((await lineOf("New mail")).textContent).toMatch(/Poll · On hold since \d\d:\d\d · 12 waiting$/);
  expect((await lineOf("Older")).textContent).toMatch(/On hold since (Mon|Tue|Wed|Thu|Fri|Sat|Sun),? \d\d:\d\d · 12 waiting$/);
  const date = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(lastWeek);
  expect((await lineOf("Oldest")).textContent).toContain(`Poll · On hold since ${date} (8 days) · 12 waiting`);
  expect((await lineOf("Both")).textContent).toContain("On hold · also waiting for its budget");
});

test("TriggerList › a schedule on hold says it runs once when released, and a full webhook that new deliveries are refused", async () => {
  const hook = { ...held, id: "t8", name: "Calls", kind: "webhook" as const, config: { kind: "webhook" as const } };
  fake.triggers.list.mockResolvedValue([
    { ...daily, heldAt: new Date(), waiting: 0, oldestWaiting: null },
    { ...hook, waiting: 100 },
    { ...hook, id: "t9", name: "Fewer", waiting: 99 },
  ]);
  const user = mount();
  const schedule = await lineOf("Morning mail");
  expect(schedule.textContent).toMatch(/Schedule · On hold since \d\d:\d\d/);
  expect(schedule.textContent).not.toContain("Next:");
  expect(schedule.textContent).toContain("Runs once when released, for the latest time it missed.");
  const full = "100 deliveries wait: new ones are refused until you release them. Some senders don't try again.";
  expect((await lineOf("Calls")).textContent).toContain(full);
  expect((await lineOf("Fewer")).textContent).not.toContain("refused");
  await openMenu(user, "Morning mail");
  await user.click(await screen.findByRole("menuitem", { name: "Release" }));
  const dialog = await screen.findByRole("dialog", { name: "Release Morning mail?" });
  expect(dialog.textContent).toContain("Runs once when released, for the latest time it missed.");
  // Nothing waits: nothing to drop.
  expect(
    within(dialog)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["Keep on hold", "Release"]);
});

test("TriggerList › a poll on hold with as many as it keeps says it stopped reading", async () => {
  fake.triggers.list.mockResolvedValue([
    { ...held, waiting: 1_012 },
    { ...held, id: "t9", name: "Fewer", waiting: 999 },
  ]);
  mount();
  expect((await lineOf("New mail")).textContent).toContain("Stopped reading at 1,000 waiting: release to go on.");
  expect((await lineOf("Fewer")).textContent).not.toContain("Stopped reading");
});

test("TriggerList › Release asks with what waits, on its heading, and gives the focus back to the trigger's line", async () => {
  fake.triggers.list.mockResolvedValue([held]);
  const user = mount();
  await openMenu(user, "New mail");
  await user.click(await screen.findByRole("menuitem", { name: "Release" }));
  const dialog = await screen.findByRole("dialog", { name: "Release 12 waiting?" });
  expect(dialog.textContent).toContain(
    "They start in their usual order, at most 60 Jobs an hour for this trigger, and each costs what a Job of it usually costs. The oldest waits since Nov 2.",
  );
  await vi.waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("heading")));
  // A refusal shows in the dialog, which stays.
  fake.triggers.release.mockRejectedValueOnce(new Error("This trigger doesn't exist."));
  await user.click(within(dialog).getByRole("button", { name: "Release 12" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("This trigger doesn't exist.");
  fake.triggers.release.mockResolvedValue(mail);
  await user.click(within(dialog).getByRole("button", { name: "Release 12" }));
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(fake.triggers.release.mock.calls[1]![0]).toEqual({ id: "trigger_4", expected: 12 });
  expect(document.activeElement).toBe(await lineOf("New mail"));
});

test("TriggerList › Drop them asks once more before anything is dropped; Keep on hold changes nothing", async () => {
  fake.triggers.list.mockResolvedValue([held]);
  const user = mount();
  const release = async () => {
    await openMenu(user, "New mail");
    await user.click(await screen.findByRole("menuitem", { name: "Release" }));
    return screen.findByRole("dialog");
  };
  let dialog = await release();
  await user.click(within(dialog).getByRole("button", { name: "Keep on hold" }));
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  dialog = await release();
  await user.click(within(dialog).getByRole("button", { name: "Drop them" }));
  expect(within(dialog).getByRole("heading").textContent).toBe("Drop 12 waiting?");
  expect(document.activeElement).toBe(within(dialog).getByRole("heading"));
  expect(dialog.textContent).toContain("They start no Job and can't be brought back.");
  expect(fake.triggers.dropWaiting).not.toHaveBeenCalled();
  fake.triggers.dropWaiting.mockResolvedValue({ items: 12 });
  await user.click(within(dialog).getByRole("button", { name: "Drop 12" }));
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(fake.triggers.dropWaiting.mock.calls[0]![0]).toEqual({ id: "trigger_4", expected: 12 });
  expect(fake.triggers.release).not.toHaveBeenCalled();
});

test.each([
  { open: "Drop them", confirm: (n: number) => `Drop ${n}`, title: (n: number) => `Drop ${n} waiting?`, act: fake.triggers.dropWaiting },
  { open: null, confirm: (n: number) => `Release ${n}`, title: (n: number) => `Release ${n} waiting?`, act: fake.triggers.release },
])("TriggerList › more arrived since the dialog opened: it says so with the new number, and only that one is sent next ($open)", async (c) => {
  fake.triggers.list.mockResolvedValue([{ ...held, waiting: 1 }]);
  const user = mount(createQueryClient());
  await openMenu(user, "New mail");
  await user.click(await screen.findByRole("menuitem", { name: "Release" }));
  const dialog = await screen.findByRole("dialog");
  if (c.open) await user.click(within(dialog).getByRole("button", { name: c.open }));
  const refused = "More arrived since you looked, so nothing was changed: check how many wait now, then choose again.";
  c.act.mockRejectedValueOnce(new Error(refused));
  fake.triggers.list.mockResolvedValue([{ ...held, waiting: 3 }]);
  await user.click(within(dialog).getByRole("button", { name: c.confirm(1) }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe(refused);
  await vi.waitFor(() => expect(within(dialog).getByRole("heading").textContent).toBe(c.title(3)));
  await user.click(within(dialog).getByRole("button", { name: c.confirm(3) }));
  await vi.waitFor(() => expect(c.act.mock.calls.map(([input]) => input)).toEqual([1, 3].map((expected) => ({ id: "trigger_4", expected }))));
});

test("TriggerList › a trigger on hold is in French", async () => {
  fake.triggers.list.mockResolvedValue([held, { ...mail, id: "t5", name: "Coupé", enabled: false }, { ...held, id: "t6", name: "Plein", waiting: 1_000 }]);
  await renderFrench();
  expect((await lineOf("New mail")).textContent).toMatch(/Interrogation · Suspendue depuis \d\d:\d\d · 12 en attente$/);
  expect((await lineOf("Coupé")).textContent).toContain("Interrogation · Désactivée");
  expect((await lineOf("Plein")).textContent).toMatch(/Lecture arrêtée à 1\s000 en attente : reprenez pour continuer\./);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Options de New mail" }));
  await user.click(await screen.findByRole("menuitem", { name: "Reprendre" }));
  expect(within(await screen.findByRole("dialog")).getByRole("button", { name: "Abandonner ce qui attend" })).toBeTruthy();
});

test("TriggerList › a trigger whose person hasn't accepted their invitation says so, never that it is paused", async () => {
  fake.triggers.list.mockResolvedValue([{ ...daily, enabled: false, waitsFor: "Bob" }]);
  mount();
  const row = (await screen.findByText("Morning mail")).closest("li")!;
  expect(within(row).getByText("Off until Bob accepts their invitation.")).toBeTruthy();
  expect(within(row).queryByText(/Paused/)).toBeNull();
});

test("a later read that fails keeps the triggers already shown", async () => {
  fake.triggers.list.mockResolvedValue([daily]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mount(client);
  await screen.findByText("Morning mail");
  fake.triggers.list.mockRejectedValue(new Error("offline"));
  await failedRead(client, orpc.triggers.list.key());
  expect(screen.getByText("Morning mail")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a later read that is refused takes the triggers off the page", async () => {
  fake.triggers.list.mockResolvedValue([daily]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mount(client);
  await screen.findByText("Morning mail");
  fake.triggers.list.mockRejectedValue(new ORPCError("NOT_FOUND", { message: "Not found" }));
  await failedRead(client, orpc.triggers.list.key());
  expect(screen.queryByText("Morning mail")).toBeNull();
  expect(screen.getByRole("alert")).toBeTruthy();
});

test("the focus goes back to New trigger once the first trigger is created", async () => {
  fake.triggers.list.mockResolvedValueOnce([]).mockResolvedValue([ask]);
  fake.triggers.create.mockResolvedValue(ask as never);
  const user = mount(createQueryClient());
  await user.click(await screen.findByRole("button", { name: "New trigger" }));
  await user.type(within(await screen.findByRole("dialog")).getByLabelText("Name"), "Ask the clerk");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  await screen.findByText("Ask the clerk");
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "New trigger" })));
});

test("TriggerList says a Table change trigger whose condition no longer fits its table starts nothing", async () => {
  const broken = triggerRow({
    id: "trigger_3",
    name: "Approved",
    kind: "primitive",
    config: { kind: "primitive", tableId: "tbl_1", operations: ["updated"], conditions: [{ fieldId: "f_status", op: "is", value: "Approved" }] },
    conditionProblem: JSON.stringify({ key: "data.query.fieldGone" }),
  });
  fake.triggers.list.mockResolvedValue([broken]);
  mount();
  const row = (await screen.findByText("Approved")).closest("li")!;
  expect(within(row).getByText(/A condition no longer fits the table: this trigger starts nothing until you fix it\./)).toBeTruthy();
});
