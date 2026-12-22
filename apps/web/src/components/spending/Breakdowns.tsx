import { useTranslation } from "react-i18next";
import type { api } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import type { MonthReads } from "./BudgetTables.tsx";
import { rateText } from "./Prices.tsx";
import { SpendAmount } from "./ThisMonth.tsx";
import { cell, SpendingTable } from "./Table.tsx";

type Prices = Awaited<ReturnType<typeof api.spending.prices>>;

/**
 * This month by harness and model: spend, and tokens in (of which cached) and out. A model whose
 * price isn't set says it is estimated at the rates it counts at; a plan login's row is subscription
 * use; a call priced from its size says so.
 */
export function ByModel({ byModel, prices }: { byModel: MonthReads["byModel"]; prices: Prices }) {
  const { t, i18n } = useTranslation("spending");
  const format = useFormat();
  if (byModel.length === 0) return null;
  const tokens = (n: number) => format.number(n, { notation: "compact", maximumFractionDigits: 1 });
  // The rates an unpriced model counts at, from its harness's prices while it is still unpriced; a CLI
  // harness's model, or one priced since its calls were counted, has no rates to tell here.
  const notSet = (harnessId: string | null, model: string) => {
    const price = prices.find((h) => h.id === harnessId)?.models.find((m) => m.model === model);
    return price?.notSet
      ? t("byModel.notSet", { input: rateText(price.rates.input, i18n.language), output: rateText(price.rates.output, i18n.language) })
      : t("byModel.notSetDearest");
  };
  return (
    <SpendingTable label={t("byModel.title")} head={[t("byModel.model"), t("byModel.tokens"), t("spend")]}>
      {byModel.map((m) => (
        <tr key={`${m.harnessId}/${m.model}/${m.planLogin}`}>
          <th scope="row" className={`${cell} font-normal`}>
            {m.harnessName ? t("byModel.named", { harness: m.harnessName, model: m.model }) : m.model}
            {[m.notSet && notSet(m.harnessId, m.model), m.planLogin && t("byModel.subscription"), m.sizeEstimated && t("byModel.sizeEstimated")]
              .filter((label): label is string => !!label)
              .map((label) => (
                <span key={label} className="block text-[12px] text-muted">
                  {label}
                </span>
              ))}
          </th>
          <td className={cell}>{t("byModel.tokenValues", { input: tokens(m.inputTokens), cached: tokens(m.cachedTokens), output: tokens(m.outputTokens) })}</td>
          <td className={cell}>
            <SpendAmount spend={m.spend} />
          </td>
        </tr>
      ))}
    </SpendingTable>
  );
}
