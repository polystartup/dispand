import type { Cell, FieldSchema } from "@dispand/domain/data/fields";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AttachmentView } from "@dispand/domain";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { api, orpc } from "../../lib/api.ts";
import { AttachmentCell, AttachmentEditor } from "./AttachmentCell.tsx";
import { CellEditor } from "./CellEditor.tsx";
import { cellLabel, CellView, isHiddenLink, type References } from "./CellView.tsx";
import { useFormat } from "../../lib/format.ts";
import { useTableWatch } from "../../lib/table-watch.ts";
import { isNotFound } from "../../lib/refusal.ts";
import { FIELD_TYPE_UI, useFieldTypeLabel } from "./field-types.ts";
import { listCell, patchListRows, rowQueue, rowWrites, sameCell, setListCell } from "./row-writes.ts";

/** A field's value in full, as text, and its files open: a Read-only person's view of it. */
function ReadOnlyValue({
  field,
  value,
  files,
  references,
}: {
  field: FieldSchema;
  value: Cell;
  files: Record<string, AttachmentView>;
  references: References;
}) {
  if (field.type === "attachment") return <AttachmentCell ids={Array.isArray(value) ? value : []} files={files} />;
  return (
    <div className="whitespace-pre-wrap break-words text-[14px]">
      <CellView field={field} value={value} references={references} full />
    </div>
  );
}

/**
 * One row in a side panel (`?row=<id>`): every field in order, each saved when it is left, its
 * times, and Delete. The title is the primary field. Escape closes it.
 */
export function RowDetail({
  tableId,
  rowId,
  fields,
  onClose,
  readOnly = false,
}: {
  tableId: string;
  rowId: string;
  fields: FieldSchema[];
  onClose: () => void;
  /** A Read-only person: every field in full as text, its files open; nothing to edit or delete. */
  readOnly?: boolean;
}) {
  const { t } = useTranslation(["data", "common"]);
  const format = useFormat();
  const typeLabel = useFieldTypeLabel();
  const time = (date: Date) => format.dateTime(date, { dateStyle: "medium", timeStyle: "short" });
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  // The first read of the row runs in the table's queue of row writes, after every write made
  // before the panel opened (a grid edit still saving): the editors never start from an older
  // copy. Later reads (after this panel's own writes) are plain queries.
  const [ready, setReady] = useState(false);
  const getKey = orpc.rows.get.queryKey({ input: { id: rowId } });
  const first = useMutation({ ...rowQueue(tableId), mutationFn: () => api.rows.get({ id: rowId }) });
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    first.mutateAsync().then(
      (data) => {
        queryClient.setQueryData(getKey, data);
        setReady(true);
      },
      () => {},
    );
  }, [first, getKey, queryClient]);
  const row = useQuery({ ...orpc.rows.get.queryOptions({ input: { id: rowId } }), enabled: ready });

  // This panel's row is read again; the grid's list never is: each save patches its own cell in
  // the cached pages, as the grid's edits do (`row-writes.ts`), and new files join their views.
  // Not while a save is under way: the read could give the older value; the last save to end reads the row.
  const saving = useRef(0);
  const refresh = async () => {
    if (saving.current > 0) return;
    await queryClient.refetchQueries({ queryKey: orpc.rows.get.key({ input: { id: rowId } }) });
    const fresh = queryClient.getQueryData<Awaited<ReturnType<typeof api.rows.get>>>(getKey);
    if (fresh) patchListRows(queryClient, tableId, (list) => list, 0, fresh.attachments);
  };
  // Changes made elsewhere (an agent, another tab) reach the open row.
  useTableWatch(tableId, () => void refresh());
  // In the table's queue of row writes, with the grid's, so they reach the server in order.
  const update = useMutation({
    ...rowWrites(tableId),
    mutationFn: (input: { fieldId: string; value: Cell }) => api.rows.update({ id: rowId, values: { [input.fieldId]: input.value } }),
    onMutate: async (input) => {
      // A read begun before this save would put the older value back in its box.
      await queryClient.cancelQueries({ queryKey: getKey });
      const before = listCell(queryClient, tableId, rowId, input.fieldId);
      setListCell(queryClient, tableId, rowId, input.fieldId, input.value);
      return { before };
    },
    onError: (_err, input, ctx) => setListCell(queryClient, tableId, rowId, input.fieldId, ctx?.before ?? null, (current) => !sameCell(current, input.value)),
    onSuccess: (saved, input) =>
      setListCell(queryClient, tableId, rowId, input.fieldId, saved.values[input.fieldId] ?? null, (current) => !sameCell(current, input.value)),
  });
  // Every commit is a change the owner made (the editors send only those), so each one is queued.
  // Answers whether it was saved, without waiting for the row to be read again: a refused text goes back in its box first.
  const save = async (field: FieldSchema, value: Cell) => {
    saving.current++;
    try {
      await update.mutateAsync({ fieldId: field.id, value });
      setError(null);
      return true;
    } catch (err) {
      setError(t("row.saveFailed", { name: field.name, message: err instanceof Error ? err.message : t("row.tryAgain") }));
      return false;
    } finally {
      saving.current--;
      void refresh();
    }
  };
  const remove = useMutation({
    ...rowWrites(tableId),
    mutationFn: () => api.rows.delete({ ids: [rowId] }),
    onSuccess: () => {
      onClose();
      patchListRows(queryClient, tableId, (list) => list.filter((r) => r.id !== rowId), -1);
    },
  });

  const primary = fields[0];
  // A row refused since it was read shows nothing of what it held.
  const data = isNotFound(row.error) ? undefined : row.data;
  const title = (primary && data && cellLabel(primary, data.values[primary.id] ?? null, data.references, t("cell.hiddenRow"))) || t("row.untitled");

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full gap-0 overflow-y-auto p-0 sm:max-w-lg">
        <div className="px-6 py-5 pr-12">
          <SheetTitle className="truncate text-[20px] font-semibold">{title}</SheetTitle>
          <SheetDescription className="mt-1 text-[12px] text-muted">
            {data ? t("row.dates", { created: time(data.createdAt), updated: time(data.updatedAt) }) : !row.error && !first.error && t("common:loading")}
          </SheetDescription>
        </div>
        {(first.error ?? row.error) && (
          <p role="alert" className="px-6 py-4 text-[14px] text-danger">
            {t("row.gone")}
          </p>
        )}
        {data && ready && (
          <div className="grid gap-5 px-6 py-5">
            {error && (
              <p role="alert" className="text-[13px] text-danger">
                {error}
              </p>
            )}
            {fields.map((field) => {
              const { Icon } = FIELD_TYPE_UI[field.type];
              const value = data.values[field.id] ?? null;
              return (
                <section key={field.id} aria-label={field.name} className="grid gap-1.5">
                  <h3 className="flex items-center gap-1.5 text-[13px] font-medium text-muted">
                    <Icon size={13} aria-label={typeLabel(field.type)} /> {field.name}
                  </h3>
                  {readOnly || isHiddenLink(field, value, data.references) ? (
                    <ReadOnlyValue field={field} value={value} files={data.attachments} references={data.references} />
                  ) : field.type === "attachment" ? (
                    <AttachmentEditor
                      label={field.name}
                      tableId={tableId}
                      rowId={rowId}
                      fieldId={field.id}
                      ids={Array.isArray(value) ? value : []}
                      files={data.attachments}
                      onSaved={refresh}
                    />
                  ) : (
                    <CellEditor key={`${rowId}:${field.id}`} field={field} value={value} inline={false} onCommit={(v) => save(field, v)} onCancel={() => {}} />
                  )}
                </section>
              );
            })}
            {!readOnly && <DeleteRow pending={remove.isPending} error={remove.error} onDelete={() => remove.mutate()} />}
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

/** Deletes the row, asked once. */
function DeleteRow({ pending, error, onDelete }: { pending: boolean; error: Error | null; onDelete: () => void }) {
  const { t } = useTranslation("data");
  // Null until it is first asked, so its button takes the focus back but never as the panel opens.
  const [confirmDelete, setConfirmDelete] = useState<boolean | null>(null);
  return (
    <div className="pt-4">
      {confirmDelete ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[14px]">{t("row.confirm")}</span>
          <Button variant="destructive" size="sm" disabled={pending} onClick={onDelete}>
            {t("row.delete")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setConfirmDelete(false)}
            // eslint-disable-next-line jsx-a11y/no-autofocus -- the question replaces the button that had the focus
            autoFocus
          >
            {t("row.cancel")}
          </Button>
        </div>
      ) : (
        <Button
          variant="ghost"
          size="sm"
          className="text-danger"
          onClick={() => setConfirmDelete(true)}
          // eslint-disable-next-line jsx-a11y/no-autofocus -- the question closed: the focus comes back to its button
          autoFocus={confirmDelete === false}
        >
          <Trash2 /> {t("row.delete")}
        </Button>
      )}
      {error && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {error.message}
        </p>
      )}
    </div>
  );
}
