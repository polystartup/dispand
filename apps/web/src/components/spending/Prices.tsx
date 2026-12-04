import { useMutation, useQueryClient } from "@tanstack/react-query";
import { RadioGroup } from "radix-ui";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { api, orpc } from "../../lib/api.ts";
import { choiceOf, parseMicros, type PriceChoice, priceInput, type SavedPrice } from "../settings/HarnessPrice.tsx";
import { FormField } from "../settings/parts.tsx";
import { MoneyInput } from "./MoneyInput.tsx";
import { cell, SpendingSection } from "./Table.tsx";

type Harness = Awaited<ReturnType<typeof api.spending.prices>>[number];
const RATES = ["input", "output", "cacheRead", "cacheWrite"] as const;

/** A rate in millionths of a dollar per million tokens, as `language` writes dollars: "$4", "$0.20", "$0.125". */
export function rateText(micros: number, language: string) {
  return new Intl.NumberFormat(language, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: micros % 1_000_000 ? 2 : 0,
    maximumFractionDigits: 6,
  }).format(micros / 1_000_000);
}

/**
 * Prices, per cloud harness: each model's four rates, those whose price isn't set first, estimated
 * at the rates they count at. A manager sets a model's own prices, takes the list price back, or
 * says an OpenAI-compatible endpoint doesn't charge; members read them.
 */
export function Prices({ prices, manages }: { prices: Harness[]; manages: boolean }) {
  const { t, i18n } = useTranslation(["spending", "harnesses"]);
  const [editing, setEditing] = useState<{ harness: Harness; price: SavedPrice } | null>(null);
  // The button that opened the editor, which gets the focus back when it closes.
  const opener = useRef<HTMLButtonElement | null>(null);
  if (prices.length === 0) return null;
  const rate = (micros: number) => rateText(micros, i18n.language);
  return (
    <SpendingSection id="spending-prices" title={t("prices.title")}>
      <div className="space-y-5">
        {prices.map((harness) => (
          <div key={harness.id}>
            <h3 className="mb-1 text-[15px] font-medium">{harness.name}</h3>
            <div className="overflow-x-auto">
              <table aria-label={t("prices.of", { harness: harness.name })} className="w-full border-separate border-spacing-0 text-[14px]">
                <thead>
                  <tr>
                    {[t("prices.model"), ...RATES.map((r) => t(`harnesses:cloud.rate.${r}`))].map((h) => (
                      <th key={h} scope="col" className={`${cell} text-[13px] font-medium text-muted`}>
                        {h}
                      </th>
                    ))}
                    {manages && (
                      <th scope="col" className={cell}>
                        <span className="sr-only">{t("budgets.change")}</span>
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {harness.models.map((m) => (
                    <tr key={m.model}>
                      <th scope="row" className={`${cell} font-normal`}>
                        {m.model}
                        {m.notSet && (
                          <span className="block text-[12px] text-muted">
                            {t("harnesses:cloud.priceNotSet", { input: rate(m.rates.input), output: rate(m.rates.output) })}
                          </span>
                        )}
                      </th>
                      {m.free ? (
                        <td colSpan={RATES.length} className={cell}>
                          {t("harnesses:cloud.priceFree")}
                        </td>
                      ) : (
                        RATES.map((r) => (
                          <td key={r} className={cell}>
                            {m.notSet ? "—" : rate(m.rates[r])}
                          </td>
                        ))
                      )}
                      {manages && (
                        <td className={cell}>
                          <Button
                            variant="outline"
                            size="sm"
                            aria-label={t(m.notSet ? "prices.setOf" : "prices.editOf", { model: m.model, harness: harness.name })}
                            onClick={(e) => {
                              opener.current = e.currentTarget;
                              setEditing({ harness, price: m });
                            }}
                          >
                            {t(m.notSet ? "prices.set" : "prices.edit")}
                          </Button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))}
      </div>
      <Dialog open={!!editing} onOpenChange={(open) => !open && setEditing(null)}>
        {/* Made afresh for each model, from its saved price. */}
        {editing && (
          <PriceEditor
            key={`${editing.harness.id}/${editing.price.model}`}
            {...editing}
            // Closes this editor only: a save that ends once another model's editor is open leaves that one.
            onDone={() => setEditing((open) => (open === editing ? null : open))}
            onClosed={() => opener.current?.focus()}
          />
        )}
      </Dialog>
    </SpendingSection>
  );
}

/** A model's prices on its harness: the list's (taken back once it had its own), its own four rates, or, on an OpenAI-compatible endpoint, none. */
function PriceEditor({ harness, price, onDone, onClosed }: { harness: Harness; price: SavedPrice; onDone: () => void; onClosed: () => void }) {
  const { t, i18n } = useTranslation(["spending", "harnesses"]);
  const [choice, setChoice] = useState<PriceChoice>(() => choiceOf(price, i18n.language));
  const [attempted, setAttempted] = useState(false);
  const queryClient = useQueryClient();
  const priced = priceInput(choice);
  const save = useMutation({
    mutationFn: (sent: NonNullable<typeof priced> | null) => api.spending.setPrice({ harnessId: harness.id, model: price.model, price: sent }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.spending.key() });
      onDone();
    },
  });
  const kinds = [
    { kind: "list", label: price.set ? t("prices.reset") : t("harnesses:cloud.priceList") },
    { kind: "rates", label: t("harnesses:cloud.priceRates") },
    ...(harness.kind === "openai-compatible" ? [{ kind: "free", label: t("harnesses:cloud.priceFree") }] : []),
  ] as const;
  const title = t("harnesses:cloud.prices", { model: price.model });
  return (
    <DialogContent
      aria-describedby={undefined}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        onClosed();
      }}
    >
      <DialogTitle>{title}</DialogTitle>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          setAttempted(true);
          if (priced !== undefined) save.mutate(priced);
        }}
      >
        <RadioGroup.Root
          aria-label={title}
          value={choice.kind}
          onValueChange={(kind) =>
            setChoice(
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
        {choice.kind === "rates" && (
          <div className="grid grid-cols-2 gap-3">
            {RATES.map((r) => (
              <FormField key={r} label={t(`harnesses:cloud.rate.${r}`)} htmlFor={`price-rate-${r}`}>
                <MoneyInput
                  id={`price-rate-${r}`}
                  value={choice.rates[r]}
                  onChange={(value) => setChoice({ kind: "rates", rates: { ...choice.rates, [r]: value } })}
                  aria-invalid={attempted && parseMicros(choice.rates[r]) === null}
                />
              </FormField>
            ))}
          </div>
        )}
        {attempted && priced === undefined && (
          <p role="alert" className="text-[13px] text-danger">
            {t("harnesses:cloud.invalidPrice")}
          </p>
        )}
        {save.error && (
          <p role="alert" className="text-[13px] text-danger">
            {save.error.message}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button type="button" variant="outline">
              {t("prices.cancel")}
            </Button>
          </DialogClose>
          <Button type="submit" disabled={save.isPending}>
            {t("prices.save")}
          </Button>
        </div>
      </form>
    </DialogContent>
  );
}
