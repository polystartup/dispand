import { type FieldSchema, IMPORTABLE_TYPES } from "@dispand/domain/data/fields";
import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Upload } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { selectClass } from "./NewFieldPopover.tsx";

type Map = { fieldId: string | null; dates?: "day-first" | "month-first"; numbers?: "dot-decimal" | "comma-decimal" }[];
type Preview = { header: string[]; rows: number; unreadable: { column: number; count: number; firstRow: number }[]; triggers: string[] };

/**
 * "Import CSV": a file read on the server, its columns matched to fields, then every row added at
 * once. Each choice is checked first by a dry run that writes nothing: how many rows, which cells
 * can't be read, which triggers new rows start.
 */
export function ImportDialog({ tableId, name, fields, onClose }: { tableId: string; name: string; fields: FieldSchema[]; onClose: () => void }) {
  const { t, i18n } = useTranslation("data");
  const [file, setFile] = useState<File | null>(null);
  const [map, setMap] = useState<Map | null>(null);
  const [startJobs, setStartJobs] = useState(false);
  const check = useMutation(orpc.rows.import.mutationOptions());
  const apply = useMutation(orpc.rows.import.mutationOptions({ onSuccess: onClose }));
  // The last dry run that answered: the columns stay while the next one is counted, or if it fails.
  const [preview, setPreview] = useState<Preview | null>(null);
  const importable = fields.filter((f) => IMPORTABLE_TYPES.has(f.type));
  const english = i18n.language.startsWith("en");
  const dateOrder: Map[number]["dates"] = english ? "month-first" : "day-first";
  const numberFormat: Map[number]["numbers"] = english ? "dot-decimal" : "comma-decimal";
  /** A column's entry for `field`, with how the person's language writes its dates or numbers. */
  const entryFor = (field: FieldSchema | undefined): Map[number] => ({
    fieldId: field?.id ?? null,
    ...(field?.type === "date" ? { dates: dateOrder } : field?.type === "number" ? { numbers: numberFormat } : {}),
  });

  const dryRun = (next: File, nextMap?: Map) => {
    apply.reset();
    check.mutate(
      { tableId, file: next, map: nextMap, dryRun: true },
      {
        // The server's guess, with dates and numbers written as in the person's language: counted again if that changes it.
        onSuccess: (p) => {
          setPreview(p);
          if (nextMap) return;
          const guessed: Map = p.map.map((m) => entryFor(importable.find((f) => f.id === m.fieldId)));
          setMap(guessed);
          if (guessed.some((m, i) => m.dates !== p.map[i]!.dates || m.numbers !== p.map[i]!.numbers)) dryRun(next, guessed);
        },
      },
    );
  };
  const choose = (next: File | null) => {
    setFile(next);
    setStartJobs(false);
    setMap(null);
    setPreview(null);
    check.reset();
    if (next) dryRun(next);
  };
  const change = (column: number, entry: Map[number]) => {
    const next = map!.map((m, i) => (i === column ? entry : m));
    setMap(next);
    dryRun(file!, next);
  };
  const error = (apply.error ?? check.error)?.message;
  const ready = file && map && preview && !check.isPending && !check.isError && map.some((m) => m.fieldId !== null);

  return (
    <Dialog open onOpenChange={(open) => !open && !apply.isPending && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogTitle>{t("import.title", { name })}</DialogTitle>
        <DialogDescription>{t("import.description")}</DialogDescription>
        <label className="grid gap-1 text-[13px] font-medium text-muted">
          {t("import.file")}
          <input
            type="file"
            accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values"
            disabled={apply.isPending}
            onChange={(e) => choose(e.target.files?.[0] ?? null)}
            className="text-[14px] text-fg file:mr-3 file:min-h-9 file:rounded-lg file:border-0 file:bg-soft file:px-3 file:text-fg"
          />
        </label>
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
                        change(c, entryFor(next));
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
                      <WrittenAs field={field} column={header || c + 1} entry={map[c]!} disabled={apply.isPending} onChange={(entry) => change(c, entry)} />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {preview && (
          <div role="status" className="grid gap-1 text-[14px]">
            <p>{t("import.rows", { count: preview.rows })}</p>
            {preview.unreadable.map((u) => (
              <p key={u.column} className="text-muted">
                {t("import.unreadable", { column: preview.header[u.column] || u.column + 1, count: u.count, row: u.firstRow })}
              </p>
            ))}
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
            onClick={() => apply.mutate({ tableId, file: file!, map: map!, dryRun: false, startJobs: preview!.triggers.length > 0 && startJobs })}
          >
            {t("import.apply", { count: preview?.rows ?? 0 })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The bar's "Import CSV", and its dialog while open. */
const WRITTEN = {
  date: { key: "dates", label: "import.datesFor", options: { "day-first": "import.dayFirst", "month-first": "import.monthFirst" } },
  number: { key: "numbers", label: "import.numbersFor", options: { "dot-decimal": "import.dotDecimal", "comma-decimal": "import.commaDecimal" } },
} as const;

/** How a date or number column writes its values; nothing for a field of another type. */
function WrittenAs(props: { field: FieldSchema; column: string | number; entry: Map[number]; disabled: boolean; onChange: (entry: Map[number]) => void }) {
  const { t } = useTranslation("data");
  const written = props.field.type === "date" || props.field.type === "number" ? WRITTEN[props.field.type] : null;
  if (!written) return null;
  return (
    <select
      aria-label={t(written.label, { column: props.column })}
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
}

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

/** "Import CSV" where tables are made: a new table from a file, one text field per column of its header, then every row. */
export function ImportTableButton() {
  const { t } = useTranslation("data");
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState("");
  const make = useMutation(
    orpc.rows.importNew.mutationOptions({ onSuccess: (made) => void navigate({ to: "/settings/data/$tableId", params: { tableId: made.tableId } }) }),
  );
  const close = () => {
    if (make.isPending) return;
    setOpen(false);
    setFile(null);
    setName("");
    make.reset();
  };
  const choose = (next: File | null) => {
    setFile(next);
    // Named after the file, unless a name was typed.
    if (next && (!name || name === file?.name.replace(/\.[^.]+$/, ""))) setName(next.name.replace(/\.[^.]+$/, "").slice(0, 100));
    make.reset();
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
              if (file) make.mutate({ name: name.trim(), file });
            }}
          >
            <label className="grid gap-1 text-[13px] font-medium text-muted">
              {t("import.file")}
              <input
                type="file"
                accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values"
                disabled={make.isPending}
                onChange={(e) => choose(e.target.files?.[0] ?? null)}
                className="text-[14px] text-fg file:mr-3 file:min-h-9 file:rounded-lg file:border-0 file:bg-soft file:px-3 file:text-fg"
              />
            </label>
            <label className="grid gap-1 text-[13px] font-medium text-muted">
              {t("tables.name")}
              <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} disabled={make.isPending} />
            </label>
            {make.error && (
              <p role="alert" className="text-[14px] text-danger">
                {make.error.message}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" onClick={close} disabled={make.isPending}>
                {t("import.cancel")}
              </Button>
              <Button type="submit" disabled={!file || !name.trim() || make.isPending}>
                {t("import.create")}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
