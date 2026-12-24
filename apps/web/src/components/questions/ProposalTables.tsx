import type { FieldType } from "@dispand/domain/data/fields";
import { Ellipsis } from "lucide-react";
import { type CSSProperties, useId, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { cn } from "../../lib/utils.ts";
import { FIELD_TYPE_UI, useFieldTypeLabel } from "../data/field-types.ts";
import { IRREVERSIBLE, Losses, namesAt, namesForeign, PlainRefs, type ProposalView, Sentence } from "./ProposalItems.tsx";
import { TableName } from "./ProposalPermissions.tsx";

type Choice = { id?: string; label: string };
type Field = {
  key: string;
  name: string;
  type: FieldType;
  choices: Choice[];
  references?: unknown;
  /** Made by the proposal. */ added?: true;
  deleted?: true;
  /** What it is now, where an item changes it. */
  was: { name?: string; type?: FieldType; choices?: Choice[] };
};

/** A table as the proposal leaves it, with what changes of it. */
export type TablePreview = {
  key: string;
  /** Its id, or the reference to the item that makes it. */ table: unknown;
  isNew: boolean;
  /** Its new name, when an item renames it. */ renamed?: string;
  reordered?: true;
  fields: Field[];
  /** The indexes of the items it draws. */ items: number[];
};

/** A key for an id or a reference to what an item makes. */
const keyOf = (ref: unknown): string => {
  const { $item, $field } = (ref ?? {}) as { $item?: number; $field?: string };
  return typeof ref === "string" ? ref : JSON.stringify([$item, $field ?? null]);
};

/** A field made by the proposal, or changed by it as it is now. */
export const changes = (field: Field) => !!field.added || !!field.deleted || Object.keys(field.was).length > 0;

/**
 * The tables a proposal makes or changes, each once with every change of its fields, in the order of the items. An item it
 * can't place (its table or field isn't known, or it names something not the person's) is left out: it shows as any other change.
 */
export function tablePreviews(proposal: ProposalView): TablePreview[] {
  const previews = new Map<string, TablePreview>();
  for (const [id, fields] of Object.entries(proposal.tables ?? {}))
    previews.set(id, {
      key: id,
      table: id,
      isNew: false,
      items: [],
      fields: fields.map((f) => ({ key: f.id, name: f.name, type: f.type, choices: f.choices, references: f.referencesTableId ?? undefined, was: {} })),
    });
  proposal.items.forEach((item, i) => {
    if (item.managersOnly || namesForeign(proposal, i)) return;
    const input = (item.input ?? {}) as { id?: unknown; tableId?: unknown; name?: string; type?: FieldType; choices?: Choice[]; fieldIds?: unknown[] };
    if (item.tool === "tables_create") {
      const table = { $item: i };
      const name: Field = { key: keyOf({ $item: i, $field: "Name" }), name: "Name", type: "text", choices: [], was: {} };
      previews.set(keyOf(table), { key: keyOf(table), table, isNew: true, fields: [name], items: [i] });
      return;
    }
    const ofField = item.tool === "fields_update" || item.tool === "fields_retype" || item.tool === "fields_delete";
    const field = ofField ? [...previews.values()].flatMap((p) => p.fields).find((f) => f.key === keyOf(input.id)) : undefined;
    const preview = field
      ? [...previews.values()].find((p) => p.fields.includes(field))
      : previews.get(keyOf(item.tool === "tables_rename" ? input.id : input.tableId));
    if (!preview) return;
    if (item.tool === "tables_rename") preview.renamed = input.name;
    else if (item.tool === "fields_create")
      preview.fields.push({
        key: keyOf({ $item: i }),
        name: input.name ?? "",
        type: input.type ?? "text",
        choices: input.choices ?? [],
        references: (input as { referencesTableId?: unknown }).referencesTableId,
        ...(preview.isNew ? {} : { added: true }),
        was: {},
      });
    else if (item.tool === "fields_reorder") {
      const order = (input.fieldIds ?? []).map(keyOf);
      const at = (f: Field) => (order.includes(f.key) ? order.indexOf(f.key) : order.length);
      preview.fields.sort((a, b) => at(a) - at(b));
      preview.reordered = true;
    } else if (!field) return;
    else if (item.tool === "fields_delete") field.deleted = true;
    else {
      // What the proposal itself makes has no before.
      const own = preview.isNew || field.added;
      for (const key of ["name", "type", "choices"] as const) {
        if (input[key] === undefined || JSON.stringify(input[key]) === JSON.stringify(field[key])) continue;
        if (!own) field.was = { [key]: field[key], ...field.was };
        Object.assign(field, { [key]: input[key] });
      }
      // A retype drops the reference, and the choices unless it becomes a single select (`retypeIn`).
      if (item.tool === "fields_retype") {
        field.references = undefined;
        if (field.type !== "single-select") field.choices = [];
      }
    }
    preview.items.push(i);
  });
  return [...previews.values()].filter((p) => p.items.length > 0).sort((a, b) => a.items[0]! - b.items[0]!);
}

/** How many fields show before "+N more". */
const SHOWN = 4;

/** The fields shown closed: on an existing table every one that changes, so only unchanged ones are ever folded away. */
export function shownFields({ fields, isNew }: Pick<TablePreview, "fields" | "isNew">): Field[] {
  if (fields.length <= SHOWN + 1) return fields;
  if (isNew) return fields.slice(0, SHOWN);
  // Its first field names its rows: always shown, then unchanged ones while there is room.
  const must = fields.filter((f, i) => changes(f) || i === 0);
  const filler = fields.filter((f) => !must.includes(f)).slice(0, Math.max(0, SHOWN - must.length));
  const shown = fields.filter((f) => must.includes(f) || filler.includes(f));
  return fields.length - shown.length <= 1 ? fields : shown;
}

/** A table drawn as its structure: a column for each field, with what the proposal changes marked. */
export function TableStructure({ table, proposal }: { table: TablePreview; proposal: ProposalView }) {
  const { t } = useTranslation("questions");
  const [all, setAll] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const titleId = useId();
  const detailId = useId();
  const closed = shownFields(table);
  const hidden = table.fields.length - closed.length;
  const detail = table.fields.find((f) => f.key === picked);
  const changed = table.fields.filter(changes).length;
  const name = <TableName table={table.table} items={proposal.items} names={proposal.names} />;
  const irreversible = table.items.filter((i) => IRREVERSIBLE.has(proposal.items[i]!.tool));
  return (
    <PlainRefs value>
      <section aria-labelledby={titleId} className="@container mt-2 mb-5 min-w-0 [overflow-wrap:anywhere]">
        <div className="mb-2 flex flex-wrap items-baseline gap-x-3 px-3">
          <h4 id={titleId} className="text-[0.9375rem] font-semibold">
            {table.renamed === undefined ? name : <bdi>{table.renamed}</bdi>}
          </h4>
          <p className="text-[13px] text-muted">
            {t(table.isNew ? "proposal.structure.new" : "proposal.structure.existing")}
            {table.renamed !== undefined && (
              <>
                {" · "}
                <Trans t={t} i18nKey="proposal.structure.was" components={[name]} />
              </>
            )}
            {" · "}
            {t("proposal.structure.fields", { count: table.fields.length })}
            {changed > 0 && ` · ${t("proposal.structure.changes", { count: changed })}`}
            {table.reordered && ` · ${t("proposal.structure.reordered")}`}
          </p>
        </div>
        <ul
          style={{ "--columns": Math.min(SHOWN + 1, table.fields.length) } as CSSProperties}
          aria-labelledby={titleId}
          className="grid grid-cols-2 gap-y-0.5 overflow-hidden rounded-2xl bg-stripe @lg:grid-cols-[repeat(var(--columns),minmax(0,1fr))]"
          data-focus-inset
        >
          {(all ? table.fields : closed).map((field) => (
            <li key={field.key} className="min-w-0">
              <FieldColumn
                field={field}
                proposal={proposal}
                open={picked === field.key}
                detailId={detailId}
                onToggle={() => setPicked(picked === field.key ? null : field.key)}
              />
            </li>
          ))}
          {hidden > 0 && (
            <li className="min-w-0">
              <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className="group flex h-full w-full cursor-pointer flex-col text-left">
                <span className="flex min-h-11 w-full items-center gap-1.5 bg-soft px-3 text-sm font-semibold text-accent group-hover:bg-selected">
                  <Ellipsis aria-hidden className="size-3.5 shrink-0" />
                  {all ? t("proposal.structure.less") : t("proposal.structure.more", { count: hidden })}
                </span>
                {!all && !table.isNew && <span className="px-3 py-2 text-[13px] text-muted">{t("proposal.structure.unchanged")}</span>}
              </button>
            </li>
          )}
        </ul>
        {detail && <FieldDetail id={detailId} field={detail} />}
        {irreversible.map((i) => (
          <div key={i} className="mt-2 px-3">
            <Sentence item={proposal.items[i]!} items={proposal.items} names={namesAt(proposal.names, proposal.items[i]!)} />
            <Losses item={proposal.items[i]!} />
            <p className="text-[13px] font-medium text-danger">{t("proposal.undone")}</p>
          </div>
        ))}
      </section>
    </PlainRefs>
  );
}

/** One field: its name and what it holds, and for one that changes, how. A button when it has choices to read. */
function FieldColumn({
  field,
  proposal,
  open,
  detailId,
  onToggle,
}: {
  field: Field;
  proposal: ProposalView;
  open: boolean;
  detailId: string;
  onToggle: () => void;
}) {
  const { t } = useTranslation("questions");
  const typeLabel = useFieldTypeLabel();
  const { Icon } = FIELD_TYPE_UI[field.type];
  const marks = [
    field.added && t("proposal.structure.added"),
    field.was.name !== undefined && t("proposal.structure.renamed"),
    field.was.type !== undefined && t("proposal.structure.retyped"),
    field.was.choices !== undefined && t("proposal.structure.rechoiced"),
    field.deleted && t("proposal.structure.deleted"),
  ].filter((mark) => typeof mark === "string");
  const was = (value: string) => (
    <span className="block">
      <Trans t={t} i18nKey="proposal.structure.was" components={[<bdi>{value}</bdi>]} />
    </span>
  );
  const column = (
    <>
      <span
        className={cn(
          "flex min-h-11 w-full items-center gap-1.5 bg-soft px-3 py-2 text-sm font-medium group-hover:bg-selected",
          open && "bg-selected",
          field.added && "bg-success/15",
          field.deleted && "bg-danger/15",
        )}
      >
        <Icon aria-hidden className="size-3.5 shrink-0 text-muted" />
        <span className={cn("min-w-0", field.deleted && "line-through")}>{field.name}</span>
      </span>
      <span className="block px-3 pt-2 pb-3 text-[13px] text-muted">
        {marks.length > 0 && (
          <span className={cn("block font-semibold text-accent", field.added && "text-success", field.deleted && "text-danger")}>{marks.join(" · ")}</span>
        )}
        <span className="block">
          {field.references === undefined ? (
            typeLabel(field.type)
          ) : (
            <Trans
              t={t}
              i18nKey="proposal.structure.rowsOf"
              components={[<TableName table={field.references} items={proposal.items} names={proposal.names} />]}
            />
          )}
          {field.choices.length > 0 && ` · ${t("proposal.structure.choices", { count: field.choices.length })}`}
        </span>
        {field.was.name !== undefined && was(field.was.name)}
        {field.was.type !== undefined && was(typeLabel(field.was.type))}
      </span>
    </>
  );
  return field.choices.length > 0 || field.was.choices ? (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={open ? detailId : undefined}
      onClick={onToggle}
      className="group h-full w-full cursor-pointer text-left"
    >
      {column}
    </button>
  ) : (
    column
  );
}

/** A field's choices, whole, with the ones it has now when they change. */
function FieldDetail({ id, field }: { id: string; field: Field }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const list = (choices: Choice[]) => (choices.length ? format.list(choices.map((c) => c.label)) : t("proposal.none"));
  return (
    <div id={id} className="mt-1.5 rounded-xl bg-stripe p-3 text-sm">
      <p className="font-semibold">{field.name}</p>
      {field.was.choices && (
        <p>
          <span className="text-muted">{t("proposal.was")} </span>
          {list(field.was.choices)}
        </p>
      )}
      <p>
        <span className="text-muted">{field.was.choices ? t("proposal.becomes") : t("proposal.labelsOf.fields_create.choices")} </span>
        {list(field.choices)}
      </p>
    </div>
  );
}
