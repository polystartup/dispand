import { type Cell, cellText, type FieldSchema } from "@dispand/domain/data/fields";
import type { RowQuery } from "@dispand/domain/data/query";
import { matchQuery, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ColumnDef, flexRender, type RowSelectionState, rowSelectionFeature, tableFeatures, useTable } from "@tanstack/react-table";
import { Download, Maximize2, Plus, Trash2 } from "lucide-react";
import { type KeyboardEvent, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { api, orpc } from "../../lib/api.ts";
import { toCsv } from "../../lib/csv.ts";
import { type GridKey, type GridPos, nextCell } from "../../lib/grid-keys.ts";
import { useTableWatch } from "../../lib/table-watch.ts";
import { AttachmentCell } from "./AttachmentCell.tsx";
import { CellEditor, type CommitMove } from "./CellEditor.tsx";
import { CellView, isHiddenLink } from "./CellView.tsx";
import { FieldMenu } from "./FieldMenu.tsx";
import { ImportButton } from "./ImportDialog.tsx";
import { FIELD_TYPE_UI, useFieldTypeLabel } from "./field-types.ts";
import { focusOnMount } from "../settings/parts.tsx";
import { NewFieldPopover } from "./NewFieldPopover.tsx";
import { NewRowDialog } from "./NewRowDialog.tsx";
import { patchListRows, rowWrites, setListCell } from "./row-writes.ts";
import { focusTotal, TotalRow, TotalsNotice } from "./TotalCell.tsx";
import { useTotals } from "./use-totals.ts";
import { ViewBar } from "./ViewBar.tsx";

const PAGE = 100;
/** `rows.delete` takes this many ids. */
const MAX_DELETE = 500;
/** The most rows the list reads past (its offset stops at 100,000), in its largest pages. */
const CSV_PAGE = 500;
const CSV_MAX = 100_500;

type Page = Awaited<ReturnType<typeof api.rows.list>>;
type Row = Page["rows"][number];

const MOVES: ReadonlySet<string> = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Tab", "Home", "End", "PageUp", "PageDown"]);
/** Types whose editor is a text box, so typing a character starts editing with it. */
const TYPED: ReadonlySet<FieldSchema["type"]> = new Set(["text", "long-text", "number", "url", "date"]);
/** The only table feature the grid uses: the server sorts, filters and pages the rows. */
const features = tableFeatures({ rowSelectionFeature });

/** The cell's element, for the grid's `aria-activedescendant`. */
const cellId = (rowId: string, fieldId: string) => `cell-${rowId}-${fieldId}`;

const same = (a: Cell | undefined, b: Cell) => JSON.stringify(a ?? null) === JSON.stringify(b);

/**
 * The table's rows, editable in place. Rows load 100 at a time ("Load more"). A cell edit is
 * shown at once and sent as one `rows.update` of that cell; when it fails the cell goes back and
 * the reason shows above the grid.
 */
type Props = {
  tableId: string;
  /** The table's name, for the downloaded file and, for a reader, the label of its scrolling region. */
  name: string;
  /** Who looks: their totals are kept under their id in the browser. */
  personId: string;
  fields: FieldSchema[];
  selectedField?: string;
  onSchemaChanged: () => void;
  /** Sort and filter, from the URL. */
  query: RowQuery;
  onQueryChange: (query: RowQuery) => void;
  onOpenRow: (rowId: string) => void;
  /** The table's required parent field: a new row is created with its parent, picked in its form. */
  requiredParent?: FieldSchema;
  /** A Read-only person: no edit, no new row, no delete, no field menu; a row opens in a read-only view. */
  readOnly?: boolean;
};

/** A row's (or every row's) selection, pressed anywhere in its 44px. */
function SelectBox({ label, checked, onChange }: { label: string; checked: boolean; onChange: (event: unknown) => void }) {
  return (
    <label className="grid size-11 place-items-center">
      <input type="checkbox" aria-label={label} checked={checked} onChange={onChange} className="size-4 accent-[var(--accent)]" />
    </label>
  );
}

/** What names a row in its controls: its first field's value, as the grid shows it (`CellView`). `unknownFile` names a file that is gone. */
function rowName(row: Row, field: FieldSchema | undefined, files: Page["attachments"], references: Page["references"], unknownFile: string) {
  const value = (field && row.values[field.id]) ?? null;
  // A checkbox shows a tick or nothing: no words to name a row with.
  if (!field || value === null || field.type === "checkbox") return "";
  if (Array.isArray(value)) return value.map((id) => files[id]?.name ?? unknownFile).join(", ");
  if (field.type === "long-text") return String(value).split("\n")[0];
  // The label is the whole first field of the row it points to, a long text included.
  if (field.type === "reference") return references[String(value)]?.label.trim().split("\n")[0] || String(value);
  return cellText(field, value);
}

/** A row's checkbox and the button that opens it, both named after the row; a reader gets the button alone. */
function RowControls({
  name,
  selected,
  onSelect,
  onOpen,
  readOnly,
}: Readonly<{ name: string; selected: boolean; onSelect: (event: unknown) => void; onOpen: () => void; readOnly: boolean }>) {
  const { t } = useTranslation("data");
  return (
    <span className="flex items-center gap-1">
      {!readOnly && <SelectBox label={t("grid.select", { name })} checked={selected} onChange={onSelect} />}
      <button
        type="button"
        aria-label={t("grid.open", { name })}
        onClick={onOpen}
        className="grid size-11 place-items-center rounded-md text-muted hover:bg-hover hover:text-fg"
      >
        <Maximize2 size={13} aria-hidden />
      </button>
    </span>
  );
}

/**
 * The tint of the last confirmed edit (`[data-confirmed]` in styles.css), one at a time: a newer
 * confirmation elsewhere takes it over, on purpose. It leaves the active cell's outline clear. Only for the latest edit of its
 * cell, and only if no read of the rows began since it was made, so neither a later edit nor a
 * reread is ever marked as confirmed. `edits` holds each cell's latest edit; every read clears it.
 */
function useConfirmedTint(tableId: string) {
  const queryClient = useQueryClient();
  const edits = useRef(new Map<string, number>());
  const count = useRef(0);
  const [shown, setShown] = useState<{ cell: string; edit: number } | null>(null);
  // Read as each read starts, not after a render: a confirmation can land in between.
  useEffect(
    () =>
      queryClient.getQueryCache().subscribe((event) => {
        if (event.type !== "updated" || event.action.type !== "fetch" || !matchQuery({ queryKey: orpc.rows.list.key({ input: { tableId } }) }, event.query))
          return;
        edits.current.clear();
        setShown(null);
      }),
    [queryClient, tableId],
  );
  return {
    shown,
    /** A new edit of the cell: its number, for `confirmed`. A tint still on the cell goes. */
    edited: (rowId: string, fieldId: string) => {
      const cell = `${rowId}:${fieldId}`;
      const edit = ++count.current;
      edits.current.set(cell, edit);
      setShown((c) => (c?.cell === cell ? null : c));
      return edit;
    },
    confirmed: (rowId: string, fieldId: string, edit: number) => {
      const cell = `${rowId}:${fieldId}`;
      // With reduced motion there is nothing to play: the value shown is the confirmation.
      if (edits.current.get(cell) === edit && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) setShown({ cell, edit });
    },
    ended: () => setShown(null),
  };
}

/** Behind a cell's value, its tint while it shows; a new confirmation of the cell starts it again. */
function ConfirmedTint({ tint, cell }: Readonly<{ tint: ReturnType<typeof useConfirmedTint>; cell: string }>) {
  if (tint.shown?.cell !== cell) return null;
  return <span key={tint.shown.edit} aria-hidden data-confirmed="" className="pointer-events-none absolute inset-0.5" onAnimationEnd={tint.ended} />;
}

/** Whether an open editor holds a value that doesn't fit: the focus goes back to it, so nothing else closes it and loses the text. */
function heldByEditor(grid: HTMLElement | null) {
  const editor = grid?.querySelector<HTMLElement>("[role=gridcell] [aria-invalid=true], [role=rowheader] [aria-invalid=true]");
  editor?.focus();
  return !!editor;
}

type Format = "csv" | "xlsx";

/** Every row the filter and sort show, read again from the server so rows not loaded yet count too, saved as a CSV or Excel file. */
async function download(format: Format, tableId: string, name: string, fields: FieldSchema[], query: RowQuery) {
  const rows: Row[] = [];
  const files: Record<string, string> = {};
  const labels: Record<string, string> = {};
  let total = Infinity;
  while (rows.length < Math.min(total, CSV_MAX)) {
    const page = await api.rows.list({ tableId, query, offset: rows.length, limit: CSV_PAGE });
    total = page.total;
    if (page.rows.length === 0) break;
    rows.push(...page.rows);
    for (const [id, file] of Object.entries(page.attachments)) files[id] = file.name;
    for (const [id, ref] of Object.entries(page.references)) labels[id] = ref.label;
  }
  const names = { files, rows: labels };
  const blob =
    format === "csv"
      ? new Blob([toCsv(fields, rows, names)], { type: "text/csv;charset=utf-8" })
      : await (await import("../../lib/xlsx.ts")).toXlsx(fields, rows, names, name || tableId);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${name || tableId}.${format}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  return { written: rows.length, total };
}

function DownloadButton({
  onMessage,
  ...table
}: {
  tableId: string;
  name: string;
  fields: FieldSchema[];
  query: RowQuery;
  onMessage: (message: string | null) => void;
}) {
  const { t } = useTranslation("data");
  const mutation = useMutation({
    mutationFn: (format: Format) => download(format, table.tableId, table.name, table.fields, table.query),
    onSuccess: ({ written, total }) => onMessage(written < total ? t("grid.downloadCut", { count: written }) : null),
    onError: (err) => onMessage(t("grid.downloadFailed", { message: err.message })),
  });
  // The button is disabled while the file builds, which drops focus on the page: give it back once enabled, unless focus went elsewhere meanwhile.
  const button = useRef<HTMLButtonElement>(null);
  const picked = useRef(false);
  useEffect(() => {
    if (picked.current && !mutation.isPending) {
      picked.current = false;
      if (!document.activeElement || document.activeElement === document.body) button.current?.focus();
    }
  }, [mutation.isPending]);
  const pick = (format: Format) => {
    picked.current = true;
    mutation.mutate(format);
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button ref={button} variant="ghost" size="sm" disabled={mutation.isPending}>
          <Download /> {mutation.isPending ? t("grid.downloading") : t("grid.download")}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem onSelect={() => pick("csv")}>{t("grid.downloadCsv")}</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => pick("xlsx")}>{t("grid.downloadXlsx")}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A column's head: its type, its name, and its menu unless the table is read-only. */
function FieldHeader({
  field,
  fields,
  tableId,
  onChanged,
  onMoveFailed,
  readOnly,
}: {
  field: FieldSchema;
  fields: FieldSchema[];
  tableId: string;
  onChanged: () => void;
  onMoveFailed: (message: string | null) => void;
  readOnly: boolean;
}) {
  const typeLabel = useFieldTypeLabel();
  const { Icon } = FIELD_TYPE_UI[field.type];
  return (
    <div className="flex w-48 items-center gap-1.5">
      <Icon size={14} aria-label={typeLabel(field.type)} className="shrink-0" />
      <span className="truncate text-fg">{field.name}</span>
      <span className="ml-auto" />
      {!readOnly && <FieldMenu field={field} fields={fields} tableId={tableId} onChanged={onChanged} onMoveFailed={onMoveFailed} />}
    </div>
  );
}

/** What stands under the rows: loading, a failed read, or (for a reader, who can't add one) that the table holds none. */
function RowsState({ pending, failed, empty }: { pending: boolean; failed: boolean; empty: boolean }) {
  const { t } = useTranslation(["data", "common"]);
  if (pending) return <p className="px-4 py-3 text-[13px] text-muted">{t("common:loading")}</p>;
  if (failed)
    return (
      <p role="alert" className="px-4 py-3 text-[13px] text-danger">
        {t("grid.loadFailed")}
      </p>
    );
  return empty ? <p className="px-4 py-3 text-[13px] text-muted">{t("grid.empty")}</p> : null;
}

/** The rows loaded so far, page by page, with the files and references their cells name. `busy`: the owner is on a cell. */
function useRows(tableId: string, query: RowQuery, busy: boolean) {
  const rowsQuery = useInfiniteQuery(
    orpc.rows.list.infiniteOptions({
      input: (offset: number) => ({ tableId, query, offset, limit: PAGE }),
      initialPageParam: 0,
      getNextPageParam: (last, all) => {
        const loaded = all.reduce((n, p) => n + p.rows.length, 0);
        return loaded < last.total ? loaded : undefined;
      },
      // While the owner is on a cell, rows don't move under the cursor: the grid's `useTableWatch` reads what came meanwhile.
      refetchOnWindowFocus: () => !busy,
      refetchOnReconnect: () => !busy,
    }),
  );
  const rows = useMemo(() => rowsQuery.data?.pages.flatMap((p) => p.rows) ?? [], [rowsQuery.data]);
  const total = rowsQuery.data?.pages.at(-1)?.total ?? 0;
  const files = useMemo(() => Object.assign({}, ...(rowsQuery.data?.pages.map((p) => p.attachments) ?? [])) as Page["attachments"], [rowsQuery.data]);
  const references = useMemo(() => Object.assign({}, ...(rowsQuery.data?.pages.map((p) => p.references) ?? [])) as Page["references"], [rowsQuery.data]);
  return { rowsQuery, rows, total, files, references };
}

/** Deletes rows, as many calls as it takes; `onDeleted` once all are gone. */
function useDeleteRows(tableId: string, onDeleted: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    ...rowWrites(tableId),
    mutationFn: async (ids: string[]) => {
      for (let i = 0; i < ids.length; i += MAX_DELETE) {
        const batch = ids.slice(i, i + MAX_DELETE);
        await api.rows.delete({ ids: batch });
        // Each batch leaves the grid once deleted, even when a later one is refused.
        const gone = new Set(batch);
        patchListRows(queryClient, tableId, (list) => list.filter((r) => !gone.has(r.id)), -batch.length);
      }
    },
    onSuccess: onDeleted,
  });
}

/**
 * A new row is created with the values of its form, in one `rows.create`, and reaches the grid
 * the way every row does: by reading the list again. The grid never holds a row the server
 * doesn't have.
 */
function useCreateRow(tableId: string, onCreated: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    ...rowWrites(tableId),
    mutationFn: (values: Record<string, Cell>) => api.rows.create({ tableId, values }),
    // The form stays open until the list holds the row, so no cell can be active when it arrives.
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.rows.list.key({ input: { tableId } }) });
      onCreated();
    },
  });
}

/** A deletion under way finishes in this dialog: closed meanwhile, it couldn't say why it was refused. */
function DeleteRowsDialog({
  open,
  count,
  pending,
  error,
  onOpenChange,
  onDelete,
}: Readonly<{ open: boolean; count: number; pending: boolean; error: Error | null; onOpenChange: (open: boolean) => void; onDelete: () => void }>) {
  const { t } = useTranslation("data");
  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent>
        <DialogTitle>{t("grid.deleteTitle", { count })}</DialogTitle>
        <DialogDescription>{t("grid.irreversible")}</DialogDescription>
        {error && (
          <p role="alert" className="text-[13px] text-danger">
            {t("grid.deleteFailed", { message: error.message })}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>
            {t("grid.cancel")}
          </Button>
          <Button variant="destructive" disabled={pending} onClick={onDelete}>
            {t("grid.delete")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Changes made elsewhere (another tab, a workflow) reach the grid, but never while the owner is on
 * a cell: rows don't move under the cursor. What came meanwhile is read once the cell is left; a refused table at once.
 */
function useReadWhenLeft(tableId: string, busy: boolean) {
  const queryClient = useQueryClient();
  const [stale, setStale] = useState(false);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.rows.list.key({ input: { tableId } }) });
    void queryClient.invalidateQueries({ queryKey: orpc.tables.get.key({ input: { id: tableId } }) });
  };
  useTableWatch(tableId, (refused) => (busy && !refused ? setStale(true) : refresh()));
  const readStale = useEffectEvent(() => {
    setStale(false);
    refresh();
  });
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!busy && stale) readStale();
  }, [busy, stale]);
}

export function Grid({
  tableId,
  personId,
  name,
  fields,
  selectedField,
  onSchemaChanged,
  query,
  onQueryChange,
  onOpenRow,
  requiredParent,
  readOnly = false,
}: Props) {
  const { t } = useTranslation(["data", "common"]);
  const [adding, setAdding] = useState(false);
  const queryClient = useQueryClient();
  // By ids, never by position: rows read again may have moved.
  const [activeCell, setActiveCell] = useState<{ rowId: string; fieldId: string } | null>(null);
  const [editing, setEditing] = useState<{ initialText?: string } | null>(null);
  const busy = activeCell !== null || editing !== null;
  const { rowsQuery, rows, total, files, references } = useRows(tableId, query, busy);
  const filtered = query.filters.length > 0;
  // Every row, for "N of M rows" while a filter hides some.
  const all = useQuery({ ...orpc.rows.list.queryOptions({ input: { tableId, limit: 1 } }), enabled: filtered });

  const position = activeCell && { row: rows.findIndex((r) => r.id === activeCell.rowId), col: fields.findIndex((f) => f.id === activeCell.fieldId) };
  const active: GridPos | null = position && position.row >= 0 && position.col >= 0 ? position : null;
  const setActive = (pos: GridPos | null) => setActiveCell(pos && { rowId: rows[pos.row]!.id, fieldId: fields[pos.col]!.id });
  // Its row or field is gone (deleted, or out of the filter): the cell is left.
  if (activeCell && !active) {
    setActiveCell(null);
    setEditing(null);
  }
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<RowSelectionState>({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  const gridRef = useRef<HTMLTableElement>(null);

  useReadWhenLeft(tableId, busy);

  const tint = useConfirmedTint(tableId);
  const totals = useTotals(personId, tableId, fields, query.filters);

  const setCell = (rowId: string, fieldId: string, value: Cell, unless?: (current: Cell | undefined) => boolean) =>
    setListCell(queryClient, tableId, rowId, fieldId, value, unless);

  // Every row write of this table runs in one queue (`rowWrites`), in the order the owner made
  // them, so a later edit always reaches the server last. Each response touches only the cell it
  // saved, so it never undoes a newer edit shown meanwhile.
  const update = useMutation({
    ...rowWrites(tableId),
    mutationFn: (input: { id: string; fieldId: string; value: Cell }) => api.rows.update({ id: input.id, values: { [input.fieldId]: input.value } }),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: orpc.rows.list.key({ input: { tableId } }) });
      const before = rows.find((r) => r.id === input.id)?.values[input.fieldId] ?? null;
      setCell(input.id, input.fieldId, input.value);
      return { before, edit: tint.edited(input.id, input.fieldId) };
    },
    onError: (err, input, ctx) => {
      // Back to what it was, unless a newer edit of this cell replaced it meanwhile.
      setCell(input.id, input.fieldId, ctx?.before ?? null, (current) => !same(current, input.value));
      const field = fields.find((f) => f.id === input.fieldId);
      setError(t("grid.saveFailed", { name: field?.name ?? t("grid.theCell"), message: err.message }));
    },
    onSuccess: (row, input, ctx) => {
      setError(null);
      setCell(row.id, input.fieldId, row.values[input.fieldId] ?? null, (current) => !same(current, input.value));
      tint.confirmed(input.id, input.fieldId, ctx.edit);
      // The row stays where it is, even when the edit changes its place under the sort or takes it
      // out of the filter: rows never move under the owner's cursor (docs/ARCHITECTURE.md).
    },
  });

  const create = useCreateRow(tableId, () => setAdding(false));
  const startAdding = () => {
    if (heldByEditor(gridRef.current)) return;
    create.reset();
    setActive(null);
    setEditing(null);
    setAdding(true);
  };

  /** An editor held on a value that doesn't fit stays, on its own row. */
  const leaveCell = () => {
    if (!heldByEditor(gridRef.current)) setActive(null);
  };

  const remove = useDeleteRows(tableId, () => {
    setSelection({});
    setConfirmDelete(false);
    leaveCell();
  });

  const columns = useMemo<ColumnDef<typeof features, Row>[]>(
    () => [
      {
        id: "select",
        header: ({ table }) =>
          readOnly ? null : <SelectBox label={t("grid.selectAll")} checked={table.getIsAllRowsSelected()} onChange={table.getToggleAllRowsSelectedHandler()} />,
      },
      ...fields.map((field): ColumnDef<typeof features, Row> => ({
        id: field.id,
        accessorFn: (r) => r.values[field.id] ?? null,
      })),
    ],
    [fields, readOnly, t],
  );

  const table = useTable({
    features,
    data: rows,
    columns,
    getRowId: (r) => r.id,
    state: { rowSelection: selection },
    onRowSelectionChange: setSelection,
    enableRowSelection: true,
  });

  // Only rows shown can be deleted: a row selected, then hidden by a filter, is left alone.
  const selectedIds = rows.filter((r) => selection[r.id]).map((r) => r.id);

  const commit = (pos: GridPos, value: Cell) => {
    const row = rows[pos.row];
    const field = fields[pos.col];
    if (!row || !field || same(row.values[field.id], value) || isHiddenLink(field, row.values[field.id], references)) return;
    update.mutate({ id: row.id, fieldId: field.id, value });
  };

  const focusGrid = () => gridRef.current?.focus({ preventScroll: true });

  /** From the totals back up. */
  const toLastRow = (col: number) => {
    if (rows.length === 0 || heldByEditor(gridRef.current)) return;
    setActive({ row: rows.length - 1, col });
    focusGrid();
  };

  const endEdit = (value: Cell | undefined, how?: CommitMove | "blur") => {
    if (active && value !== undefined) commit(active, value);
    setEditing(null);
    // What took the focus keeps it: a menu opened by the same click would close.
    if (how === "blur") return;
    if (active && how) setActive(nextCell(active, how, { rows: rows.length, cols: fields.length }));
    focusGrid();
  };

  const startEdit = (pos: GridPos, initialText?: string) => {
    const [field, row] = [fields[pos.col], rows[pos.row]];
    if (!field || !row) return;
    // A reader's Enter opens the row: its fields in full, where a long value is read.
    if (readOnly) return onOpenRow(row.id);
    if (isHiddenLink(field, row.values[field.id], references)) return;
    if (field.type === "checkbox") return commit(pos, row.values[field.id] !== true);
    if (field.type === "attachment") return onOpenRow(row.id);
    setEditing({ initialText });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTableElement>) => {
    if (editing || e.target !== e.currentTarget) return;
    if (!active) {
      // The first key only shows where the grid starts. Tab still leaves it, and Alt or Cmd with an arrow stays the browser's.
      const starts = (MOVES.has(e.key) && e.key !== "Tab" && !e.altKey && !e.metaKey) || e.key === "Enter" || e.key === "F2";
      if (!starts || rows.length === 0) return;
      e.preventDefault();
      setActive({ row: 0, col: 0 });
      return;
    }
    const key = e.key === "Tab" && e.shiftKey ? "ShiftTab" : e.ctrlKey && (e.key === "Home" || e.key === "End") ? `Ctrl${e.key}` : e.key;
    if (MOVES.has(e.key)) {
      e.preventDefault();
      // Below the last row, a number column's total takes the focus itself.
      if (e.key === "ArrowDown" && active.row === rows.length - 1 && fields[active.col]?.type === "number") return focusTotal(gridRef.current, active.col);
      setActive(nextCell(active, key as GridKey, { rows: rows.length, cols: fields.length }));
    } else if (e.key === "Enter" || e.key === "F2" || (e.key === " " && fields[active.col]?.type === "checkbox")) {
      e.preventDefault();
      startEdit(active);
    } else if (readOnly) {
      return;
    } else if (e.key === "Backspace" || e.key === "Delete") {
      e.preventDefault();
      if (fields[active.col]?.type !== "attachment") commit(active, null);
    } else if (e.key === "Escape") {
      setActive(null);
    } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && TYPED.has(fields[active.col]!.type)) {
      e.preventDefault();
      startEdit(active, e.key);
    }
  };

  // Keeps the active cell in view as the keyboard moves it.
  useEffect(() => {
    if (!activeCell) return;
    gridRef.current?.querySelector("[data-field][aria-selected=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeCell]);

  return (
    <div className="@container grid min-w-0 gap-3">
      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
      <div className="flex min-h-9 flex-wrap items-center gap-3">
        {/* Sorting or filtering reads the rows again, which would lose the text of an editor held open. */}
        <div className="contents" onClickCapture={(e) => heldByEditor(gridRef.current) && e.stopPropagation()}>
          <ViewBar fields={fields} query={query} onChange={onQueryChange} shown={total} total={filtered ? (all.data?.total ?? total) : total} />
        </div>
        <DownloadButton tableId={tableId} name={name} fields={fields} query={query} onMessage={setError} />
        {!readOnly && <ImportButton tableId={tableId} name={name} fields={fields} />}
        {!readOnly && selectedIds.length > 0 && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              remove.reset();
              setConfirmDelete(true);
            }}
          >
            <Trash2 /> {t("grid.deleteRows", { count: selectedIds.length })}
          </Button>
        )}
      </div>
      <div
        // A reader reaches the cells the scroll hides: the box takes the focus, and says which table it holds.
        role={readOnly ? "region" : undefined}
        tabIndex={readOnly ? 0 : undefined}
        aria-label={readOnly ? name : undefined}
        className="overflow-auto rounded-2xl @xl:scroll-pl-[19.5rem] has-[table:focus-visible]:outline-2 has-[table:focus-visible]:outline-offset-3 has-[table:focus-visible]:outline-accent focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-accent"
      >
        <table
          ref={gridRef}
          role="grid"
          aria-label={t("grid.rows")}
          aria-rowcount={total + (totals.offered ? 2 : 1)}
          aria-activedescendant={activeCell && active ? cellId(activeCell.rowId, activeCell.fieldId) : undefined}
          aria-readonly={readOnly || undefined}
          tabIndex={0}
          onKeyDown={onKeyDown}
          // The scrolling box around it shows the focus: it would clip the table's own outline.
          className="w-max min-w-full border-separate border-spacing-0 text-[14px] focus-visible:outline-hidden!"
        >
          <thead>
            {table.getHeaderGroups().map((group) => (
              <tr key={group.id}>
                {group.headers.map((header, i) => {
                  const field = fields[i - 1];
                  const selected = !!field && field.id === selectedField;
                  return (
                    <th
                      key={header.id}
                      tabIndex={selected ? -1 : undefined}
                      ref={selected ? focusOnMount : undefined}
                      scope="col"
                      className={cn(
                        "h-11 bg-soft px-2 text-left font-medium text-muted",
                        selected && "bg-selected",
                        i === 0 && "w-[6.5rem] @xl:sticky @xl:left-0 @xl:z-10",
                        i === 1 && "@xl:sticky @xl:left-[6.5rem] @xl:z-10",
                      )}
                    >
                      {field ? (
                        <FieldHeader field={field} fields={fields} tableId={tableId} onChanged={onSchemaChanged} onMoveFailed={setError} readOnly={readOnly} />
                      ) : (
                        flexRender(header.column.columnDef.header, header.getContext())
                      )}
                    </th>
                  );
                })}
                {!readOnly && (
                  <th scope="col" className="h-11 w-15 bg-soft px-2">
                    <NewFieldPopover tableId={tableId} onCreated={onSchemaChanged} />
                  </th>
                )}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.map((row, r) => (
              <tr key={row.id} className="odd:bg-surface even:bg-stripe hover:bg-soft">
                {row.getAllCells().map((cell, i) => {
                  if (i === 0) {
                    return (
                      <td key={cell.id} className="h-12 w-[6.5rem] bg-inherit px-2 @xl:sticky @xl:left-0 @xl:z-[5]">
                        {/* Not a column's `cell`: a new function there would remount the controls and drop the focus. */}
                        <RowControls
                          name={rowName(row.original, fields[0], files, references, t("files.file"))?.trim() || t("row.untitled")}
                          selected={row.getIsSelected()}
                          onSelect={row.getToggleSelectedHandler()}
                          onOpen={() => onOpenRow(row.id)}
                          readOnly={readOnly}
                        />
                      </td>
                    );
                  }
                  const c = i - 1;
                  const field = fields[c]!;
                  const isActive = active?.row === r && active.col === c;
                  const value = row.original.values[field.id] ?? null;
                  return (
                    <td
                      key={cell.id}
                      id={cellId(row.id, field.id)}
                      role={c === 0 ? "rowheader" : "gridcell"}
                      data-field={field.name}
                      aria-selected={isActive}
                      aria-readonly={readOnly || isHiddenLink(field, value, references) || undefined}
                      onClick={(e) => {
                        // A click inside the open editor (caret, text, a choice) stays there.
                        if (e.target instanceof Element && e.target.closest("input, textarea, [role=listbox], button")) return;
                        if (readOnly) {
                          setActive({ row: r, col: c });
                          focusGrid();
                          return;
                        }
                        if (heldByEditor(gridRef.current)) return;
                        if (isActive && !editing) startEdit({ row: r, col: c });
                        else if (field.type === "checkbox") commit({ row: r, col: c }, value !== true);
                        setActive({ row: r, col: c });
                        if (!isActive) setEditing(null);
                        focusGrid();
                      }}
                      onDoubleClick={() => !readOnly && !heldByEditor(gridRef.current) && startEdit({ row: r, col: c })}
                      className={cn(
                        "relative h-12 max-w-60 bg-inherit px-2",
                        c === 0 && "@xl:sticky @xl:left-[6.5rem] @xl:z-[5]",
                        isActive && "outline-2 -outline-offset-2 outline-accent",
                      )}
                    >
                      <ConfirmedTint tint={tint} cell={`${row.id}:${field.id}`} />
                      <div className="relative w-48 truncate">
                        {field.type === "attachment" && Array.isArray(value) ? (
                          <AttachmentCell ids={value} files={files} />
                        ) : (
                          <CellView field={field} value={value} references={references} />
                        )}
                      </div>
                      {isActive && editing && (
                        <CellEditor
                          key={`${row.id}:${field.id}`}
                          field={field}
                          value={value}
                          initialText={editing.initialText}
                          onCommit={endEdit}
                          onCancel={() => endEdit(undefined)}
                        />
                      )}
                    </td>
                  );
                })}
                {!readOnly && <td className="h-12 bg-inherit" />}
              </tr>
            ))}
          </tbody>
          <TotalRow fields={fields} totals={totals} rowIndex={total + 2} readOnly={readOnly} onFocus={leaveCell} onUp={toLastRow} />
        </table>
        <RowsState pending={rowsQuery.isPending} failed={!!rowsQuery.error} empty={readOnly && rows.length === 0 && !filtered} />
      </div>
      <TotalsNotice totals={totals} />
      <div className="flex flex-wrap items-center gap-2">
        {!readOnly && (
          <Button variant="ghost" size="sm" onClick={startAdding}>
            <Plus /> {t("grid.newRow")}
          </Button>
        )}
        {rowsQuery.hasNextPage && (
          <Button variant="outline" size="sm" disabled={rowsQuery.isFetchingNextPage} onClick={() => void rowsQuery.fetchNextPage()}>
            {t("grid.loadMore")}
          </Button>
        )}
      </div>

      {adding && (
        <NewRowDialog
          fields={fields}
          requiredParent={requiredParent}
          onCreate={(values) => create.mutate(values)}
          onCancel={() => setAdding(false)}
          pending={create.isPending}
          error={create.error ? t("grid.addFailed", { message: create.error.message }) : undefined}
        />
      )}

      <DeleteRowsDialog
        open={confirmDelete}
        count={selectedIds.length}
        pending={remove.isPending}
        error={remove.error}
        onOpenChange={setConfirmDelete}
        onDelete={() => remove.mutate(selectedIds)}
      />
    </div>
  );
}
