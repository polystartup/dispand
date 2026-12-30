import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RadioGroup } from "radix-ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { amountText, MAX_CENTS, MoneyInput, parseCents } from "../spending/MoneyInput.tsx";
import { FormField } from "./parts.tsx";
import { useCan } from "../../lib/can.ts";

/** A model's price on a harness, as `spending.prices` lists it. */
export type SavedPrice = Awaited<ReturnType<typeof api.spending.prices>>[number]["models"][number];
type Rates = SavedPrice["rates"];
const RATES = ["input", "output", "cacheRead", "cacheWrite"] as const;

/** What the form says of the price: the list's, its own four rates (as typed), or that the endpoint doesn't charge. */
export type PriceChoice = { kind: "list" } | { kind: "free" } | { kind: "rates"; rates: Record<keyof Rates, string> };

/** The saved price of `model` on harness `harnessId`, once read; none for a harness not saved yet. */
export function useSavedPrice(harnessId: string | undefined, model: string): SavedPrice | undefined {
  const prices = useQuery({ ...orpc.spending.prices.queryOptions(), enabled: !!harnessId });
  return prices.data?.find((h) => h.id === harnessId)?.models.find((m) => m.model === model);
}

/** A typed rate in millionths of a dollar per million tokens: dollars with up to six decimals after a "." or a ",", up to a million dollars as the server takes; null otherwise. */
export function parseMicros(text: string): number | null {
  const parts = /^\s*(\d{1,7})(?:[.,](\d{1,6}))?\s*$/.exec(text);
  const micros = parts ? Number(parts[1]) * 1_000_000 + Number((parts[2] ?? "").padEnd(6, "0")) : null;
  return micros !== null && micros <= 1_000_000_000_000 ? micros : null;
}

/** The form's choice for a saved price, its rates written in `language`. */
export function choiceOf(saved: SavedPrice | undefined, language: string): PriceChoice {
  if (saved?.free) return { kind: "free" };
  if (!saved?.set) return { kind: "list" };
  const decimal = new Intl.NumberFormat(language).formatToParts(1.5).find((p) => p.type === "decimal")!.value;
  const text = (micros: number) => String(micros / 1_000_000).replace(".", decimal);
  return {
    kind: "rates",
    rates: {
      input: text(saved.rates.input),
      output: text(saved.rates.output),
      cacheRead: text(saved.rates.cacheRead),
      cacheWrite: text(saved.rates.cacheWrite),
    },
  };
}

/** What a choice sends to `spending.setPrice`, or undefined while a rate isn't one. */
export function priceInput(choice: PriceChoice) {
  if (choice.kind === "list") return null;
  if (choice.kind === "free") return { free: true as const };
  const [input, output, cacheRead, cacheWrite] = RATES.map((r) => parseMicros(choice.rates[r]));
  return input == null || output == null || cacheRead == null || cacheWrite == null ? undefined : { input, output, cacheRead, cacheWrite };
}

/** The workspace's monthly budget while no person has set or removed it, which the form offers: $50. */
const DEFAULT_BUDGET_CENTS = 5000;

/**
 * What a cloud harness's form asks about spending, of whoever manages the workspace: its monthly
 * budget while no person has set or removed it (saving the form sets it), and an OpenAI-compatible
 * endpoint's prices for its model. A harness pointed at another provider or address starts from the
 * list price: what was said of the old endpoint isn't said of the new one (the server drops it).
 */
export function useSpendingAsks(harness: { id: string; kind: string; baseUrl?: string } | undefined, kind: string, baseUrl: string, model: string) {
  const harnessId = harness?.id;
  const repointed = !!harness && (kind !== harness.kind || baseUrl.trim() !== (harness.baseUrl ?? ""));
  const { i18n } = useTranslation();
  const manages = useCan("budgets");
  const spending = useQuery({ ...orpc.spending.workspace.queryOptions(), enabled: manages });
  const askBudget = manages && spending.data?.budgetSet === false;
  const [budget, setBudget] = useState(() => amountText(DEFAULT_BUDGET_CENTS, i18n.language));
  const budgetCents = parseCents(budget);
  const savedHere = useSavedPrice(harnessId, model);
  const saved = repointed ? undefined : savedHere;
  // A choice the manager made, for the provider, address and model it was made for: another target starts from its own price.
  const target = [kind, baseUrl.trim(), model].join("\n");
  const [typed, setTyped] = useState<{ target: string; choice: PriceChoice } | null>(null);
  const chosen = typed?.target === target ? typed.choice : null;
  const setPrice = (choice: PriceChoice) => setTyped({ target, choice });
  const price = chosen ?? choiceOf(saved, i18n.language);
  const priced = kind === "openai-compatible" && manages ? priceInput(price) : null;
  const queryClient = useQueryClient();
  // Made by this form before a later step of its save failed: saved again, it is updated, never made twice.
  const [madeId, setMadeId] = useState<string>();
  const [writing, setWriting] = useState(false);
  const writeBudget = () => (askBudget && budgetCents !== null ? api.spending.setBudget({ scope: "workspace", cents: budgetCents }) : undefined);
  // The model's price once its harness is saved, only as the manager chose it here: a save never replays a price it read.
  const writePrice = (savedId: string, savedModel: string) =>
    kind === "openai-compatible" && manages && chosen && priced !== undefined
      ? api.spending.setPrice({ harnessId: savedId, model: savedModel, price: priced })
      : undefined;
  return {
    manages,
    askBudget,
    budget,
    setBudget,
    budgetCents,
    saved,
    price,
    setPrice,
    priced,
    valid: !(askBudget && budgetCents === null) && priced !== undefined,
    /** Whether this form made the harness already (a later step failed): saved again, it is updated. */
    made: madeId !== undefined,
    // Writing, or still reading whether the budget is to be asked for.
    busy: writing || (manages && spending.isPending),
    /**
     * Saves the harness (`create`, or `update` once it exists) with the budget, in one tick so both
     * name the workspace the tab is in as it is saved, then its model's price, which needs its id.
     */
    async save<H extends { id: string }>(write: { create: () => Promise<H>; update: (id: string) => Promise<H> }, savedModel: string): Promise<H> {
      const id = harnessId ?? madeId;
      setWriting(true);
      try {
        const [harnessWrite, budgetWrite] = await Promise.allSettled([id ? write.update(id) : write.create(), writeBudget()]);
        if (harnessWrite.status === "rejected") throw harnessWrite.reason;
        const result = harnessWrite.value;
        // Made, whatever else failed: saved again, it is updated.
        if (!id) setMadeId(result.id);
        if (budgetWrite.status === "rejected") throw budgetWrite.reason;
        await writePrice(id ?? result.id, savedModel);
        void queryClient.invalidateQueries({ queryKey: orpc.spending.key() });
        return result;
      } finally {
        setWriting(false);
      }
    },
  };
}

/** The monthly budget field the form shows while it asks for it, prefilled with $50. */
export function BudgetAsk({ asks, attempted }: { asks: ReturnType<typeof useSpendingAsks>; attempted: boolean }) {
  const { t } = useTranslation("harnesses");
  const format = useFormat();
  if (!asks.askBudget) return null;
  return (
    <FormField
      label={t("cloud.budget")}
      htmlFor="harness-budget"
      hint={t("cloud.budgetHint", { amount: format.money.limit(DEFAULT_BUDGET_CENTS) })}
      error={attempted && asks.budgetCents === null ? t("cloud.invalidBudget", { max: format.money.limit(MAX_CENTS) }) : undefined}
    >
      <MoneyInput id="harness-budget" value={asks.budget} onChange={asks.setBudget} />
    </FormField>
  );
}

/**
 * The prices of an OpenAI-compatible harness's model: the list's (the dearest list price for a model
 * it doesn't have), its own four rates, or "This endpoint doesn't charge". Members read them.
 */
export function HarnessPrice({ model, asks, attempted }: { model: string; asks: ReturnType<typeof useSpendingAsks>; attempted: boolean }) {
  const { saved, manages, price: choice, setPrice: onChange } = asks;
  const invalid = attempted && asks.priced === undefined;
  const { t, i18n } = useTranslation("harnesses");
  const money = (micros: number) =>
    new Intl.NumberFormat(i18n.language, {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: micros % 1_000_000 ? 2 : 0,
      maximumFractionDigits: 6,
    }).format(micros / 1_000_000);
  const label = t("cloud.prices", { model });
  const listed = saved?.notSet
    ? t("cloud.priceNotSet", { input: money(saved.rates.input), output: money(saved.rates.output) })
    : saved && !saved.set
      ? t("cloud.priceValues", {
          input: money(saved.rates.input),
          output: money(saved.rates.output),
          cacheRead: money(saved.rates.cacheRead),
          cacheWrite: money(saved.rates.cacheWrite),
        })
      : t("cloud.priceListHint");
  if (!manages)
    return (
      <div>
        <p className="mb-1.5 text-[13px] font-medium text-muted">{label}</p>
        <p className="text-[14px]">
          {saved?.free
            ? t("cloud.priceFree")
            : saved?.set
              ? t("cloud.priceValues", {
                  input: money(saved.rates.input),
                  output: money(saved.rates.output),
                  cacheRead: money(saved.rates.cacheRead),
                  cacheWrite: money(saved.rates.cacheWrite),
                })
              : listed}
        </p>
      </div>
    );
  const kinds = [
    { kind: "list", label: t("cloud.priceList") },
    { kind: "rates", label: t("cloud.priceRates") },
    { kind: "free", label: t("cloud.priceFree") },
  ] as const;
  return (
    <fieldset>
      <legend className="mb-1.5 text-[13px] font-medium text-muted">{label}</legend>
      <RadioGroup.Root
        aria-label={label}
        value={choice.kind}
        onValueChange={(kind) =>
          onChange(
            kind === "rates"
              ? { kind: "rates", rates: choice.kind === "rates" ? choice.rates : { input: "", output: "", cacheRead: "", cacheWrite: "" } }
              : { kind: kind as "list" | "free" },
          )
        }
        className="grid gap-1 rounded-xl bg-active p-1"
      >
        {kinds.map((k) => (
          <RadioGroup.Item
            key={k.kind}
            value={k.kind}
            className="min-h-11 rounded-lg px-3 py-1.5 text-left text-[13px] font-medium text-muted transition hover:text-fg data-[state=checked]:bg-surface data-[state=checked]:text-fg data-[state=checked]:shadow-card"
          >
            {k.label}
          </RadioGroup.Item>
        ))}
      </RadioGroup.Root>
      {choice.kind === "list" && <p className="mt-1.5 text-[12px] text-faint">{listed}</p>}
      {choice.kind === "rates" && (
        <div className="mt-3 grid grid-cols-2 gap-3">
          {RATES.map((r) => (
            <FormField key={r} label={t(`cloud.rate.${r}`)} htmlFor={`harness-rate-${r}`}>
              <MoneyInput
                id={`harness-rate-${r}`}
                value={choice.rates[r]}
                onChange={(value) => onChange({ kind: "rates", rates: { ...choice.rates, [r]: value } })}
                aria-invalid={parseMicros(choice.rates[r]) === null}
              />
            </FormField>
          ))}
        </div>
      )}
      {invalid && (
        <p role="alert" className="mt-1.5 text-[13px] text-danger">
          {t("cloud.invalidPrice")}
        </p>
      )}
    </fieldset>
  );
}
