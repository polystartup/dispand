import { HIDDEN_TABLE } from "@dispand/domain/data/fields";
import { useEffect, useRef } from "react";
import { api } from "./api.ts";
import { isNotFound } from "./refusal.ts";

/** `rows.stream` takes this many tables; the others are polled. */
export const MAX_STREAM_TABLES = 20;
export const POLL_MS = 10_000;
/** A burst of changes calls `onChange` once, this long after the last. */
export const DEBOUNCE_MS = 300;
/** The stream is re-opened this long after the watched tables change, so several widgets mounting together open one. */
export const REOPEN_MS = 300;
const BACKOFF_MS = { first: 1000, max: 30_000 };

type Listener = { tableId: string; fire: (refused?: true) => void };

/** One stream per tab, over the tables every mounted widget and grid watches. */
const listeners = new Set<Listener>();
let open: { ids: string[]; stop: AbortController } | null = null;
let reopenTimer: ReturnType<typeof setTimeout> | undefined;
let pollTimer: ReturnType<typeof setInterval> | undefined;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });

const fireTable = (tableId: string, refused?: true) => {
  for (const l of listeners) if (l.tableId === tableId) l.fire(refused);
};

function start(ids: string[]) {
  const stop = new AbortController();
  const { signal } = stop;
  void (async () => {
    let dropped = false;
    let refusedHandled = false;
    for (let attempt = 0; !signal.aborted; attempt++) {
      try {
        const events = await api.rows.stream({ tableIds: ids }, { signal });
        // Changes made while the stream was down are unknown: read everything again.
        if (dropped) ids.forEach((id) => fireTable(id));
        dropped = false;
        refusedHandled = false;
        for await (const event of events) {
          attempt = -1;
          fireTable(event.tableId);
        }
      } catch (err) {
        // Offline, the server restarted, or a table is gone: retried below like a clean close.
        // One the person may no longer open is refused at every try: read again now, once, so its rows leave the screen.
        if (!refusedHandled && isNotFound(err)) {
          refusedHandled = true;
          ids.forEach((id) => fireTable(id, true));
        }
      }
      dropped = true;
      await sleep(Math.min(BACKOFF_MS.first * 2 ** Math.max(attempt, 0), BACKOFF_MS.max), signal);
    }
  })();
  return { ids, stop };
}

function reopen() {
  const ids = [...new Set([...listeners].map((l) => l.tableId))];
  const streamed = ids.slice(0, MAX_STREAM_TABLES);
  if (!open || open.ids.length !== streamed.length || !streamed.every((id) => open!.ids.includes(id))) {
    open?.stop.abort();
    const before = new Set(open?.ids);
    open = streamed.length > 0 ? start(streamed) : null;
    // What changed between a widget's first read and this stream opening is missed: read it again.
    streamed.filter((id) => !before.has(id)).forEach((id) => fireTable(id));
  }
  clearInterval(pollTimer);
  pollTimer = undefined;
  if (ids.length > streamed.length) {
    const polled = new Set(ids.slice(MAX_STREAM_TABLES));
    pollTimer = setInterval(() => polled.forEach((id) => fireTable(id)), POLL_MS);
  }
}

/**
 * Calls `onChange` (debounced) when rows or the schema of the table change. Every widget and the
 * Data grid share one `rows.stream` per tab, over the union of the tables they watch. `refused`: one of them can't be
 * opened any more, maybe this one. `HIDDEN_TABLE` is not watched: it would refuse the stream for all the others.
 * `every` (a summary, dear to read): at most one call in that many milliseconds, however many
 * changes come, and none while the tab is hidden, which catches up once when it is shown.
 */
export function useTableWatch(tableId: string, onChange: (refused?: true) => void, { every }: { every?: number } = {}): void {
  const latest = useRef(onChange);
  useEffect(() => {
    latest.current = onChange;
  });
  useEffect(() => {
    if (tableId === HIDDEN_TABLE) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = -Infinity;
    let missed = false;
    const spaced = (interval: number) => {
      // Never put off by the next change: constant ones would hold it back for good.
      timer ??= setTimeout(
        () => {
          timer = undefined;
          if (document.hidden) return void (missed = true);
          last = performance.now();
          latest.current();
        },
        Math.max(DEBOUNCE_MS, last + interval - performance.now()),
      );
    };
    const listener: Listener = {
      tableId,
      fire: (refused) => {
        // A refusal is told at once: the screen closes what it may no longer show.
        if (every !== undefined && !refused) return spaced(every);
        clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          latest.current(refused);
        }, DEBOUNCE_MS);
      },
    };
    const shown = () => {
      if (document.hidden || !missed) return;
      missed = false;
      listener.fire();
    };
    document.addEventListener("visibilitychange", shown);
    listeners.add(listener);
    clearTimeout(reopenTimer);
    reopenTimer = setTimeout(reopen, REOPEN_MS);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", shown);
      listeners.delete(listener);
      clearTimeout(reopenTimer);
      reopenTimer = setTimeout(reopen, REOPEN_MS);
    };
  }, [tableId, every]);
}
