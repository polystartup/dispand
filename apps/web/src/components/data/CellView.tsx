import { type Cell, cellText, type FieldSchema } from "@dispand/domain/data/fields";
import { Check } from "lucide-react";
import { useTranslation } from "react-i18next";

/** What the server says of the rows link values name, by their ids. */
export type References = Record<string, { label: string; hidden?: true }>;

/** Whether the value links to a row its reader may not open: shown as such, never edited, as clearing it couldn't be undone. */
export const isHiddenLink = (field: FieldSchema, value: Cell | undefined, references: References): boolean =>
  field.type === "reference" && !!references[String(value)]?.hidden;

/** A cell as plain text, for a title or a choice: a link by its row's label, or `hiddenRow` when its reader may not open it. */
export function cellLabel(field: FieldSchema, value: Cell, references: References, hiddenRow: string): string {
  if (value === null) return "";
  if (field.type !== "reference") return cellText(field, value);
  return isHiddenLink(field, value, references) ? hiddenRow : references[String(value)]?.label || String(value);
}

/** A cell as the grid shows it, read-only. `full`: a long text whole, as a reader reads it in a row's detail. */
export function CellView({ field, value, references = {}, full = false }: { field: FieldSchema; value: Cell; references?: References; full?: boolean }) {
  const { t } = useTranslation("data");
  if (value === null || value === "" || (Array.isArray(value) && value.length === 0)) return null;
  switch (field.type) {
    case "checkbox":
      return value === true ? <Check size={16} aria-label={t("cell.checked")} className="text-accent" /> : null;
    case "number":
      return <span className="block text-right tabular-nums">{String(value)}</span>;
    case "url":
      return (
        <a
          href={String(value)}
          target="_blank"
          rel="noreferrer noopener"
          className="text-accent underline-offset-2 hover:underline"
          onClick={(e) => e.stopPropagation()}
        >
          {String(value)}
        </a>
      );
    case "single-select": {
      const label = field.choices.find((c) => c.id === value)?.label;
      return label ? <span className="rounded-full bg-hover px-2 py-0.5 text-[13px]">{label}</span> : null;
    }
    case "attachment": {
      const n = Array.isArray(value) ? value.length : 0;
      return <span className="text-muted">{t("files.count", { count: n })}</span>;
    }
    case "reference": {
      // The row's first field; its id when that isn't known (a row deleted meanwhile).
      const ref = references[String(value)];
      // A row of a table only managers open: no label, and no link.
      if (ref?.hidden) return <span className="rounded-md bg-hover px-1.5 py-0.5 text-[13px] text-muted">{t("cell.hiddenRow")}</span>;
      const label = ref?.label;
      return <span className="rounded-md bg-hover px-1.5 py-0.5 text-[13px]">{label || String(value)}</span>;
    }
    case "long-text":
      return <span>{full ? String(value) : String(value).split("\n")[0]}</span>;
    default:
      return <span>{String(value)}</span>;
  }
}
