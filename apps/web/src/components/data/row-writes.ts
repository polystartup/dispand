import type { Cell } from "@dispand/domain/data/fields";
import type { InfiniteData, MutationFunctionContext, QueryClient } from "@tanstack/react-query";
import type { api } from "../../lib/api.ts";
import { orpc } from "../../lib/api.ts";

// A table's row writes and the grid's cached pages.
//
// The queue: TanStack Query runs the mutations of one scope one after the other, so every write
// (grid edits, new and deleted rows, the row detail's saves and file changes, and the detail's
// first read) reaches the server in the order it was made.
//
// The cache: no write re-asks the list. Each one patches only its own cell in the cached pages,
// so rows never reorder under the grid's cursor and a keyboard edit can't land on another row.

//
// The totals under the grid are read again as soon as a write ends, a failed one included: it may have been applied.

/** The queue alone, for a read that waits for the writes made before it. */
export const rowQueue = (tableId: string) => ({ scope: { id: `rows:${tableId}` } });

export const summaryKey = (tableId: string) => orpc.rows.summary.key({ input: { tableId } });

export const rowWrites = (tableId: string) => ({
  ...rowQueue(tableId),
  onSettled: (_data: unknown, _error: Error | null, _input: unknown, _result: unknown, { client }: MutationFunctionContext) =>
    // Not awaited: the queue's next write doesn't wait for a total.
    void client.invalidateQueries({ queryKey: summaryKey(tableId) }),
});

type Page = Awaited<ReturnType<typeof api.rows.list>>;
export type ListRow = Page["rows"][number];
export type Pages = InfiniteData<Page, number>;

/** Applies `change` to the rows of every cached page of the table, `totalBy` to its total, and adds `files` to its files. */
export function patchListRows(
  queryClient: QueryClient,
  tableId: string,
  change: (rows: ListRow[], last: boolean) => ListRow[],
  totalBy = 0,
  files: Page["attachments"] = {},
) {
  queryClient.setQueriesData<Pages>({ queryKey: orpc.rows.list.key({ input: { tableId } }) }, (data) =>
    data?.pages
      ? {
          ...data,
          pages: data.pages.map((p, i) => ({
            ...p,
            rows: change(p.rows, i === data.pages.length - 1),
            total: p.total + totalBy,
            attachments: { ...p.attachments, ...files },
          })),
        }
      : data,
  );
}

/** Sets one cell of a cached row (the row's other cells stay), unless `unless` says the cell already moved on. */
export function setListCell(
  queryClient: QueryClient,
  tableId: string,
  rowId: string,
  fieldId: string,
  value: Cell,
  unless?: (current: Cell | undefined) => boolean,
) {
  patchListRows(queryClient, tableId, (list) =>
    list.map((r) => (r.id === rowId && !unless?.(r.values[fieldId]) ? { ...r, values: { ...r.values, [fieldId]: value } } : r)),
  );
}

export const sameCell = (a: Cell | undefined, b: Cell) => JSON.stringify(a ?? null) === JSON.stringify(b);

/** A cell as the cached pages hold it (null when the row isn't loaded). */
export function listCell(queryClient: QueryClient, tableId: string, rowId: string, fieldId: string): Cell {
  for (const [, data] of queryClient.getQueriesData<Pages>({ queryKey: orpc.rows.list.key({ input: { tableId } }) })) {
    const row = data?.pages?.flatMap((p) => p.rows).find((r) => r.id === rowId);
    if (row) return row.values[fieldId] ?? null;
  }
  return null;
}
