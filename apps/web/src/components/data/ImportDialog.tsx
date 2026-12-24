import type { Message } from "@dispand/domain";
import { type FieldSchema, IMPORTABLE_TYPES } from "@dispand/domain/data/fields";
import { ORPCError } from "@orpc/client";
import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Upload } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SaveButton } from "@/components/ui/save";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { selectClass } from "./NewFieldPopover.tsx";

type Map = { fieldId: string | null; dates?: "day-first" | "month-first"; numbers?: "dot-decimal" | "comma-decimal" }[];
type Preview = {
  header: string[];
  rows: number;
  unreadable: { column: number; count: number; firstRow: number }[];
  triggers: string[];
  sheet: string | null;
  emptyFormulas: { column: number; count: number }[];
};
/** What the server reads: CSV, whatever its separator, and Excel workbooks. */
const ACCEPT = ".csv,.tsv,.txt,.xlsx,text/csv,text/tab-separated-values,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function FileInput({ disabled, onChange }: { disabled: boolean; onChange: (file: File | null) => void }) {
  const { t } = useTranslation("data");
  return (
    <label className="grid gap-1 text-[13px] font-medium text-muted">
      {t("import.file")}
      <input
        type="file"
        accept={ACCEPT}
        disabled={disabled}
        onChange={(e) => onChange(e.target.files?.[0] ?? null)}
        className="text-[14px] text-fg file:mr-3 file:min-h-9 file:rounded-lg file:border-0 file:bg-soft file:px-3 file:text-fg"
      />
    </label>
  );
}

/** The workbook's sheets that hold a value and the one read, as the server last said: kept while another is read. */
type Book = { sheets: string[]; sheet?: string };

/** The same from the refusal of a sheet that can't be imported, which names them where there are others. */
function refusedBook(error: unknown): Book | null {
  const { values } = ((error instanceof ORPCError && error.data) || {}) as Partial<Message>;
  return Array.isArray(values?.sheets) ? { sheets: values.sheets, sheet: String(values.sheet) } : null;
}

/** Which sheet of a workbook to read, where there is a choice. */
function SheetSelect({ book, disabled, onChange }: { book: Book | null; disabled: boolean; onChange: (sheet: string) => void }) {
  const { t } = useTranslation("data");
  if (!book || book.sheets.length < 2) return null;
  return (
    <label className="grid gap-1 text-[13px] font-medium text-muted">
      {t("import.sheet")}
      <select value={book.sheet} disabled={disabled} onChange={(e) => onChange(e.target.value)} className={selectClass}>
        {book.sheets.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** How many formulas of each column had no saved value: their cells stay empty. */
function EmptyFormulas({ read }: { read: { header: string[]; emptyFormulas: { column: number; count: number }[] } }) {
  const { t } = useTranslation("data");
  return read.emptyFormulas.map((e) => (
    <p key={e.column} className="text-muted">
      {t("import.emptyFormulas", { column: read.header[e.column] || e.column + 1, count: e.count })}
    </p>
  ));
}

/** A column's entry for `field`, with how the person's language writes its dates or numbers. */
function entryFor(field: FieldSchema | undefined, english: boolean): Map[number] {
  if (field?.type === "date") return { fieldId: field.id, dates: english ? "month-first" : "day-first" };
  if (field?.type === "number") return { fieldId: field.id, numbers: english ? "dot-decimal" : "comma-decimal" };
  return { fieldId: field?.id ?? null };
}

/**
 * "Import a file": a CSV or Excel file read on the server, its columns matched to fields, then every row added at
 * once. Each choice is checked first by a dry run that writes nothing: how many rows, which cells
 * can't be read, which triggers new rows start.
 */
export function ImportDialog({ tableId, name, fields, onClose }: { tableId: string; name: string; fields: FieldSchema[]; onClose: () => void }) {
  const { t, i18n } = useTranslation("data");
  const [file, setFile] = useState<File | null>(null);
  const [book, setBook] = useState<Book | null>(null);
  const [map, setMap] = useState<Map | null>(null);
  const [startJobs, setStartJobs] = useState(false);
  const check = useMutation(orpc.rows.import.mutationOptions());
  const apply = useMutation(orpc.rows.import.mutationOptions({ onSuccess: onClose }));
  // The last dry run that answered: the columns stay while the next one is counted, or if it fails.
  const [preview, setPreview] = useState<Preview | null>(null);
  const importable = fields.filter((f) => IMPORTABLE_TYPES.has(f.type));
  const english = i18n.language.startsWith("en");

  const dryRun = (next: File, sheet: string | undefined, nextMap?: Map) => {
    apply.reset();
    check.mutate(
      { tableId, file: next, sheet, map: nextMap, dryRun: true },
      {
        onError: (err) => setBook((shown) => refusedBook(err) ?? shown),
        // The server's guess, with dates and numbers written as in the person's language: counted again if that changes it.
        onSuccess: (p) => {
          setPreview(p);
          if (nextMap) return;
          setBook({ sheets: p.sheets, sheet: p.sheet ?? undefined });
          const guessed: Map = p.map.map((m) =>
            entryFor(
              importable.find((f) => f.id === m.fieldId),
              english,
            ),
          );
          setMap(guessed);
          if (guessed.some((m, i) => m.dates !== p.map[i]!.dates || m.numbers !== p.map[i]!.numbers)) dryRun(next, sheet, guessed);
        },
      },
    );
  };
  const choose = (next: File | null) => {
    setFile(next);
    setStartJobs(false);
    setBook(null);
    setMap(null);
    setPreview(null);
    check.reset();
    if (next) dryRun(next, undefined);
  };
  const chooseSheet = (next: string) => {
    setBook({ sheets: book!.sheets, sheet: next });
    // Another sheet's columns: nothing of the one before stays.
    setMap(null);
    setPreview(null);
    dryRun(file!, next);
  };
  const change = (column: number, entry: Map[number]) => {
    const next = map!.map((m, i) => (i === column ? entry : m));
    setMap(next);
    dryRun(file!, book?.sheet, next);
  };
  const error = (apply.error ?? check.error)?.message;
  const ready = file && map && preview && !check.isPending && !check.isError && map.some((m) => m.fieldId !== null);

  return (
    <Dialog open onOpenChange={(open) => !open && !apply.isPending && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogTitle>{t("import.title", { name })}</DialogTitle>
        <DialogDescription>{t("import.description")}</DialogDescription>
        <FileInput disabled={apply.isPending} onChange={choose} />
        <SheetSelect book={book} disabled={apply.isPending} onChange={chooseSheet} />
        {preview && map && (
          <div className="grid gap-3" role="group" aria-label={t("import.columns")}>
            {preview.header.map((header, c) => {
              const field = importable.find((f) => f.id === map[c]?.fieldId);
              return (
                <div key={c} className="grid gap-1.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:items-center">
                  <span className="truncate text-[14px]">{header || t("import.untitled", { n: c + 1 })}</span>
                  <div className="flex flex-wrap gap-2">
                    <select
                      aria-label={t("import.fieldFor", { column: header || c + 1 })}
                      value={map[c]?.fieldId ?? ""}
                      disabled={apply.isPending}
                      onChange={(e) => {
                        const next = importable.find((f) => f.id === e.target.value);
                        change(c, entryFor(next, english));
                      }}
                      className={selectClass}
                    >
                      <option value="">{t("import.leaveOut")}</option>
                      {importable.map((f) => (
                        <option key={f.id} value={f.id} disabled={map.some((m, i) => i !== c && m.fieldId === f.id)}>
                          {f.name}
                        </option>
                      ))}
                    </select>
                    {field && (
                      <WrittenAs
                        field={field}
                        workbook={preview.sheet !== null}
                        column={header || c + 1}
                        entry={map[c]!}
                        disabled={apply.isPending}
                        onChange={(entry) => change(c, entry)}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {(preview || check.isPending) && (
          <div role="status" className="grid gap-1 text-[14px]">
            <p>{preview ? t("import.rows", { count: preview.rows }) : t("import.reading")}</p>
            {preview?.unreadable.map((u) => (
              <p key={u.column} className="text-muted">
                {t("import.unreadable", { column: preview.header[u.column] || u.column + 1, count: u.count, row: u.firstRow })}
              </p>
            ))}
            {preview && <EmptyFormulas read={preview} />}
          </div>
        )}
        {preview && preview.triggers.length > 0 && (
          <div className="grid gap-2 text-[14px]">
            <p>{t("import.triggers", { names: preview.triggers.join(", ") })}</p>
            <label className="flex min-h-11 items-center gap-2">
              <input
                type="checkbox"
                checked={!startJobs}
                disabled={apply.isPending}
                onChange={(e) => setStartJobs(!e.target.checked)}
                className="size-4 accent-[var(--accent)]"
              />
              {t("import.noJobs")}
            </label>
          </div>
        )}
        {error && (
          <p role="alert" className="text-[13px] text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={apply.isPending} onClick={onClose}>
            {t("import.cancel")}
          </Button>
          <Button
            disabled={!ready || apply.isPending}
            onClick={() =>
              apply.mutate({ tableId, file: file!, sheet: book?.sheet, map: map!, dryRun: false, startJobs: preview!.triggers.length > 0 && startJobs })
            }
          >
            {t("import.apply", { count: preview?.rows ?? 0 })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const WRITTEN = {
  date: { key: "dates", label: "import.datesFor", options: { "day-first": "import.dayFirst", "month-first": "import.monthFirst" } },
  number: { key: "numbers", label: "import.numbersFor", options: { "dot-decimal": "import.dotDecimal", "comma-decimal": "import.commaDecimal" } },
} as const;

/** How a date or number column writes its values; nothing for a field of another type. */
function WrittenAs(props: {
  field: FieldSchema;
  column: string | number;
  workbook: boolean;
  entry: Map[number];
  disabled: boolean;
  onChange: (entry: Map[number]) => void;
}) {
  const { t } = useTranslation("data");
  const written = props.field.type === "date" || props.field.type === "number" ? WRITTEN[props.field.type] : null;
  // A workbook's numbers are typed and its date cells dates already: only its dates written as text have an order.
  if (!written || (props.workbook && written.key === "numbers")) return null;
  const select = (
    <select
      aria-label={t(props.workbook ? "import.textDatesFor" : written.label, { column: props.column })}
      value={props.entry[written.key]}
      disabled={props.disabled}
      onChange={(e) => props.onChange({ fieldId: props.field.id, [written.key]: e.target.value })}
      className={selectClass}
    >
      {Object.entries(written.options).map(([value, label]) => (
        <option key={value} value={value}>
          {t(label)}
        </option>
      ))}
    </select>
  );
  if (!props.workbook) return select;
  return (
    <>
      <span className="self-center text-[13px] text-muted">{t("import.textDates")}</span>
      {select}
    </>
  );
}

/** The bar's "Import a file", and its dialog while open. */
export function ImportButton(props: { tableId: string; name: string; fields: FieldSchema[] }) {
  const { t } = useTranslation("data");
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
        <Upload /> {t("import.open")}
      </Button>
      {open && <ImportDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

/** "Import a file" where tables are made: a new table from a CSV or Excel file, one text field per column of its header, then every row. */
export function ImportTableButton() {
  const { t } = useTranslation("data");
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState("");
  const [book, setBook] = useState<Book | null>(null);
  // What the file is, read before anything is made: its sheets, or why it can't be read.
  const read = useMutation(orpc.rows.importNew.mutationOptions());
  const make = useMutation(
    orpc.rows.importNew.mutationOptions({ onSuccess: (made) => void navigate({ to: "/settings/data/$tableId", params: { tableId: made.tableId! } }) }),
  );
  const dryRun = (next: File, sheet?: string) => {
    make.reset();
    // A name is asked for, and this makes nothing: the file's does.
    read.mutate(
      { name: next.name.slice(0, 100), file: next, sheet, dryRun: true },
      {
        onError: (err) => setBook((shown) => refusedBook(err) ?? shown),
        onSuccess: (r) => setBook({ sheets: r.sheets, sheet: r.sheet ?? undefined }),
      },
    );
  };
  const close = () => {
    if (make.isPending) return;
    setOpen(false);
    setFile(null);
    setName("");
    setBook(null);
    read.reset();
    make.reset();
  };
  const choose = (next: File | null) => {
    setFile(next);
    // Named after the file, unless a name was typed.
    if (next && (!name || name === file?.name.replace(/\.[^.]+$/, ""))) setName(next.name.replace(/\.[^.]+$/, "").slice(0, 100));
    setBook(null);
    read.reset();
    make.reset();
    if (next) dryRun(next);
  };
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>
        <Upload /> {t("import.open")}
      </Button>
      <Dialog open={open} onOpenChange={(next) => !next && close()}>
        <DialogContent>
          <DialogTitle>{t("import.newTitle")}</DialogTitle>
          <DialogDescription>{t("import.newDescription")}</DialogDescription>
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (file) make.mutate({ name: name.trim(), file, sheet: book?.sheet });
            }}
          >
            <FileInput disabled={make.isPending} onChange={choose} />
            <SheetSelect
              book={book}
              disabled={make.isPending}
              onChange={(sheet) => {
                setBook({ sheets: book!.sheets, sheet });
                dryRun(file!, sheet);
              }}
            />
            {(read.isPending || (read.data && read.data.emptyFormulas.length > 0)) && (
              <div role="status" className="grid gap-1 text-[14px]">
                {read.data ? <EmptyFormulas read={read.data} /> : <p>{t("import.reading")}</p>}
              </div>
            )}
            {read.error && (
              <p role="alert" className="text-[13px] text-danger">
                {read.error.message}
              </p>
            )}
            <label className="grid gap-1 text-[13px] font-medium text-muted">
              {t("tables.name")}
              <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} disabled={make.isPending} />
            </label>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" onClick={close} disabled={make.isPending}>
                {t("import.cancel")}
              </Button>
              <SaveButton mutation={make} disabled={!file || !read.isSuccess || !name.trim()}>
                {t("import.create")}
              </SaveButton>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
