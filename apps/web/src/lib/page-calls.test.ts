// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { CALLS_A_MINUTE, CLICK_CHANGES, CLICK_WINDOW, clickedOnly, exampleCalls, limitedCalls } from "./page-calls.ts";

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
  expect(await ask({ name: "jobs_stop", arguments: { runId: "run_1" } })).toEqual({ id: "run_1" });
  expect(await ask({ name: "triggers_switch", arguments: { triggerId: "trg_1", enabled: false } })).toEqual({ id: "trg_1" });
  // Its list is a read, with the power that switches: it needs its example.
  await expect(ask({ name: "triggers_status" })).rejects.toThrow("The examples hold no triggers_status for all");
  await expect(ask({ name: "rows_udpate", arguments: { id: "row_1", values } })).rejects.toThrow("no call named rows_udpate");
  await expect(exampleCalls("<p>Stock</p>")({ name: "tables_list" })).rejects.toThrow("The examples hold no tables_list for all");
});

test("a page stops a Job only on its person's click in it, not on the app's own, and at most a few times a click", () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  let active = false;
  let ownInput = 0;
  const gate = clickedOnly(
    () => active,
    () => ownInput,
    { click: "Click", wait: "Wait" },
  );
  const stop = { name: "jobs_stop", arguments: { runId: "run_1" } };
  // Reads and table changes keep their rule: any time, as approved.
  expect(() => gate({ name: "jobs_list" })).not.toThrow();
  expect(() => gate({ name: "rows_update" })).not.toThrow();
  expect(() => gate({ name: "triggers_status" })).not.toThrow();
  expect(() => gate({ name: "triggers_switch" })).toThrow("Click");
  // No click: in a timer, on load.
  expect(() => gate(stop)).toThrow("Click");
  // The app's own click (its pin, its bar) a moment ago activates the window too: refused until it is old.
  active = true;
  ownInput = Date.now() - 1_000;
  expect(() => gate(stop)).toThrow("Wait");
  vi.setSystemTime(ownInput + CLICK_WINDOW);
  for (let n = 0; n < CLICK_CHANGES; n++) expect(() => gate(stop)).not.toThrow();
  expect(() => gate(stop)).toThrow("Wait");
  vi.setSystemTime(Date.now() + CLICK_WINDOW + 1);
  expect(() => gate(stop)).not.toThrow();
  // An invitation is its click's only change: not after another, and nothing after it (a removal, another invitation).
  const invite = { name: "people_invite", arguments: { email: "a@example.com" } };
  expect(() => gate(invite)).toThrow("Wait");
  vi.setSystemTime(Date.now() + CLICK_WINDOW + 1);
  expect(() => gate(invite)).not.toThrow();
  expect(() => gate(invite)).toThrow("Wait");
  expect(() => gate({ name: "people_remove" })).toThrow("Wait");
  vi.setSystemTime(Date.now() + CLICK_WINDOW + 1);
  expect(() => gate(invite)).not.toThrow();
  // A removal too, which withdraws the invitation of whoever it removes.
  vi.setSystemTime(Date.now() + CLICK_WINDOW + 1);
  expect(() => gate({ name: "people_remove" })).not.toThrow();
  expect(() => gate({ name: "people_remove" })).toThrow("Wait");
  // An install or an update too, whose fetch its marketplace's host sees.
  vi.setSystemTime(Date.now() + CLICK_WINDOW + 1);
  expect(() => gate({ name: "plugin_add" })).not.toThrow();
  expect(() => gate({ name: "plugins_update" })).toThrow("Wait");
});
