// @vitest-environment jsdom
import "../test/jsdom-shims.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../lib/query-client.ts";
import { permissionsAt } from "../test/permissions.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  retainSearchParams: () => () => ({}),
  useNavigate: () => vi.fn(),
}));
const { WorkspaceScope } = await import("../lib/workspace.tsx");
const { Route } = await import("./_app.usage.tsx");
type Mine = Awaited<ReturnType<typeof fake.spending.mine>>;
type Enrollment = Mine["enrollments"][number];
type Row = Mine["rows"][number];
type Spending = Awaited<ReturnType<typeof fake.spending.workspace>>;

const NOW = new Date("2026-12-22T14:30:00Z").getTime();
const HOUR = 3_600_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

/** A live Claude Code login on Workstation, reported 4 minutes ago, with a 5-hour window 86% used that resets in 1 hour 22 minutes. */
const enrollment = (over: Partial<Enrollment> = {}): Enrollment => ({
  enrollmentId: "e_ws",
  harness: "claude-code",
  provider: "anthropic",
  runnerId: "runner_ws",
  runnerName: "Workstation",
  live: true,
  signInNeeded: false,
  limits: {
    windows: [{ minutes: 300, usedPercent: 86, resetsAt: NOW + 82 * 60_000, reportedAt: new Date(NOW - 4 * 60_000).toISOString() }],
    reached: false,
    reportedAt: new Date(NOW - 4 * 60_000).toISOString(),
  },
  caps: {},
  ...over,
});
const row = (over: Partial<Row> = {}): Row => ({
  day: "2026-12-21",
  enrollmentId: "e_ws",
  harnessId: null,
  provider: "anthropic",
  model: "claude-x",
  calls: 3,
  inputTokens: 1_000_000,
  cachedTokens: 400_000,
  outputTokens: 200_000,
  valueMicros: 4_000_000,
  unpricedCalls: 0,
  ...over,
});
const mineOf = (over: Partial<Mine> = {}): Mine => ({
  timeZone: "UTC",
  from: "2026-12-01",
  to: "2026-12-22",
  keptFrom: "2026-12-01",
  enrollments: [],
  keys: [],
  rows: [],
  ...over,
});

function open(mine: Mine) {
  fake.spending.workspace.mockResolvedValue({ timeZone: "UTC" } as Spending);
  fake.spending.mine.mockResolvedValue(mine);
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "member", permissions: permissionsAt("member") }]} w="w">
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Page />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
}
const block = async (name: string) => (await screen.findByRole("region", { name })).closest("section")!;

test("Limits › one block per subscription, two of one provider told apart by runner; each window's left, reset, even pace and exact times", async () => {
  const user = userEvent.setup();
  open(
    mineOf({
      enrollments: [
        enrollment(),
        enrollment({
          enrollmentId: "e_lap",
          harness: "codex",
          provider: "openai",
          runnerName: "Laptop",
          limits: {
            // A week with no reset known: no even-pace mark.
            windows: [
              { minutes: 10_080, usedPercent: 40, reportedAt: new Date(NOW - 130 * 60_000).toISOString() },
              { minutes: 300, usedPercent: 10, reportedAt: new Date(NOW - 2 * HOUR).toISOString() },
            ],
            reached: false,
            reportedAt: new Date(NOW - 2 * HOUR).toISOString(),
          },
        }),
        enrollment({ enrollmentId: "e_lap2", harness: "codex", provider: "openai", runnerName: "Studio", signInNeeded: true, limits: null }),
      ],
    }),
  );
  const ws = await block("Claude Code on Workstation");
  expect(within(ws).getByText("Anthropic · updated 4 minutes ago")).toBeTruthy();
  expect(within(ws).getByText("14% left")).toBeTruthy();
  expect(within(ws).getByText("Resets in 1 hour")).toBeTruthy();
  const pace = ws.querySelector<HTMLElement>("[data-slot='even-pace']")!;
  expect(pace.style.left).toBe(`${(100 * 82) / 300}%`);
  await user.click(within(ws).getByText("5-hour"));
  expect(within(ws).getByText("86% used. At an even pace, 27% would be left now.")).toBeTruthy();
  expect(within(ws).getByText(/^Resets Tue, Dec 22, \d+:52/)).toBeTruthy();
  expect(within(ws).getByText("Your provider counts all your use of this subscription, including outside Dispand.")).toBeTruthy();

  const lap = await block("Codex on Laptop");
  expect(within(lap).getByText("60% left")).toBeTruthy();
  expect(lap.querySelector("[data-slot='even-pace']")).toBeNull();
  await user.click(within(lap).getByText("Weekly"));
  expect(within(lap).getByText("40% used.")).toBeTruthy();
  // Each window's own report, not the subscription's latest.
  expect(within(lap).getByText(/^As its runner saw it Tue, Dec 22, \d+:20/)).toBeTruthy();
  expect(within(lap).getByText(/^As its runner saw it Tue, Dec 22, \d+:30/)).toBeTruthy();

  const studio = await block("Codex on Studio");
  expect(within(studio).getByText("Sign in again on its runner: work waits until you do.")).toBeTruthy();
  expect(within(studio).getByText("No limits reported yet: they show after its next use.")).toBeTruthy();
});

test("Limit › a select per reported window and only those; saving, removing and announcing it, focus kept", async () => {
  const user = userEvent.setup();
  fake.spending.setPlanLimit.mockResolvedValue(undefined);
  open(
    mineOf({
      enrollments: [
        enrollment({
          limits: {
            windows: [
              { minutes: 300, usedPercent: 86, resetsAt: NOW + 82 * 60_000, reportedAt: new Date(NOW - 4 * 60_000).toISOString() },
              { minutes: 10_080, model: "Opus", usedPercent: 10, resetsAt: NOW + 30 * HOUR, reportedAt: new Date(NOW - 4 * 60_000).toISOString() },
            ],
            reached: false,
            reportedAt: new Date(NOW - 4 * 60_000).toISOString(),
          },
        }),
        enrollment({ enrollmentId: "e_none", harness: "codex", provider: "openai", runnerName: "Laptop", limits: null }),
      ],
    }),
  );
  const ws = await block("Claude Code on Workstation");
  const five = within(ws).getByRole<HTMLSelectElement>("combobox", { name: "Dispand stops at, 5-hour" });
  expect(within(ws).getAllByRole("combobox")).toHaveLength(2);
  expect(within(ws).getByRole("combobox", { name: "Dispand stops at, Weekly · Opus" })).toBeTruthy();
  expect(screen.getAllByRole("combobox").filter((c) => c.tagName === "SELECT")).toHaveLength(2);
  expect([...five.options].map((o) => o.textContent)).toEqual(["Off", "50% used", "60% used", "70% used", "80% used", "90% used"]);
  expect(five.value).toBe("");
  expect(screen.getByText(/^Dispand stops using this subscription once a window reaches the share you pick\./)).toBeTruthy();

  fake.spending.mine.mockResolvedValue(mineOf({ enrollments: [enrollment({ caps: { "300": 80 } })] }));
  await user.selectOptions(five, "80");
  expect(fake.spending.setPlanLimit.mock.calls[0]![0]).toEqual({ enrollmentId: "e_ws", window: "300", percent: 80 });
  expect((await screen.findByRole("status")).textContent).toBe("Limit saved.");
  expect(document.activeElement).toBe(five);

  fake.spending.mine.mockResolvedValue(mineOf({ enrollments: [enrollment()] }));
  await user.selectOptions(five, "");
  expect(fake.spending.setPlanLimit.mock.calls[1]![0]).toEqual({ enrollmentId: "e_ws", window: "300", percent: null });
  expect((await screen.findByText("Limit removed.")).getAttribute("role")).toBe("status");
  expect(document.activeElement).toBe(five);
});

test("Limit › a row with a limit shows one mark, the limit at its place on the bar's scale, named; a row without keeps the even-pace mark", async () => {
  open(
    mineOf({
      enrollments: [
        enrollment({
          caps: { "300": 80 },
          limits: {
            windows: [
              { minutes: 300, usedPercent: 86, resetsAt: NOW + 82 * 60_000, reportedAt: new Date(NOW).toISOString() },
              { minutes: 10_080, usedPercent: 40, resetsAt: NOW + 3 * 24 * HOUR, reportedAt: new Date(NOW).toISOString() },
            ],
            reached: false,
            reportedAt: new Date(NOW).toISOString(),
          },
        }),
      ],
    }),
  );
  const ws = await block("Claude Code on Workstation");
  const [five, week] = Array.from(ws.querySelectorAll("li"));
  // 80% used is 20% left on a bar that shows what is left.
  const mark = within(five!).getByRole("img", { name: "Dispand stops at 80% used" });
  expect(mark.style.left).toBe("20%");
  expect(mark.getAttribute("data-slot")).toBe("limit-mark");
  expect(five!.querySelector("[data-slot='even-pace']")).toBeNull();
  expect(week!.querySelector("[data-slot='limit-mark']")).toBeNull();
  expect(week!.querySelector("[data-slot='even-pace']")).toBeTruthy();
});

test("Limit › the past-the-limit line sits on the Dispand stops at line, after the select, not under the reset", async () => {
  open(
    mineOf({
      enrollments: [
        enrollment({
          caps: { "300": 80 },
          limits: {
            windows: [{ minutes: 300, usedPercent: 86, resetsAt: NOW + 82 * 60_000, reportedAt: new Date(NOW).toISOString() }],
            reached: false,
            reportedAt: new Date(NOW).toISOString(),
          },
        }),
      ],
    }),
  );
  const ws = await block("Claude Code on Workstation");
  const select = within(ws).getByRole("combobox", { name: "Dispand stops at, 5-hour" });
  const line = within(ws).getByText(/^Past your limit/);
  expect(select.parentElement!.contains(line)).toBe(true);
  expect(select.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(line.closest("summary")).toBeNull();
});

test("Limit › a window at or past its limit says so in words; one with no reset time can't hold work", async () => {
  open(
    mineOf({
      enrollments: [
        enrollment({
          caps: { "300": 80, "10080": 90 },
          limits: {
            windows: [
              { minutes: 300, usedPercent: 86, resetsAt: NOW + 82 * 60_000, reportedAt: new Date(NOW).toISOString() },
              { minutes: 10_080, usedPercent: 40, reportedAt: new Date(NOW).toISOString() },
            ],
            reached: false,
            reportedAt: new Date(NOW).toISOString(),
          },
        }),
      ],
    }),
  );
  const ws = await block("Claude Code on Workstation");
  expect(within(ws).getByText(/^Past your limit: Dispand waits until Tue, Dec 22, \d+:52/)).toBeTruthy();
  const five = within(ws).getByRole<HTMLSelectElement>("combobox", { name: "Dispand stops at, 5-hour" });
  expect(five.value).toBe("80");
  // A stored share stays shown and removable; the line says the window can't hold work until a reset is reported.
  const week = within(ws).getByRole<HTMLSelectElement>("combobox", { name: "Dispand stops at, Weekly" });
  expect(week.disabled).toBe(false);
  expect(week.value).toBe("90");
  expect(within(ws).getByText("No reset time reported: this limit can't hold work.")).toBeTruthy();
  expect(within(ws).getAllByText(/Past your limit/)).toHaveLength(1);
});

test("Filters › provider and subscription narrow the limits and stay as the view turns to Tokens and Costs", async () => {
  const user = userEvent.setup();
  open(
    mineOf({
      enrollments: [enrollment(), enrollment({ enrollmentId: "e_lap", harness: "codex", provider: "openai", runnerName: "Laptop" })],
      rows: [row(), row({ enrollmentId: "e_lap", provider: "openai", model: "gpt-x", valueMicros: 1_000_000 })],
    }),
  );
  await block("Claude Code on Workstation");
  await user.click(screen.getByRole("combobox", { name: "Provider" }));
  await user.click(await screen.findByRole("option", { name: "OpenAI" }));
  expect(screen.queryByRole("region", { name: "Claude Code on Workstation" })).toBeNull();
  expect(await block("Codex on Laptop")).toBeTruthy();
  await user.click(screen.getByRole("combobox", { name: "Subscription or harness" }));
  expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["All subscriptions and harnesses", "Codex on Laptop"]);
  await user.keyboard("{Escape}");

  await user.click(screen.getByRole("radio", { name: "Tokens" }));
  expect(await screen.findByText("1.2M tokens processed")).toBeTruthy();
  expect(await rows("Token breakdown")).toEqual([["Codex on Laptop · gpt-x", "1M (400K) / 200K", "$1.00"]]);
  await user.click(screen.getByRole("radio", { name: "Costs" }));
  expect(screen.getByText("$1.00 in value")).toBeTruthy();
  expect(screen.getByText(/No budget counts it\./)).toBeTruthy();
  expect(screen.getByRole("combobox", { name: "Provider" }).textContent).toBe("OpenAI");
});

test("Private harnesses › listed with the subscriptions, their use under Tokens and Costs, a removed one by its calls; no limits", async () => {
  const user = userEvent.setup();
  open(
    mineOf({
      enrollments: [enrollment()],
      keys: [
        { harnessId: "h_key", name: "My Anthropic key", provider: "anthropic", live: true },
        { harnessId: "h_gone", name: null, provider: "openai", live: false },
      ],
      rows: [
        row(),
        row({ enrollmentId: null, harnessId: "h_key", model: "claude-y", valueMicros: 2_000_000 }),
        row({ enrollmentId: null, harnessId: "h_gone", provider: "openai", model: "gpt-x", valueMicros: 1_000_000 }),
      ],
    }),
  );
  await block("Claude Code on Workstation");
  expect(screen.getByText(/Private model keys have no usage windows here/)).toBeTruthy();
  await user.click(screen.getByRole("combobox", { name: "Subscription or harness" }));
  expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
    "All subscriptions and harnesses",
    "Claude Code on Workstation",
    "My Anthropic key",
    "Removed harness",
  ]);
  await user.click(screen.getByRole("option", { name: "My Anthropic key" }));
  expect(screen.queryByRole("region", { name: "Claude Code on Workstation" })).toBeNull();
  await user.click(screen.getByRole("radio", { name: "Costs" }));
  expect(await rows("Value breakdown")).toEqual([["My Anthropic key · claude-y", "1M (400K) / 200K", "$2.00"]]);
  await user.click(screen.getByRole("combobox", { name: "Subscription or harness" }));
  await user.click(await screen.findByRole("option", { name: "All subscriptions and harnesses" }));
  expect(await rows("Value breakdown")).toEqual([
    ["Claude Code on Workstation · claude-x", "1M (400K) / 200K", "$4.00"],
    ["My Anthropic key · claude-y", "1M (400K) / 200K", "$2.00"],
    ["Removed harness · gpt-x", "1M (400K) / 200K", "$1.00"],
  ]);
});

test("History › days no longer kept and unpriced calls are said, never 0; a removed subscription keeps its use", async () => {
  const user = userEvent.setup();
  open(
    mineOf({
      from: "2026-12-16",
      to: "2026-12-22",
      keptFrom: "2026-12-21",
      enrollments: [enrollment({ enrollmentId: "e_old", runnerId: null, runnerName: null, live: false, limits: null })],
      rows: [row({ enrollmentId: "e_old", unpricedCalls: 2 })],
    }),
  );
  expect(await screen.findByText("Removed subscriptions show only under Tokens and Costs.")).toBeTruthy();
  await user.click(screen.getByRole("radio", { name: "Costs" }));
  expect(await rows("Value breakdown")).toEqual([
    ["Claude Code (removed) · claude-x2 calls without a price, at the highest rates", "1M (400K) / 200K", "$4.00"],
  ]);
  expect(screen.getByText("Days before Dec 21 are no longer kept.")).toBeTruthy();
  await user.click(screen.getByRole("radio", { name: "Day" }));
  expect((await rows("Value breakdown")).slice(0, 3)).toEqual([
    ["Tue, Dec 22", "0", "$0.00"],
    ["Mon, Dec 21", "1.2M", "$4.00"],
    ["Sun, Dec 20", "Not kept"],
  ]);
});

test("Limits › no subscription, and a failed read, each say so", async () => {
  open(mineOf());
  expect(await screen.findByText("You have no subscription in this workspace. Sign in to yours on a runner to use it here.")).toBeTruthy();
  cleanup();
  fake.spending.workspace.mockResolvedValue({ timeZone: "UTC" } as Spending);
  fake.spending.mine.mockRejectedValue(new Error("down"));
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "member", permissions: permissionsAt("member") }]} w="w">
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Page />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  expect((await screen.findByRole("alert")).textContent).toBe("Couldn't load your usage. Reload to try again.");
});

async function rows(name: string) {
  const table = await screen.findByRole("table", { name });
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .map((r) => [...r.querySelectorAll("th, td")].map((c) => c.textContent));
}

const weekOnly = (caps: Record<string, number>) =>
  mineOf({
    enrollments: [
      enrollment({
        caps,
        limits: {
          windows: [{ minutes: 10_080, usedPercent: 40, reportedAt: new Date(NOW).toISOString() }],
          reached: false,
          reportedAt: new Date(NOW).toISOString(),
        },
      }),
    ],
  });

test("Limit › a window with no reset time and no stored limit has a disabled select at Off", async () => {
  open(weekOnly({}));
  const ws = await block("Claude Code on Workstation");
  const week = within(ws).getByRole<HTMLSelectElement>("combobox", { name: "Dispand stops at, Weekly" });
  expect(week.disabled).toBe(true);
  expect(week.value).toBe("");
});

test("Limit › the select shows the pick while it saves, not the old share", async () => {
  const user = userEvent.setup();
  let done!: () => void;
  fake.spending.setPlanLimit.mockReturnValue(new Promise<void>((r) => (done = r)));
  open(mineOf({ enrollments: [enrollment({ caps: { "300": 60 } })] }));
  const five = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Dispand stops at, 5-hour" });
  expect(five.value).toBe("60");
  await user.selectOptions(five, "80");
  expect(five.value).toBe("80");
  fake.spending.mine.mockResolvedValue(mineOf({ enrollments: [enrollment({ caps: { "300": 80 } })] }));
  done();
  await screen.findByText("Limit saved.");
  expect(five.value).toBe("80");
});

test("Limit › a second result with the same words is announced again: the status clears when a save starts", async () => {
  const user = userEvent.setup();
  let done!: () => void;
  fake.spending.setPlanLimit.mockResolvedValueOnce(undefined);
  open(mineOf({ enrollments: [enrollment()] }));
  const five = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Dispand stops at, 5-hour" });
  await user.selectOptions(five, "80");
  const status = await screen.findByText("Limit saved.");
  fake.spending.setPlanLimit.mockReturnValueOnce(new Promise<void>((r) => (done = r)));
  await user.selectOptions(five, "70");
  expect(status.textContent).toBe("");
  done();
  expect((await screen.findByRole("status")).textContent).toBe("Limit saved.");
});

test("Limit › two windows picked before the first save ends each keep their pick", async () => {
  const user = userEvent.setup();
  fake.spending.setPlanLimit.mockReturnValue(new Promise<void>(() => {}));
  const at = (minutes: number) => ({ minutes, usedPercent: 10, resetsAt: NOW + minutes * 30_000, reportedAt: new Date(NOW).toISOString() });
  open(
    mineOf({ enrollments: [enrollment({ caps: {}, limits: { windows: [at(300), at(10_080)], reached: false, reportedAt: new Date(NOW).toISOString() } })] }),
  );
  const five = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Dispand stops at, 5-hour" });
  const week = screen.getByRole<HTMLSelectElement>("combobox", { name: "Dispand stops at, Weekly" });
  await user.selectOptions(five, "80");
  await user.selectOptions(week, "90");
  expect([five.value, week.value]).toEqual(["80", "90"]);
});
