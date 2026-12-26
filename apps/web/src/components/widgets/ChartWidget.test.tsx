// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake, idleStream } = await import("../../test/fake-api.ts");
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children?: React.ReactNode }) => <a href="/data">{children}</a> }));
const { REOPEN_MS } = await import("../../lib/table-watch.ts");
const { ChartWidget } = await import("./ChartWidget.tsx");

configure({ asyncUtilTimeout: 20_000 });

type Props = Parameters<typeof ChartWidget>[0]["widget"];
type Config = Props["config"];
const field = (id: string, name: string, type: "text" | "number" | "single-select" | "checkbox" | "reference" | "date") => ({
  ...{ id, tableId: "tbl_1", name, type, choices: [], position: 0 },
  referencesTableId: null,
});
const table = {
  id: "tbl_1",
  name: "Invoices",
  primitive: false,
  parent: null,
  managersOnly: false,
  fields: [
    field("f_name", "Client", "text"),
    field("f_amount", "Amount", "number"),
    field("f_status", "Status", "single-select"),
    field("f_paid", "Paid", "checkbox"),
    field("f_owner", "Owner", "reference"),
    field("f_due", "Due", "date"),
  ],
};
const sum = { op: "sum" as const, fieldId: "f_amount" };
const by = (fieldId: string, step: "day" | "week" | "month" = "day") => ({ fieldId, step });
const summary = (groups: { key: string | null; label?: string; value: string | null; rows?: number }[], more: object = {}) => ({
  ...{ value: "1", decimals: 0, rows: groups.length, truncated: false, references: {} },
  groups: groups.map((g) => ({ rows: 1, ...g })),
  ...more,
});
const statuses = summary([
  { key: "c_draft", label: "Draft", value: "90" },
  { key: "c_paid", label: "Paid", value: "4210" },
  { key: null, value: "300" },
]);
const months = summary([
  { key: "2026-01-01", value: "10" },
  { key: "2026-02-01", value: "40" },
  { key: "2026-12-01", value: "20" },
  { key: null, value: "5" },
]);
const refused = (code: string, message = "no") => Object.assign(new Error(message), { code });

/** The chart's box, as the browser would measure it. */
let box = { width: 640, height: 240 };
class Measured {
  constructor(private readonly seen: (entries: { contentRect: typeof box }[]) => void) {}
  observe() {
    this.seen([{ contentRect: box }]);
  }
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  box = { width: 640, height: 240 };
  vi.stubGlobal("ResizeObserver", Measured);
  localStorage.clear();
  fake.tables.get.mockResolvedValue(table);
  fake.rows.stream.mockImplementation(idleStream);
});
afterEach(async () => {
  vi.useFakeTimers();
  cleanup();
  await vi.advanceTimersByTimeAsync(REOPEN_MS);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function show(config: Partial<Config> = {}, language: "en" | "fr" = "en") {
  const at = { x: 0, y: 0, w: 6, h: 7 };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={client}>
        <ChartWidget
          editing={false}
          widget={{
            ...{ id: "w1", pageId: "p", type: "chart", title: "Mine", tableId: "tbl_1" },
            config: { filters: [], measure: sum, groupBy: by("f_status"), showAs: "bars", ...config },
            layout: { lg: at, md: at, sm: at },
          }}
        />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return client;
}
const chart = () => screen.findByRole<HTMLInputElement>("slider");
const marks = (slot: string) => [...document.querySelectorAll<SVGElement>(`[data-slot=${slot}]`)];
// jsdom has no PointerEvent with a place and a kind.
const point = (type: string, clientX: number, pointerType: string) =>
  act(() => void marks("chart-plot")[0]!.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX, clientY: 100 }), { pointerType })));
const labels = () => marks("chart-label").map((l) => l.textContent);
const readout = () => document.querySelector("[data-slot=chart-readout]")!.textContent.replace(/\s/g, " ");

test("bars, one per group in order with the empty one last, read as one chart", async () => {
  fake.rows.summary.mockResolvedValue(statuses);
  show();
  expect((await chart()).getAttribute("aria-label")).toBe("Bar chart: Sum of Amount by Status. 3 groups. Largest: Paid, 4,210. Smallest: Draft, 90.");
  expect(fake.rows.summary.mock.calls[0]![0]).toEqual({ tableId: "tbl_1", query: { filters: [] }, measure: sum, groupBy: by("f_status") });
  expect(labels()).toEqual(["Draft", "Paid", "(empty)"]);
  expect(marks("chart-bar")).toHaveLength(3);
  expect(screen.getByText("Sum of Amount")).toBeTruthy();
  // 3 to 5 round ticks from a zero baseline.
  expect(marks("chart-tick").map((l) => l.textContent)).toEqual(["0", "2K", "4K", "6K"]);
  // At rest, the largest.
  expect(readout()).toBe("Paid: 4,210");
  expect(screen.getByRole("link", { name: "Open in Data" })).toBeTruthy();
});

test("one colour, a light and a dark step, with an outline where colours are forced", async () => {
  fake.rows.summary.mockResolvedValue(statuses);
  show();
  await chart();
  for (const bar of marks("chart-bar")) {
    expect(bar.getAttribute("fill")).toBe("light-dark(#257de0, #338ced)");
    expect(bar.getAttribute("class")).toContain("forced-colors:stroke-[CanvasText]");
  }
});

test("arrow keys, Home and End move the focus from bar to bar, and the read-out with it", async () => {
  fake.rows.summary.mockResolvedValue(statuses);
  show();
  const slider = await chart();
  const user = userEvent.setup();
  await user.tab();
  expect(document.activeElement).toBe(slider);
  expect(marks("chart-focus")).toHaveLength(1);
  await user.keyboard("{Home}");
  expect(readout()).toBe("Draft: 90");
  expect(slider.getAttribute("aria-valuetext")).toBe("Draft: 90");
  await user.keyboard("{ArrowLeft}");
  expect(readout()).toBe("Draft: 90");
  await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
  expect(readout()).toBe("(empty): 300");
  await user.keyboard("{ArrowLeft}");
  expect(readout()).toBe("Paid: 4,210");
  await user.keyboard("{End}");
  expect(readout()).toBe("(empty): 300");
  // One stop: the next is the switch.
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole("switch"));
  expect(marks("chart-focus")).toHaveLength(0);
  expect(readout()).toBe("Paid: 4,210");
});

test("pointing at a bar fills the read-out and shows a tooltip; a tap fills the read-out alone", async () => {
  fake.rows.summary.mockResolvedValue(statuses);
  show();
  await chart();
  const plot = marks("chart-plot")[0]!;
  point("pointermove", 630, "mouse");
  expect(readout()).toBe("(empty): 300");
  expect(marks("chart-tooltip")[0]!.textContent).toBe("(empty): 300");
  fireEvent.pointerLeave(plot);
  expect(readout()).toBe("Paid: 4,210");
  expect(marks("chart-tooltip")).toHaveLength(0);
  point("pointerdown", 90, "touch");
  expect(readout()).toBe("Draft: 90");
  expect(marks("chart-tooltip")).toHaveLength(0);
});

test("a line goes through 0 where a month has no rows, spaced as the calendar is, and leaves the empty group apart", async () => {
  fake.rows.summary.mockResolvedValue(months);
  show({ groupBy: by("f_due", "month"), showAs: "line" });
  expect((await chart()).getAttribute("aria-label")).toBe(
    "Line chart: Sum of Amount by Due, per month, from Jan 2026 to Dec 2026. Highest: Feb 2026, 40. Lowest: Mar 2026, 0.",
  );
  expect(marks("chart-bar")).toHaveLength(0);
  const [line] = marks("chart-line");
  // Twelve months on the line, nine of them without rows.
  expect(line!.getAttribute("d")!.match(/[ML]/g)).toEqual(["M", ...Array<string>(11).fill("L")]);
  expect(line!.getAttribute("stroke-width")).toBe("2");
  const points = marks("chart-point").map((p) => Number(p.getAttribute("cx")));
  expect(points).toHaveLength(13);
  // January has 31 days, February 28.
  expect((points[1]! - points[0]!) / (points[2]! - points[1]!)).toBeCloseTo(31 / 28);
  expect(points[12]!).toBeGreaterThan(points[11]!);
  for (const p of marks("chart-point")) expect(Number(p.getAttribute("r"))).toBeGreaterThanOrEqual(4);
  expect(labels().at(-1)).toBe("(empty)");
  await userEvent.setup().tab();
  expect(marks("chart-crosshair")).toHaveLength(1);
});

const tableRows = () => {
  const cells = (role: string) => screen.getAllByRole(role).map((c) => c.textContent);
  const figures = cells("cell");
  return cells("rowheader").map((name, i) => [name, figures[i]]);
};
const showTable = () => userEvent.setup().click(screen.getByRole("switch"));

test("a month without rows is 0 for a sum, as a bar's place and in the table, before the empty group", async () => {
  const gaps = summary([
    { key: "2025-11-01", value: "10.5" },
    { key: "2026-02-01", value: "40" },
    { key: null, value: "5" },
  ]);
  fake.rows.summary.mockResolvedValue({ ...gaps, decimals: 1 });
  show({ groupBy: by("f_due", "month") });
  expect((await chart()).getAttribute("aria-label")).toContain("5 groups.");
  expect(marks("chart-bar")).toHaveLength(5);
  await showTable();
  expect(tableRows()).toEqual([
    ["Nov 2025", "10.5"],
    ["Dec 2025", "0"],
    ["Jan 2026", "0"],
    ["Feb 2026", "40"],
    ["(empty)", "5"],
  ]);
});

test("a month without rows is a gap for an average: the line breaks there, no bar, and the table says no value", async () => {
  fake.rows.summary.mockResolvedValue(
    summary([
      { key: "2026-01-01", value: "10" },
      { key: "2026-02-01", value: "20" },
      { key: "2026-04-01", value: "30" },
      { key: "2026-05-01", value: "40" },
    ]),
  );
  const average = { measure: { op: "average" as const, fieldId: "f_amount" }, groupBy: by("f_due", "month") };
  show({ ...average, showAs: "line" });
  await chart();
  expect(marks("chart-line")[0]!.getAttribute("d")!.match(/[ML]/g)).toEqual(["M", "L", "M", "L"]);
  expect(marks("chart-point")).toHaveLength(4);
  await showTable();
  expect(tableRows()).toEqual([
    ["Jan 2026", "10"],
    ["Feb 2026", "20"],
    ["Mar 2026", "No value"],
    ["Apr 2026", "30"],
    ["May 2026", "40"],
  ]);
  cleanup();
  localStorage.clear();
  show(average);
  await chart();
  expect(marks("chart-bar")).toHaveLength(4);
});

test("weeks step by 7 days and days by one, over a leap day and a change of year", async () => {
  fake.rows.summary.mockResolvedValue(
    summary([
      { key: "2025-12-22", value: "1" },
      { key: "2026-01-12", value: "2" },
    ]),
  );
  show({ measure: { op: "count" }, groupBy: { createdAt: true, step: "week" } });
  await chart();
  await showTable();
  expect(tableRows()).toEqual([
    ["Dec 22, 2025", "1"],
    ["Dec 29, 2025", "0"],
    ["Jan 5, 2026", "0"],
    ["Jan 12, 2026", "2"],
  ]);
  cleanup();
  localStorage.clear();
  fake.rows.summary.mockResolvedValue(
    summary([
      { key: "2028-02-28", value: "1" },
      { key: "2028-03-01", value: "2" },
    ]),
  );
  show({ groupBy: by("f_due") });
  await chart();
  await showTable();
  expect(tableRows()).toEqual([
    ["Feb 28, 2028", "1"],
    ["Feb 29, 2028", "0"],
    ["Mar 1, 2028", "2"],
  ]);
});

test("days without rows count toward the 200 groups, and past them the chart says which are shown", async () => {
  // 199 days and the empty group make 200.
  const upTo = (last: string) =>
    summary([
      { key: "2026-01-01", value: "1" },
      { key: last, value: "2" },
      { key: null, value: "3" },
    ]);
  fake.rows.summary.mockResolvedValue(upTo("2026-07-18"));
  show({ groupBy: by("f_due") });
  expect((await chart()).getAttribute("aria-label")).toContain("200 groups.");
  expect(screen.queryByText("Showing the 200 largest groups")).toBeNull();
  cleanup();
  fake.rows.summary.mockResolvedValue(upTo("9999-12-31"));
  show({ groupBy: by("f_due") });
  expect((await chart()).getAttribute("aria-label")).toContain("200 groups.");
  await screen.findByText("Showing the 200 largest groups");
  await showTable();
  expect(tableRows().slice(-2)).toEqual([
    ["Dec 31, 9999", "2"],
    ["(empty)", "3"],
  ]);
});

test("a date alone between two gaps keeps its point where the points are too close to show", async () => {
  fake.rows.summary.mockResolvedValue(
    summary([
      { key: "2026-01-01", value: "9" },
      { key: "2026-01-02", value: "1" },
      { key: "2026-02-10", value: "2" },
      { key: "2026-04-01", value: "3" },
      { key: "2026-04-02", value: "4" },
    ]),
  );
  show({ measure: { op: "max", fieldId: "f_amount" }, groupBy: by("f_due"), showAs: "line" });
  await chart();
  // The one being read, and the one no line reaches.
  expect(marks("chart-point")).toHaveLength(2);
});

test("the creation time is a grouping too, and one date is a point", async () => {
  fake.rows.summary.mockResolvedValue(summary([{ key: "2026-03-02", value: "7" }]));
  show({ measure: { op: "count" }, groupBy: { createdAt: true, step: "week" }, showAs: "line" });
  expect((await chart()).getAttribute("aria-label")).toContain("Line chart: Rows by Creation time, per week, from Mar 2, 2026 to Mar 2, 2026.");
  expect(marks("chart-point")).toHaveLength(1);
});

test("a field that is no longer a date draws bars, whatever was set", async () => {
  fake.rows.summary.mockResolvedValue(statuses);
  show({ showAs: "line" });
  expect((await chart()).getAttribute("aria-label")).toContain("Bar chart");
  expect(marks("chart-bar")).toHaveLength(3);
});

test("a checkbox reads not checked, then checked; links go from the largest figure, by the row's name or its id", async () => {
  fake.rows.summary.mockResolvedValue(
    summary([
      { key: "true", value: "2" },
      { key: "false", value: "1" },
    ]),
  );
  show({ groupBy: by("f_paid") });
  await chart();
  expect(labels()).toEqual(["Not checked", "Checked"]);
  cleanup();
  fake.rows.summary.mockResolvedValue(
    summary(
      [
        { key: "row_a", value: "3" },
        { key: null, value: "50" },
        { key: "row_b", value: null },
        { key: "row_c", value: "9" },
      ],
      { references: { row_a: { label: "Ada", tableId: "t" }, row_b: { label: "<b>Bob</b>", tableId: "t" } } },
    ),
  );
  show({ groupBy: by("f_owner") });
  await chart();
  expect(labels()).toEqual(["row_c", "Ada", "<b>Bob</b>", "(empty)"]);
  // No number in that group: no bar, and never 0.
  expect(marks("chart-bar")).toHaveLength(3);
});

test("a figure below zero hangs from the baseline", async () => {
  fake.rows.summary.mockResolvedValue(
    summary([
      { key: "c_a", label: "Up", value: "10" },
      { key: "c_b", label: "Down", value: "-10" },
    ]),
  );
  show();
  await chart();
  const start = marks("chart-bar").map((b) => b.getAttribute("d")!.match(/^M[\d.]+,([\d.]+)/)![1]);
  expect(start[0]).toBe(start[1]);
  expect(Number(start[0])).toBeLessThan(200);
});

test("Show as table holds the same exact figures in the same order, keeps the focus, and is remembered for the widget", async () => {
  fake.rows.summary.mockResolvedValue(
    summary(
      [
        { key: "c_a", label: "Draft", value: "12345678901234567890.55" },
        { key: "c_b", label: "Paid", value: null },
        { key: null, value: "1" },
      ],
      { decimals: 2 },
    ),
  );
  show();
  await chart();
  const toggle = screen.getByRole("switch", { name: "Show as table" });
  await userEvent.setup().click(toggle);
  expect(document.activeElement).toBe(toggle);
  expect(screen.queryByRole("slider")).toBeNull();
  const grid = screen.getByRole("table", { name: "Sum of Amount by Status" });
  expect(
    within(grid)
      .getAllByRole("columnheader")
      .map((c) => c.textContent),
  ).toEqual(["Status", "Sum of Amount"]);
  expect(
    within(grid)
      .getAllByRole("rowheader")
      .map((c) => c.textContent),
  ).toEqual(["Draft", "Paid", "(empty)"]);
  expect(
    within(grid)
      .getAllByRole("cell")
      .map((c) => c.textContent),
  ).toEqual(["12,345,678,901,234,567,890.55", "No value", "1"]);
  cleanup();
  show();
  await screen.findByRole("table");
  await userEvent.setup().click(screen.getByRole("switch"));
  await chart();
});

test("over 200 groups says which are shown", async () => {
  fake.rows.summary.mockResolvedValue({ ...statuses, truncated: true });
  show();
  await screen.findByText("Showing the 200 largest groups");
  cleanup();
  fake.rows.summary.mockResolvedValue(statuses);
  show();
  await chart();
  expect(screen.queryByText("Showing the 200 largest groups")).toBeNull();
});

test("on a narrow widget, categories lie down one per row, and Up and Down move between them", async () => {
  box = { width: 300, height: 200 };
  fake.rows.summary.mockResolvedValue(statuses);
  show();
  await chart();
  const tops = marks("chart-label").map((l) => parseFloat(l.style.top));
  expect(tops[1]! - tops[0]!).toBe(28);
  expect(tops[2]! - tops[1]!).toBe(28);
  for (const l of marks("chart-label")) expect(parseFloat(l.style.width)).toBeLessThanOrEqual(120);
  const user = userEvent.setup();
  await user.tab();
  await user.keyboard("{Home}{ArrowDown}");
  expect(readout()).toBe("Paid: 4,210");
  await user.keyboard("{ArrowUp}");
  expect(readout()).toBe("Draft: 90");
});

test("on a narrow widget, dates stand and their labels thin out, none over the next", async () => {
  box = { width: 300, height: 200 };
  const days = Array.from({ length: 60 }, (_, i) => ({ key: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10), value: "1" }));
  fake.rows.summary.mockResolvedValue(summary(days));
  for (const showAs of ["bars", "line"] as const) {
    show({ groupBy: by("f_due"), showAs });
    await chart();
    const shown = marks("chart-label");
    expect(shown.length).toBeLessThan(8);
    expect([shown[0]!.textContent, shown.at(-1)!.textContent]).toEqual(["Jan 1", "Mar 1"]);
    // None over the next, none out of the box.
    shown.forEach((l, i) => {
      const end = parseFloat(l.style.left) + parseFloat(l.style.width);
      expect(end).toBeLessThanOrEqual(i + 1 < shown.length ? parseFloat(shown[i + 1]!.style.left) : 300);
    });
    cleanup();
  }
});

test("in French", async () => {
  fake.rows.summary.mockResolvedValue(months);
  show({ groupBy: by("f_due", "month") }, "fr");
  expect((await chart()).getAttribute("aria-label")!.replace(/\s/g, " ")).toBe(
    "Graphique en barres : Somme de Amount par Due, par mois. 13 groupes. Plus grand : févr. 2026, 40. Plus petit : mars 2026, 0.",
  );
  expect(readout()).toBe("févr. 2026 : 40");
  expect(screen.getByRole("switch", { name: "Afficher en tableau" })).toBeTruthy();
});

test("loading holds the chart's box, and says so after 3 seconds", async () => {
  vi.useFakeTimers();
  fake.rows.summary.mockReturnValue(new Promise(() => {}));
  show();
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(screen.getByText("Loading…").getAttribute("aria-busy")).toBe("true");
  expect(screen.queryByText("Still working it out…")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(3000));
  expect(screen.getByText("Still working it out…")).toBeTruthy();
});

test("no rows, a refusal, a failure and what was deleted each say so", async () => {
  fake.rows.summary.mockResolvedValue(summary([]));
  show();
  await screen.findByText("No rows yet.");
  cleanup();
  show({ filters: [{ fieldId: "f_name", op: "is", value: "x" }] });
  await screen.findByText("No rows match these filters.");
  expect(screen.queryByRole("switch")).toBeNull();
  cleanup();
  fake.rows.summary.mockRejectedValue(refused("BAD_REQUEST", "Too many rows to total here."));
  show();
  await screen.findByText("Too many rows to total here.");
  expect(screen.getByRole("link", { name: "Open in Data" })).toBeTruthy();
  cleanup();
  fake.rows.summary.mockRejectedValue(new Error("secret"));
  show();
  await screen.findByText("Could not work out the figure. Try again.");
  cleanup();
  show({ groupBy: by("f_gone") });
  await screen.findByText("The field this chart groups by was deleted. Choose another in its settings, in Edit mode.");
  cleanup();
  show({ measure: { op: "sum", fieldId: "f_gone" } });
  await screen.findByText("The field this widget totals was deleted. Choose another in its settings, in Edit mode.");
});

test("a refresh that fails keeps the chart, with a quiet line", async () => {
  fake.rows.summary.mockResolvedValueOnce(statuses).mockRejectedValue(new Error("down"));
  const client = show();
  await chart();
  await act(() => client.invalidateQueries());
  await screen.findByText("Could not refresh. Showing the last figure.");
  expect(marks("chart-bar")).toHaveLength(3);
});

test("many categories lie down on a wide widget too, where their names have no room side by side", async () => {
  fake.rows.summary.mockResolvedValue(summary(Array.from({ length: 200 }, (_, i) => ({ key: `c_${i}`, label: `Choice ${i}`, value: "1" }))));
  show();
  await chart();
  expect(marks("chart-label")).toHaveLength(200);
  expect(parseFloat(marks("chart-label")[1]!.style.top) - parseFloat(marks("chart-label")[0]!.style.top)).toBe(28);
  await userEvent.setup().tab();
  const scrolled = vi.spyOn(Element.prototype, "scrollTo");
  await userEvent.setup().keyboard("{End}");
  // The row reached comes into view.
  expect(scrolled).toHaveBeenCalledWith({ top: 199 * 28 - 120 });
});

test("under dates, the empty group's name is at its own bar", async () => {
  // No month without rows: every name has room.
  fake.rows.summary.mockResolvedValue(
    summary([
      { key: "2026-01-01", value: "10" },
      { key: "2026-02-01", value: "40" },
      { key: "2026-03-01", value: "20" },
      { key: null, value: "5" },
    ]),
  );
  show({ groupBy: by("f_due", "month") });
  await chart();
  expect(labels()).toEqual(["Jan 2026", "Feb 2026", "Mar 2026", "(empty)"]);
  const bar =
    Number(
      marks("chart-bar")
        .at(-1)!
        .getAttribute("d")!
        .match(/^M([\d.]+)/)![1],
    ) + 12;
  const label = marks("chart-label").at(-1)!.style;
  expect(parseFloat(label.left) + parseFloat(label.width) / 2).toBeCloseTo(bar);
});

test("a grouping field retyped while the page is open never draws the old groups as dates, whichever read comes first", async () => {
  const retyped = (type: "single-select" | "date") => ({
    ...table,
    fields: [...table.fields.filter((f) => f.id !== "f_status"), field("f_status", "Status", type)],
  });
  const days = summary([
    { key: "2026-01-01", value: "10" },
    { key: "2026-01-02", value: "40" },
  ]);
  // The fields first: the chart waits for its groups.
  fake.rows.summary.mockResolvedValue(statuses);
  const client = show({ showAs: "line" });
  await chart();
  let answer!: (value: typeof days) => void;
  fake.tables.get.mockResolvedValue(retyped("date"));
  fake.rows.summary.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  act(() => void client.invalidateQueries());
  await screen.findByText("Loading…");
  expect(screen.queryByRole("slider")).toBeNull();
  await act(async () => answer(days));
  expect((await chart()).getAttribute("aria-label")).toContain("Line chart: Sum of Amount by Status, per day, from Jan 1, 2026 to Jan 2, 2026.");

  // Back to a single select, the fields last: names that aren't dates, then none that are.
  let fields!: (value: ReturnType<typeof retyped>) => void;
  fake.rows.summary.mockResolvedValue(statuses);
  fake.tables.get.mockReturnValue(new Promise((resolve) => (fields = resolve)));
  act(() => void client.invalidateQueries());
  await screen.findByText("Loading…");
  await act(async () => fields(retyped("single-select")));
  expect((await chart()).getAttribute("aria-label")).toContain("Bar chart: Sum of Amount by Status. 3 groups.");
  // The groups last: days stand as names for a moment.
  fake.rows.summary.mockResolvedValue(days);
  await act(() => client.invalidateQueries());
  expect((await chart()).getAttribute("aria-label")).toContain("Bar chart");
});

test("groups that never came for a retyped field say why, with the way to ask again", async () => {
  fake.rows.summary.mockResolvedValueOnce(statuses).mockRejectedValue(new Error("down"));
  const client = show();
  await chart();
  fake.tables.get.mockResolvedValue({ ...table, fields: [field("f_amount", "Amount", "number"), field("f_status", "Status", "date")] });
  await act(() => client.invalidateQueries());
  await screen.findByText("Could not work out the figure. Try again.");
  expect(screen.queryByText("Loading…")).toBeNull();
  fake.rows.summary.mockResolvedValue(summary([{ key: "2026-01-01", value: "10" }]));
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await chart();
});

test("a refresh the server refuses says why under the chart, and a first read that failed can be asked again", async () => {
  const words = "“Amount” doesn't hold numbers.";
  fake.rows.summary.mockResolvedValueOnce(statuses).mockRejectedValue(refused("BAD_REQUEST", words));
  const client = show();
  await chart();
  await act(() => client.invalidateQueries());
  await screen.findByText(words);
  expect(marks("chart-bar")).toHaveLength(3);
  cleanup();
  fake.rows.summary.mockReset();
  fake.rows.summary.mockRejectedValueOnce(new Error("down")).mockResolvedValue(statuses);
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await chart();
});

test("a table that could not be read says so instead of loading for ever", async () => {
  fake.tables.get.mockRejectedValue(new Error("secret"));
  fake.rows.summary.mockResolvedValue(statuses);
  show();
  await screen.findByText("Could not load this table.");
  expect(screen.queryByText("Loading…")).toBeNull();
});

test("Tab into a chart that scrolls brings the group being read into view", async () => {
  fake.rows.summary.mockResolvedValue(summary(Array.from({ length: 200 }, (_, i) => ({ key: `c_${i}`, label: `Choice ${i}`, value: i === 150 ? "9" : "1" }))));
  show();
  await chart();
  const scrolled = vi.spyOn(Element.prototype, "scrollTo");
  await userEvent.setup().tab();
  expect(readout()).toBe("Choice 150: 9");
  expect(scrolled).toHaveBeenCalledWith({ top: 150 * 28 - 120 });
});

test("the mouse leaving the chart gives back the group the keys reached", async () => {
  fake.rows.summary.mockResolvedValue(statuses);
  show();
  await chart();
  const user = userEvent.setup();
  await user.tab();
  await user.keyboard("{Home}");
  point("pointermove", 630, "mouse");
  expect(readout()).toBe("(empty): 300");
  fireEvent.pointerLeave(marks("chart-plot")[0]!);
  expect(readout()).toBe("Draft: 90");
  // A key pressed over the mouse's group goes on from it.
  point("pointermove", 630, "mouse");
  await user.keyboard("{ArrowLeft}");
  expect(readout()).toBe("Paid: 4,210");
});

test("points that cluster on the calendar don't cover the line, however far the last one is", async () => {
  const days = [...Array.from({ length: 8 }, (_, i) => `2026-01-0${i + 1}`), "2026-12-31"];
  fake.rows.summary.mockResolvedValue(summary(days.map((key) => ({ key, value: "1" }))));
  show({ groupBy: by("f_due"), showAs: "line" });
  await chart();
  // Only the one being read.
  expect(marks("chart-point")).toHaveLength(1);
});
