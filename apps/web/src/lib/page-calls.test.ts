// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { CALLS_A_MINUTE, exampleCalls, limitedCalls } from "./page-calls.ts";

afterEach(() => vi.useRealTimers());

test("a page that asks too much waits a minute, and its reader is told", async () => {
  vi.useFakeTimers();
  const run = vi.fn(async () => ({ at: new Date(0) }));
  const told = vi.fn();
  const calls = limitedCalls(run, "Too much", told);
  for (let n = 0; n < CALLS_A_MINUTE; n++) expect(await calls({ name: "rows_list" })).toEqual({ at: "1970-01-01T00:00:00.000Z" });
  expect(told).toHaveBeenLastCalledWith(false);
  await expect(calls({ name: "rows_list" })).rejects.toThrow("Too much");
  expect(told).toHaveBeenLastCalledWith(true);
  expect(run).toHaveBeenCalledTimes(CALLS_A_MINUTE);
  vi.advanceTimersByTime(60_000);
  await calls({ name: "rows_list" });
  expect(told).toHaveBeenLastCalledWith(false);
});

test("before its approval a page gets the examples its code holds, and says which one is missing", async () => {
  const rows = { rows: [{ id: "row_1" }], total: 1 };
  const examples = JSON.stringify({ rows_list: { table_1: rows }, tables_list: { all: [] } });
  const ask = exampleCalls(`<p>Stock</p><script type="application/json" id="examples">${examples}</script>`);
  expect(await ask({ name: "rows_list", arguments: { tableId: "table_1", limit: 5 } })).toEqual(rows);
  expect(await ask({ name: "tables_list" })).toEqual([]);
  await expect(ask({ name: "rows_list", arguments: { tableId: "table_2" } })).rejects.toThrow("The examples hold no rows_list for table_2");
  // A change needs no example: it answers an id, as the real one does, and changes nothing.
  const values = { field_1: "Blue chair" };
  expect(await ask({ name: "rows_create", arguments: { tableId: "table_1", values } })).toEqual({ id: "example" });
  expect(await ask({ name: "rows_update", arguments: { id: "row_1", values } })).toEqual({ id: "row_1" });
  expect(await ask({ name: "rows_delete", arguments: { ids: ["row_1"] } })).toEqual({});
  await expect(ask({ name: "rows_udpate", arguments: { id: "row_1", values } })).rejects.toThrow("no call named rows_udpate");
  await expect(exampleCalls("<p>Stock</p>")({ name: "tables_list" })).rejects.toThrow("The examples hold no tables_list for all");
});
