import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/** The most an amount field takes, in cents: a million dollars, as the server does. */
export const MAX_CENTS = 100_000_000;

/** How `language` writes US dollars: its sign, and whether it comes before the amount ("$10") or after ("10 $US"). */
export function currencyOf(language: string): { sign: string; before: boolean } {
  const parts = new Intl.NumberFormat(language, { style: "currency", currency: "USD" }).formatToParts(1);
  const at = (type: string) => parts.findIndex((p) => p.type === type);
  return { sign: parts[at("currency")]!.value, before: at("currency") < at("integer") };
}

/** Cents as an amount field holds them, with `language`'s decimal separator and no grouping: "180", "9,50". */
export function amountText(cents: number, language: string): string {
  const decimal = new Intl.NumberFormat(language).formatToParts(1.5).find((p) => p.type === "decimal")!.value;
  return (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100)).replace(".", decimal);
}

/** A typed amount in cents: whole dollars with up to two decimals after a "." or a ","; null when it is none, or above the most. */
export function parseCents(text: string): number | null {
  const parts = /^\s*(\d{1,9})(?:[.,](\d{1,2}))?\s*$/.exec(text);
  if (!parts) return null;
  const cents = Number(parts[1]) * 100 + Number((parts[2] ?? "").padEnd(2, "0"));
  return cents <= MAX_CENTS ? cents : null;
}

/**
 * An amount in US dollars: the sign stays outside the editable value, where the page's language
 * puts it, and phones show a decimal keyboard. Its label is the field's.
 */
export function MoneyInput({
  value,
  onChange,
  className,
  ...props
}: Omit<ComponentProps<typeof Input>, "value" | "onChange"> & { value: string; onChange: (value: string) => void }) {
  const { i18n } = useTranslation();
  const { sign, before } = currencyOf(i18n.language);
  const shown = <span className="text-[14px] text-muted">{sign}</span>;
  return (
    <div className="flex items-center gap-1.5">
      {before && shown}
      <Input {...props} inputMode="decimal" autoComplete="off" value={value} onChange={(e) => onChange(e.target.value)} className={cn("w-32", className)} />
      {!before && shown}
    </div>
  );
}
