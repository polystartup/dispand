// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { HeldNotice } = await import("./HeldNotice.tsx");
const { HoldAutomations } = await import("./AutomationsHold.tsx");
const { renderWorkspaceRouter, workspaceA, workspaceB } = await import("../../test/workspace-router.tsx");
type Held = Awaited<ReturnType<typeof fake.workspace.held>>;
type OnHold = Extract<Held, { automationsHeldAt: Date }>;

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const GOING: Held = { held: false, readying: false, exportedAt: null, late: 0, automationsHeldAt: null, automationsHeldBy: null, waiting: null };
const DAY = 24 * 3600_000;
const time = (at: Date, language = "en") => new Intl.DateTimeFormat(language, { timeStyle: "short" }).format(at);
const day = (at: Date, language = "en") => new Intl.DateTimeFormat(language, { month: "short", day: "numeric" }).format(at);
const onHold = (over: Partial<OnHold> = {}): OnHold => ({
  held: false,
  readying: false,
  exportedAt: null,
  late: 0,
  automationsHeldAt: new Date(),
  automationsHeldBy: "Léa",
  waiting: { count: 34, more: false, atLeast: false, oldest: new Date(Date.now() - 40 * DAY), stoppedPolls: [] },
  ...over,
});
const Page = () => (
  <>
    <HeldNotice />
    <main>
      <HoldAutomations />
    </main>
  </>
);
const show = (held: Held, workspace = workspaceA, language: "en" | "fr" = "en") => {
  fake.workspace.held.mockResolvedValue(held);
  return renderWorkspaceRouter([workspace], "/", () => (
    <I18nextProvider i18n={createI18n(language)}>
      <Page />
    </I18nextProvider>
  ));
};
const banner = (name = "Automations on hold") => screen.findByRole("region", { name });

test("on hold, every page says since when, by whom, how much waits and what goes on, and announces only that it is", async () => {
  const held = onHold();
  await show(held);
  const region = await banner();
  const since = `Automations are on hold since ${time(held.automationsHeldAt)}, held by Léa.`;
  expect(region.querySelector("p")!.textContent).toBe(`${since} 34 things wait. Chats and Jobs you start yourself go on.`);
  // The count changes as things come in: it isn't announced again each time.
  expect(within(region).getByRole("status").textContent).toBe(since);
  expect(screen.queryByRole("button", { name: "Hold all automations" })).toBeNull();
});

test("read again with more waiting, the count changes and nothing is announced again", async () => {
  const held = onHold();
  await show(held);
  const region = await banner();
  const said = within(region).getByRole("status").firstChild;
  fake.workspace.held.mockResolvedValue({ ...held, waiting: { ...held.waiting, count: 35 } });
  window.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(region.textContent).toContain("35 things wait."));
  expect(within(region).getByRole("status").firstChild).toBe(said);
});

test("an older hold says its date, and its age from a week on; polls that stopped reading are named", async () => {
  const at = new Date(Date.now() - 8 * DAY - 1000);
  await show(
    onHold({ automationsHeldAt: at, automationsHeldBy: null, waiting: { count: 1, more: false, atLeast: false, oldest: at, stoppedPolls: ["Mail triage"] } }),
  );
  expect((await banner()).querySelector("p")!.textContent).toBe(
    `Automations are on hold since ${day(at)} (8 days). 1 thing waits. Mail triage stopped reading at 1,000 waiting: release to go on. Chats and Jobs you start yourself go on.`,
  );
  cleanup();
  const recent = new Date(Date.now() - 2 * DAY);
  await show(onHold({ automationsHeldAt: recent }));
  expect((await banner()).textContent).toContain(`since ${day(recent)}, `);
  expect((await banner()).textContent).not.toContain("days)");
});

test("a member reads the banner, with nothing to press", async () => {
  await show(onHold(), { ...workspaceB });
  expect(within(await banner()).queryAllByRole("button")).toEqual([]);
  cleanup();
  await show(GOING, workspaceB);
  await waitFor(() => expect(fake.workspace.held).toHaveBeenCalled());
  expect(screen.queryByRole("button")).toBeNull();
});

test("the workspace's own hold says more: its banner is the only one, and automations can't be held meanwhile", async () => {
  await show(onHold({ held: true }));
  expect((await screen.findByRole("status")).textContent).toContain("is being moved");
  expect(screen.queryByRole("region")).toBeNull();
  // Only its owner's release of the workspace itself (`ReleaseWorkspace`).
  expect(screen.queryAllByRole("button").map((b) => b.textContent)).toEqual(["Release Alpha"]);
});

test("a manager holds every automation once they confirmed; cancelled, nothing changes and the button has the focus again", async () => {
  await show(GOING);
  const open = await screen.findByRole("button", { name: "Hold all automations" });
  fireEvent.click(open);
  let dialog = await screen.findByRole("dialog", { name: "Hold every automation of Alpha?" });
  expect(dialog.textContent).toContain(
    "Schedules, polls, webhooks and table changes keep what arrives and start nothing. Chats, and Jobs people start themselves, go on. Jobs already running go on: stop them on their page.",
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.activeElement).toBe(open));
  expect(fake.workspace.holdAutomations).not.toHaveBeenCalled();

  fake.workspace.holdAutomations.mockRejectedValueOnce(new Error("down")).mockResolvedValue({ held: true });
  fireEvent.click(open);
  dialog = await screen.findByRole("dialog");
  const act = within(dialog).getByRole("button", { name: "Hold all automations" });
  fireEvent.click(act);
  expect((await within(dialog).findByRole("alert")).textContent).toBe("Couldn't hold the automations. Try again.");
  fake.workspace.held.mockResolvedValue(onHold());
  fireEvent.click(act);
  await banner();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.queryByRole("button", { name: "Hold all automations" })).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("main")));
});

test("a manager releases them, told how much waits and since when", async () => {
  const held = onHold();
  await show(held);
  fireEvent.click(within(await banner()).getByRole("button", { name: "Release them" }));
  let dialog = await screen.findByRole("dialog", { name: "Release 34 waiting?" });
  expect(dialog.textContent).toContain(
    `They start in their usual order, within each trigger's hourly cap, and each costs what a Job of it usually costs. The oldest waits since ${day(held.waiting.oldest!)}.`,
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "Keep on hold" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(fake.workspace.releaseAutomations).not.toHaveBeenCalled();
  fake.workspace.releaseAutomations.mockResolvedValue({ held: false });
  fireEvent.click(within(await banner()).getByRole("button", { name: "Release them" }));
  dialog = await screen.findByRole("dialog");
  fake.workspace.held.mockResolvedValue(GOING);
  fireEvent.click(within(dialog).getByRole("button", { name: "Release 34" }));
  await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("main")));
});

test("past 1,000 waiting, it says 1,000+, in the banner and as it is released", async () => {
  const over = { waiting: { ...onHold().waiting, count: 1000, more: true } };
  await show(onHold(over));
  const region = await banner();
  expect(region.textContent).toContain("1,000+ things wait.");
  fireEvent.click(within(region).getByRole("button", { name: "Release them" }));
  const dialog = await screen.findByRole("dialog", { name: "Release 1,000+ waiting?" });
  expect(within(dialog).getByRole("button", { name: "Release 1,000+" })).toBeDefined();
  cleanup();
  await show(onHold(over), workspaceA, "fr");
  // French groups digits with a narrow no-break space.
  expect((await banner("Automatisations suspendues")).textContent).toContain("1\u202f000+ éléments en attente.");
});

test("with too many table changes to check, it says at least how many wait, in the banner and as they are released", async () => {
  const some = { waiting: { ...onHold().waiting, atLeast: true } };
  const none = { waiting: { count: 0, more: false, atLeast: true, oldest: null, stoppedPolls: [] } };
  await show(onHold(some));
  let region = await banner();
  expect(region.textContent).toContain("At least 34 things wait.");
  fireEvent.click(within(region).getByRole("button", { name: "Release them" }));
  let dialog = await screen.findByRole("dialog", { name: "Release at least 34 waiting?" });
  expect(dialog.textContent).toContain("more may wait.");
  // One it didn't check may be older.
  expect(dialog.textContent).not.toContain("The oldest");
  expect(within(dialog).getByRole("button", { name: "Release at least 34" })).toBeDefined();
  cleanup();
  await show(onHold(none));
  region = await banner();
  expect(region.textContent).toContain("Table changes may wait: there are too many to check them all here.");
  fireEvent.click(within(region).getByRole("button", { name: "Release them" }));
  dialog = await screen.findByRole("dialog", { name: "Release the automations?" });
  expect(dialog.textContent).not.toContain("Nothing waits");
  cleanup();
  await show(onHold(some), workspaceA, "fr");
  expect((await banner("Automatisations suspendues")).textContent).toContain("Au moins 34 éléments en attente.");
  cleanup();
  await show(onHold(none), workspaceA, "fr");
  expect((await banner("Automatisations suspendues")).textContent).toContain("Des changements de table attendent peut-être");
});

test("with nothing waiting, it says so and the button only releases", async () => {
  await show(onHold({ waiting: { count: 0, more: false, atLeast: false, oldest: null, stoppedPolls: [] } }));
  const region = await banner();
  expect(region.textContent).toContain("Nothing waits.");
  fireEvent.click(within(region).getByRole("button", { name: "Release them" }));
  const dialog = await screen.findByRole("dialog", { name: "Release the automations?" });
  expect(within(dialog).getByRole("button", { name: "Release" })).toBeDefined();
});

test("See what waits lists the items and the schedules due, with nothing to stop or drop", async () => {
  const at = new Date("2026-11-02T10:00:00Z");
  fake.spending.waits.mockResolvedValue({
    started: null,
    triggers: [],
    workflowRuns: null,
    consults: null,
    otherJobs: 0,
    items: [{ triggerId: "t1", name: "Mail triage", pollItems: 33, tableChanges: 0, firstSeen: at, lastSeen: at, pollItemIds: [], tableChangeIds: [] }],
    schedules: [{ id: "t2", name: "Weekly report", since: at }],
  });
  await show(onHold());
  fireEvent.click(within(await banner()).getByRole("button", { name: "See what waits" }));
  const sheet = await screen.findByRole("dialog", { name: "What waits" });
  expect(await within(sheet).findByText("Items from Mail triage")).toBeDefined();
  expect(within(sheet).getByText("Weekly report, a schedule")).toBeDefined();
  expect(fake.spending.waits.mock.calls[0]![0]).toEqual({ subject: { scope: "automations" } });
  expect(within(sheet).queryByRole("button", { name: /Drop|Stop/ })).toBeNull();
});

test("in French", async () => {
  const held = onHold();
  await show(held, workspaceA, "fr");
  const region = await banner("Automatisations suspendues");
  expect(region.querySelector("p")!.textContent).toBe(
    `Les automatisations sont suspendues depuis ${time(held.automationsHeldAt, "fr")}, par Léa. 34 éléments en attente. Les conversations et les Jobs que vous lancez vous-même continuent.`,
  );
  expect(within(region).getByRole("button", { name: "Reprendre" })).toBeDefined();
  cleanup();
  await show(GOING, workspaceA, "fr");
  expect(await screen.findByRole("button", { name: "Suspendre toutes les automatisations" })).toBeDefined();
});
