// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, configure, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake, idleStream } = await import("../../test/fake-api.ts");
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, params, search }: { children?: React.ReactNode; params: { tableId: string }; search?: { q?: string } }) => (
    <a href={`/data/${params.tableId}${search?.q ? `?q=${search.q}` : ""}`}>{children}</a>
  ),
}));
const { REOPEN_MS } = await import("../../lib/table-watch.ts");
const { NumberWidget } = await import("./NumberWidget.tsx");

configure({ asyncUtilTimeout: 20_000 });

type Props = Parameters<typeof NumberWidget>[0]["widget"];
const field = (id: string, name: string, type: "text" | "number") => ({ id, tableId: "tbl_1", name, type, choices: [], position: 0, referencesTableId: null });
const table = {
  id: "tbl_1",
  name: "Invoices",
  primitive: false,
  parent: null,
  managersOnly: false,
  fields: [field("f_name", "Client", "text"), field("f_amount", "Amount", "number")],
};
const sum = { op: "sum" as const, fieldId: "f_amount" };
const filters = [{ fieldId: "f_name", op: "is" as const, value: "Acme" }];
const refused = (code: string, message = "no", key = "") => Object.assign(new Error(message), { code, data: { key } });

beforeEach(() => {
  fake.tables.get.mockResolvedValue(table);
  fake.rows.stream.mockImplementation(idleStream);
});
afterEach(async () => {
  // The tab's one stream closes with its last widget: each test opens its own.
  vi.useFakeTimers();
  cleanup();
  await vi.advanceTimersByTimeAsync(REOPEN_MS);
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

function show(config: Partial<Props["config"]> = {}, language: "en" | "fr" = "en", tableId = "tbl_1") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const at = { x: 0, y: 0, w: 4, h: 4 };
  const widget: Props = {
    id: "w1",
    pageId: "p",
    type: "number",
    title: "Open invoices",
    tableId,
    config: { filters: [], measure: sum, ...config },
    layout: { lg: at, md: at, sm: at },
  };
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={client}>
        <NumberWidget widget={widget} editing={false} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return client;
}
test("a widget over a table its reader may not open says so, and reads nothing of it", async () => {
  const { HIDDEN_TABLE } = await import("@dispand/domain/data/fields");
  show({ filters: [], measure: { op: "count" } }, "en", HIDDEN_TABLE);
  await screen.findByText("This page uses a table only managers can open.");
  expect(fake.tables.get).not.toHaveBeenCalled();
  expect(fake.rows.summary).not.toHaveBeenCalled();
});

const body = () => screen.getByRole("region", { name: "Open invoices" }).textContent.replace(/\s/g, " ");
const busy = () => document.querySelector("[aria-busy=true]");

test("the figure over the rows its filters keep, exact, with what it measures, over how many rows, and the way to them", async () => {
  // Digits a JavaScript number would lose.
  fake.rows.summary.mockResolvedValue({ value: "12345678901234567890.55", decimals: 2, rows: 1200 });
  show({ filters });
  await screen.findByText("12,345,678,901,234,567,890.55");
  expect(fake.rows.summary.mock.calls[0]![0]).toEqual({ tableId: "tbl_1", query: { filters }, measure: sum });
  await screen.findByText("Sum of Amount");
  expect(screen.getByText("of 1,200 rows")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Open invoices" })).toBeTruthy();
  const link = screen.getByRole("link", { name: "Open in Data" });
  expect(link.getAttribute("href")).toBe(`/data/tbl_1?q=${JSON.stringify({ filters, sort: [] })}`);
  // Nothing to press while the page is only read, and nothing said aloud.
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(busy()).toBeNull();
});

test("in French, and an average with two more decimals than the values", async () => {
  fake.rows.summary.mockResolvedValue({ value: "1540.1666666667", decimals: 1, rows: 1 });
  show({ measure: { op: "average", fieldId: "f_amount" } }, "fr");
  await screen.findByText("Moyenne de Amount");
  await screen.findByText("sur 1 ligne");
  expect(body()).toContain("1 540,167");
});

test("a count is its own number of rows, and 0 for none", async () => {
  fake.rows.summary.mockResolvedValue({ value: "12", decimals: 0, rows: 12 });
  show({ measure: { op: "count" } });
  await screen.findByText("12");
  expect(body()).toBe("Open invoices12RowsOpen in Data");
  cleanup();
  fake.rows.summary.mockResolvedValue({ value: "0", decimals: 0, rows: 0 });
  show({ measure: { op: "count" }, filters });
  await screen.findByText("0");
  expect(screen.queryByText("No rows match these filters.")).toBeNull();
});

test("a dash when there is no number, with why", async () => {
  fake.rows.summary.mockResolvedValue({ value: null, decimals: 0, rows: 3 });
  show({ measure: { op: "max", fieldId: "f_amount" } });
  await screen.findByText("Largest value of Amount");
  await screen.findByText("No value");
  expect(screen.getByText("—")).toBeTruthy();
  expect(screen.getByText("of 3 rows")).toBeTruthy();
  cleanup();
  fake.rows.summary.mockResolvedValue({ value: null, decimals: 0, rows: 0 });
  show({ filters });
  await screen.findByText("No rows match these filters.");
  expect(screen.getByText("—")).toBeTruthy();
  expect(screen.queryByText(/^of /)).toBeNull();
  expect(screen.queryByText("No value")).toBeNull();
  cleanup();
  // Without a filter, none is to blame.
  show();
  await screen.findByText("No rows yet.");
});

/** Runs what is due within `ms`, on fake timers. */
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

test("loading shows what is worked out, and says so after 3 seconds", async () => {
  vi.useFakeTimers();
  let answer!: (value: { value: string; decimals: number; rows: number }) => void;
  fake.rows.summary.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  show();
  await tick(100);
  expect(busy()!.textContent).toBe("…");
  expect(screen.getByText("Sum of Amount")).toBeTruthy();
  await tick(2800);
  expect(screen.queryByText("Still working it out…")).toBeNull();
  await tick(200);
  expect(screen.getByText("Still working it out…")).toBeTruthy();
  answer({ value: "5", decimals: 0, rows: 1 });
  await tick(0);
  expect(screen.queryByText("Still working it out…")).toBeNull();
  expect(busy()).toBeNull();
  expect(screen.getByText("5")).toBeTruthy();
});

test("too slow shows the server's words and the way to the rows", async () => {
  const words = "Too many rows to total here. Filter the table to total fewer rows.";
  fake.rows.summary.mockRejectedValue(refused("BAD_REQUEST", words, "data.summary.tooSlow"));
  show();
  await screen.findByText(words);
  expect(screen.getByRole("link", { name: "Open in Data" })).toBeTruthy();
  expect(screen.queryByText("—")).toBeNull();
});

test("a failure says so without the error's words, and is asked again when the tab is shown", async () => {
  fake.rows.summary.mockRejectedValueOnce(new Error("secret detail")).mockResolvedValue({ value: "7", decimals: 0, rows: 1 });
  show();
  await screen.findByText("Could not work out the figure. Try again.");
  expect(screen.queryByText(/secret/)).toBeNull();
  act(() => void window.dispatchEvent(new Event("visibilitychange")));
  await screen.findByText("7");
  expect(screen.queryByText("Could not work out the figure. Try again.")).toBeNull();
});

test("a failure is asked again with its button, while the tab stays visible", async () => {
  fake.rows.summary.mockRejectedValueOnce(new Error("down")).mockResolvedValue({ value: "7", decimals: 0, rows: 1 });
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await screen.findByText("7");
  expect(screen.queryByRole("button")).toBeNull();
  cleanup();
  fake.rows.summary.mockRejectedValue(new Error("down"));
  show({}, "fr");
  await screen.findByRole("button", { name: "Réessayer" });
});

test("a refresh the server refuses says why under the last figure", async () => {
  const words = "“Amount” doesn't hold numbers.";
  fake.rows.summary.mockResolvedValueOnce({ value: "5", decimals: 0, rows: 1 }).mockRejectedValue(refused("BAD_REQUEST", words, "data.summary.notNumber"));
  const client = show();
  await screen.findByText("5");
  await act(() => client.invalidateQueries());
  await screen.findByText(words);
  expect(screen.getByText("5")).toBeTruthy();
  expect(screen.queryByText("Could not refresh. Showing the last figure.")).toBeNull();
});

test("a refresh that fails, or going offline, keeps the last figure with a quiet line", async () => {
  fake.rows.summary.mockResolvedValueOnce({ value: "5", decimals: 0, rows: 1 }).mockRejectedValue(new Error("down"));
  const client = show();
  await screen.findByText("5");
  await act(() => client.invalidateQueries());
  await screen.findByText("Could not refresh. Showing the last figure.");
  expect(screen.getByText("5")).toBeTruthy();
  act(() => onlineManager.setOnline(false));
  await screen.findByText("You're offline. This figure may be out of date.");
  expect(screen.getByText("5")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a deleted table, measured field or filtered field each say what to do", async () => {
  fake.rows.summary.mockRejectedValue(refused("NOT_FOUND"));
  fake.tables.get.mockRejectedValue(refused("NOT_FOUND"));
  show();
  await screen.findByText("This table no longer exists.");
  expect(screen.queryByRole("link")).toBeNull();
  cleanup();
  fake.tables.get.mockResolvedValue(table);
  fake.rows.summary.mockRejectedValue(refused("BAD_REQUEST"));
  show({ measure: { op: "sum", fieldId: "f_gone" } });
  await screen.findByText("The field this widget totals was deleted. Choose another in its settings, in Edit mode.");
  cleanup();
  show({ filters: [{ fieldId: "f_gone", op: "empty" }] });
  await screen.findByText("A filter of this widget uses a field that was deleted. Remove it in its settings, in Edit mode.");
});

test("a field that holds no numbers any more shows the server's words", async () => {
  fake.tables.get.mockResolvedValue({ ...table, fields: [field("f_amount", "Amount", "text")] });
  fake.rows.summary.mockRejectedValue(refused("BAD_REQUEST", "“Amount” doesn't hold numbers.", "data.summary.notNumber"));
  show();
  await screen.findByText("“Amount” doesn't hold numbers.");
});

test("changes from elsewhere refresh it at most once every 10 seconds, and never while the tab is hidden", async () => {
  vi.useFakeTimers();
  let change!: () => void;
  fake.rows.stream.mockImplementation(async (_input, options) =>
    (async function* () {
      while (!options!.signal!.aborted) {
        await new Promise<void>((resolve) => (change = resolve));
        yield { type: "rows" as const, tableId: "tbl_1", rowIds: ["row_1"] };
      }
    })(),
  );
  fake.rows.summary.mockResolvedValue({ value: "5", decimals: 0, rows: 1 });
  show();
  // Its first read, and one as the stream opens.
  await tick(1000);
  fake.rows.summary.mockClear();
  fake.rows.summary.mockResolvedValue({ value: "6", decimals: 0, rows: 2 });
  for (let ms = 0; ms < 20_000; ms += 500) {
    change();
    await tick(500);
  }
  expect(fake.rows.summary).toHaveBeenCalledTimes(2);
  expect(screen.getByText("6")).toBeTruthy();
  await tick(20_000);
  fake.rows.summary.mockClear();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  change();
  await tick(20_000);
  expect(fake.rows.summary).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  await tick(1000);
  expect(fake.rows.summary).toHaveBeenCalledTimes(1);
});

test("a long figure gets smaller with its box instead of wrapping", async () => {
  fake.rows.summary.mockResolvedValue({ value: "123456789012345.67", decimals: 2, rows: 1 });
  show();
  const figure = await screen.findByText("123,456,789,012,345.67");
  expect(figure.className).toContain("whitespace-nowrap");
  // In shares of the box's width (cqi), by its number of characters.
  expect(figure.style.fontSize).toBe("min(2.75rem, 7cqi)");
});
