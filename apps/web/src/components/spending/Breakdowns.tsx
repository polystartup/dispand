import { ChevronRight } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import type { api } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import type { MonthReads } from "./BudgetTables.tsx";
import { rateText } from "./Prices.tsx";
import { type Spend, SpendAmount } from "./ThisMonth.tsx";
import { cell, SpendingSection, SpendingTable } from "./Table.tsx";

type Prices = Awaited<ReturnType<typeof api.spending.prices>>;

/**
 * This month by agent: each agent's spend, which opens to its triggers and the rest of its work
 * (chats, consults, workflow steps), and the Stems as one row once it covers enough people that no
 * one's can be told apart; until then, the reader's own Stem.
 */
export function ByAgent({ month }: { month: MonthReads }) {
  const { t } = useTranslation("spending");
  const [open, setOpen] = useState<string[]>([]);
  const { byAgent, stem } = month;
  const stemRow = stem.total
    ? { key: "stem", label: t("byAgent.stem", { count: stem.people }), spend: stem.total }
    : stem.own
      ? { key: "stem", label: t("byAgent.ownStem"), spend: stem.own }
      : null;
  if (byAgent.length === 0 && !stemRow) return null;
  const row = (key: string, label: ReactNode, spend: Spend, nested = false) => (
    <tr key={key}>
      <th scope="row" className={`${cell} font-normal ${nested ? "pl-9 text-muted" : ""}`}>
        {label}
      </th>
      <td className={cell}>
        <SpendAmount spend={spend} />
      </td>
    </tr>
  );
  return (
    <SpendingSection id="spending-by-agent" title={t("byAgent.title")}>
      <SpendingTable labelledBy="spending-by-agent" head={[t("byAgent.agent"), t("spend")]}>
        {byAgent.map((agent) => {
          const key = agent.agentId ?? `name:${agent.name}`;
          const name = agent.agentId === null && !agent.name ? t("byAgent.noAgent") : agent.deleted ? t("deleted", { name: agent.name }) : agent.name;
          const expanded = open.includes(key);
          const toggle = (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setOpen(expanded ? open.filter((k) => k !== key) : [...open, key])}
              className="-my-2 inline-flex min-h-11 items-center gap-1 text-left hover:text-fg"
            >
              <ChevronRight size={14} aria-hidden className={expanded ? "rotate-90 transition" : "transition"} />
              {name}
            </button>
          );
          const other = agent.other.estimatedMicros + agent.other.subscriptionMicros > 0;
          return (
            <Fragment key={key}>
              {row(key, agent.triggers.length > 0 ? toggle : name, agent.spend)}
              {expanded && agent.triggers.map((tr) => row(`${key}/${tr.triggerId}`, tr.deleted ? t("deleted", { name: tr.name }) : tr.name, tr.spend, true))}
              {expanded && other && row(`${key}/other`, t("byAgent.other"), agent.other, true)}
            </Fragment>
          );
        })}
        {stemRow && row(stemRow.key, stemRow.label, stemRow.spend)}
      </SpendingTable>
    </SpendingSection>
  );
}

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
    <SpendingSection id="spending-by-model" title={t("byModel.title")}>
      <SpendingTable labelledBy="spending-by-model" head={[t("byModel.model"), t("byModel.tokens"), t("spend")]}>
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
            <td className={cell}>
              {t("byModel.tokenValues", { input: tokens(m.inputTokens), cached: tokens(m.cachedTokens), output: tokens(m.outputTokens) })}
            </td>
            <td className={cell}>
              <SpendAmount spend={m.spend} />
            </td>
          </tr>
        ))}
      </SpendingTable>
    </SpendingSection>
  );
}
