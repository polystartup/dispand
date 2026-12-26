import type { FieldSchema } from "@dispand/domain/data/fields";
import { Check } from "lucide-react";
import { type ComponentProps, type KeyboardEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Sheet, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { useFormat } from "../../lib/format.ts";
import { PhoneSheetContent, usePhone } from "../assistant/PhoneSettings.tsx";
import { type Measure, MEASURES, type Total, type Totals } from "./use-totals.ts";

const NONE = "none";
const OPTIONS = [NONE, ...MEASURES] as const;
/** The most decimals every browser's `Intl` takes. */
const MAX_DECIMALS = 20;

type CellProps = { field: FieldSchema; total?: Total; onChoose: (measure: Measure | null) => void };

/** A number column's total: one button that says the figure and opens the menu of measures, a sheet on a phone. */
function TotalCell({ field, total, onChoose, className, ...props }: CellProps & Omit<ComponentProps<"button">, "children">) {
  const { t } = useTranslation("data");
  const { decimal } = useFormat();
  const phone = usePhone();
  const [open, setOpen] = useState(false);
  const { name } = field;
  const measure = total && t(`total.${total.measure}`);
  const { value = null, decimals = 0 } = total?.figure ?? {};
  const figure = value === null ? null : decimal(value, { maximumFractionDigits: Math.min(decimals + (total?.measure === "average" ? 2 : 0), MAX_DECIMALS) });
  let label = t("total.cellNone", { name });
  if (total?.loading) label = t("total.cellLoading", { name });
  else if (total) label = t("total.cellLabel", { name, measure, value: figure ?? (total.failed ? "—" : t("summary.noValue")) });
  const button = (
    <button
      type="button"
      aria-label={label}
      aria-busy={total?.loading || undefined}
      className={cn("-mx-1 flex h-12 w-50 items-center justify-end gap-1.5 rounded-md px-1 tabular-nums hover:bg-hover", className)}
      {...props}
    >
      {total ? (
        <>
          <span className="shrink-0 text-[13px] text-muted">{measure}</span> <span className="truncate">{total.loading ? "…" : (figure ?? "—")}</span>
        </>
      ) : (
        <span className="text-[13px] text-faint">{t("total.label")}</span>
      )}
    </button>
  );
  const chosen = total?.measure ?? NONE;
  const choose = (option: string) => onChoose(option === NONE ? null : (option as Measure));
  if (phone)
    return (
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>{button}</SheetTrigger>
        <PhoneSheetContent column={null} onBack={() => {}}>
          <SheetTitle className="truncate px-4 pt-4 text-base">{name}</SheetTitle>
          <div role="radiogroup" aria-label={name} className="p-2">
            {OPTIONS.map((option) => (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={option === chosen}
                className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-[15px] hover:bg-hover"
                onClick={() => {
                  choose(option);
                  setOpen(false);
                }}
              >
                <span className="flex-1">{t(`total.${option}`)}</span>
                {option === chosen && <Check aria-hidden className="size-4 text-accent" />}
              </button>
            ))}
          </div>
        </PhoneSheetContent>
      </Sheet>
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={chosen} onValueChange={choose}>
          {OPTIONS.map((option) => (
            <DropdownMenuRadioItem key={option} value={option}>
              {t(`total.${option}`)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Moves the focus to the total of the column `col`, if it has one. */
export const focusTotal = (grid: HTMLTableElement | null, col: number) => grid?.querySelector<HTMLElement>(`[data-total="${col}"]`)?.focus();

type RowProps = { fields: FieldSchema[]; totals: Totals; rowIndex: number; readOnly: boolean; onUp: (col: number) => void; onFocus: () => void };

/**
 * The grid's last line: a total under each number column, none without one. One Tab stop, the total
 * last reached: Left and Right go from one to the next, Up goes back to the rows (`onUp`).
 */
export function TotalRow({ fields, totals: { offered, totals, choose, noticeId }, rowIndex, readOnly, onUp, onFocus }: RowProps) {
  const [reached, setReached] = useState<string | null>(null);
  const numbers = fields.flatMap((f, col) => (f.type === "number" ? [{ id: f.id, col }] : []));
  const stop = numbers.find((n) => n.id === reached) ?? numbers[0];
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, col: number) => {
    const at = numbers.findIndex((n) => n.col === col);
    const next = e.key === "ArrowRight" ? numbers[at + 1] : e.key === "ArrowLeft" ? numbers[at - 1] : undefined;
    if (e.key === "ArrowUp") onUp(col);
    else if (next) focusTotal(e.currentTarget.closest("table"), next.col);
    else return;
    e.preventDefault();
  };
  if (!offered) return null;
  return (
    <tfoot data-focus-inset>
      <tr aria-rowindex={rowIndex} className="bg-soft">
        <td className="h-12 w-[6.5rem] bg-inherit @xl:sticky @xl:left-0 @xl:z-[5]" />
        {fields.map((field, col) => {
          const total = totals.get(field.id);
          return (
            <td key={field.id} className={cn("h-12 bg-inherit px-2", col === 0 && "@xl:sticky @xl:left-[6.5rem] @xl:z-[5]")}>
              {field.type === "number" && (
                <TotalCell
                  field={field}
                  total={total}
                  onChoose={(measure) => choose(field.id, measure)}
                  data-total={col}
                  tabIndex={field.id === stop?.id ? 0 : -1}
                  aria-describedby={total?.failed ? noticeId : undefined}
                  onFocus={() => {
                    setReached(field.id);
                    onFocus();
                  }}
                  onKeyDown={(e) => onKeyDown(e, col)}
                />
              )}
            </td>
          );
        })}
        {!readOnly && <td className="h-12 bg-inherit" />}
      </tr>
    </tfoot>
  );
}

/** Why a figure is missing or old, in one line under the grid. */
export function TotalsNotice({ totals: { notice, noticeId } }: { totals: Totals }) {
  if (!notice) return null;
  return (
    <p id={noticeId} role={notice.announced ? "status" : undefined} className="text-[13px] text-muted">
      {notice.text}
    </p>
  );
}
