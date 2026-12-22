import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { cliLabels } from "../settings/parts.tsx";
import { rangeOf } from "./days.ts";
import { PlanLimits } from "./PlanLimits.tsx";
import { cell, numberCell, SpendingFold, SpendingTable } from "./Table.tsx";

type Shares = Awaited<ReturnType<typeof api.spending.shares>>;
type Part = Shares["total"];

const PERCENT = { style: "percent", maximumFractionDigits: 1 } as const;
const COMPACT = { notation: "compact", maximumFractionDigits: 1 } as const;
const tokensOf = (p: Part) => p.inputTokens + p.outputTokens;

/**
 * Subscription usage: this month's work on Claude and ChatGPT subscriptions in this workspace,
 * personal and shared, as shares of its value at list price, by person then by subscription.
 * None of it is charged; only shared plans count toward the budget. The server names people
 * only to whoever may see them: a member gets their own row and the rest as one.
 */
export function SubscriptionUsage({ timeZone }: { timeZone: string }) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const read = useQuery(orpc.spending.shares.queryOptions({ input: rangeOf("month", timeZone) }));
  const shares = read.data;
  return (
    <SpendingFold
      id="spending-subscriptions"
      title={t("shares.title")}
      brief={
        shares
          ? t("shares.brief", { tokens: format.number(tokensOf(shares.total), COMPACT), value: format.money.spend(shares.total.valueMicros) })
          : read.isError
            ? t("shares.failedBrief")
            : ""
      }
    >
      {read.isError && !shares ? (
        <p role="alert" className="text-[14px] text-danger">
          {t("shares.failed")}
        </p>
      ) : shares ? (
        <ShareRows shares={shares} />
      ) : (
        <p className="text-[14px] text-muted">{t("shares.reading")}</p>
      )}
      <PlanLimits />
    </SpendingFold>
  );
}

function ShareRows({ shares }: { shares: Shares }) {
  const { t } = useTranslation("spending");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setOpen((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  if (shares.total.calls === 0) return <p className="mb-4 text-[14px] text-muted">{t("shares.none")}</p>;
  return (
    <>
      <p className="mb-3 text-[14px] text-muted">{t("shares.text")}</p>
      <SpendingTable label={t("shares.table")} head={[t("shares.usedBy"), t("shares.share"), t("shares.tokens"), t("shares.value")]}>
        <PartRow name={t("shares.total")} part={shares.total} strong />
        {shares.people.map((p) => (
          <PersonRows key={p.userId} person={p} open={open.has(p.userId)} toggle={() => toggle(p.userId)} />
        ))}
        {shares.others && <PartRow name={t("shares.others")} part={shares.others} />}
        {shares.former && <PartRow name={t("shares.former")} part={shares.former} />}
        <PartRow name={t("shares.shared")} note={t("shares.sharedNote")} part={shares.shared} />
        {shares.unknown.calls > 0 && <PartRow name={t("shares.unknown")} note={t("shares.unknownNote")} part={shares.unknown} />}
      </SpendingTable>
    </>
  );
}

function PersonRows({ person, open, toggle }: { person: Shares["people"][number]; open: boolean; toggle: () => void }) {
  const { t } = useTranslation("spending");
  const name = person.me ? t("shares.you", { name: person.name }) : person.name;
  return (
    <>
      <PartRow
        name={
          <button
            type="button"
            aria-expanded={open}
            onClick={toggle}
            className="-mx-1 inline-flex min-h-11 items-center gap-1 rounded-md px-1 text-left hover:bg-hover"
          >
            <ChevronRight aria-hidden className={`size-4 shrink-0 transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`} />
            {name}
          </button>
        }
        part={person}
        middle
      />
      {open &&
        person.enrollments.map((e) => (
          <PartRow
            key={e.enrollmentId}
            indent
            name={e.runnerName ? t("planLimits.account", { cli: cliLabels[e.harness], runner: e.runnerName }) : cliLabels[e.harness]}
            note={e.live ? undefined : t("shares.signedOut")}
            part={e}
          />
        ))}
    </>
  );
}

/** One row: its share of the value, tokens and value. A share with no priced use is said, never 0%. */
function PartRow({
  name,
  note,
  part,
  strong,
  indent,
  middle,
}: {
  name: React.ReactNode;
  note?: string;
  part: Part;
  strong?: boolean;
  indent?: boolean;
  /** Its name is a button, taller than a line: the figures sit level with its words. */
  middle?: boolean;
}) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  return (
    <tr className={`${strong ? "font-medium" : ""} ${middle ? "[&>*]:align-middle" : ""}`}>
      <th scope="row" className={`${cell} ${strong ? "" : "font-normal"} ${indent ? "pl-9" : ""}`}>
        {name}
        {note && <span className="block text-[12px] text-muted">{note}</span>}
        {part.unpricedCalls > 0 && <span className="block text-[12px] text-warning">{t("usage.unpriced", { count: part.unpricedCalls })}</span>}
        {part.unvaluedCalls > 0 && <span className="block text-[12px] text-muted">{t("shares.unvalued", { count: part.unvaluedCalls })}</span>}
      </th>
      <td className={numberCell}>
        {part.share === null ? <span className="whitespace-normal text-muted">{t("shares.noShare")}</span> : format.number(part.share, PERCENT)}
      </td>
      <td className={numberCell}>{format.number(tokensOf(part), COMPACT)}</td>
      <td className={numberCell}>{format.money.spend(part.valueMicros)}</td>
    </tr>
  );
}
