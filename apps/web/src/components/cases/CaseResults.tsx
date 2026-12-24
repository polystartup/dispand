import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { orpc, type api } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { useStored } from "@/lib/message";
import { useAmount } from "../spending/ThisMonth.tsx";

type Result = Awaited<ReturnType<typeof api.cases.results>>[number];
type Ran = NonNullable<Result["run"]>;
type Item = { tool: string; action?: string; input: unknown };

/** A case's latest run is still on its way: it runs, waits behind another, or waits for the budget. */
export const going = (r: Result) => r.run?.status === "running" || r.run?.status === "queued" || r.run?.status === "budget";

/** One change a case run stopped at, in a sentence: a row created by its table and fields, a platform tool by its title, an outside tool's action by name. */
function Change({ item }: { item: Item }) {
  const { t, i18n } = useTranslation(["agents", "questions"]);
  const { tableId, values } = (item.tool === "rows_create" ? (item.input ?? {}) : {}) as { tableId?: unknown; values?: Record<string, unknown> };
  const known = typeof tableId === "string";
  const table = useQuery({ ...orpc.tables.get.queryOptions({ input: { id: known ? tableId : "" } }), enabled: known });
  if (item.tool === "rows_create") {
    const name = table.data?.name ?? t("agents:cases.results.table");
    // Kept by field id; by name in a table the same proposal would create. No field is named until its table is read.
    const nameOf = (key: string) => (known ? (table.data?.fields.find((f) => f.id === key)?.name ?? t("questions:proposal.deleted.field")) : key);
    const fields =
      known && !table.data
        ? ""
        : Object.keys(values ?? {})
            .map(nameOf)
            .join(", ");
    return fields ? t("agents:cases.results.change.rows_create", { table: name, fields }) : t("agents:cases.results.change.rows_create_bare", { table: name });
  }
  if (item.action) return t("agents:cases.results.change.call", { action: item.action, tool: item.tool });
  const title = `questions:proposal.titles.${item.tool}`;
  return i18n.exists(title) ? t(title as never) : t("agents:cases.results.change.tool", { tool: item.tool });
}

/** What a run did or would have done, under "It would have:". Nothing here is approved or applied. */
function Would({ run }: { run: Ran }) {
  const { t } = useTranslation("agents");
  const stored = useStored();
  const would = run.wouldHave;
  return (
    <>
      <p className="whitespace-pre-wrap break-words">{run.reply ?? <span className="text-muted">{t("cases.results.noReply")}</span>}</p>
      {would?.kind === "change" ? (
        <div className="mt-2">
          <p className="font-medium">{t("cases.results.wouldHave")}</p>
          <ul className="list-disc pl-5">
            {would.items.map((item, i) => (
              <li key={i} className="break-words">
                <Change item={item} />
              </li>
            ))}
          </ul>
        </div>
      ) : would?.kind === "question" ? (
        <ul className="mt-2 space-y-1">
          {would.questions.map((q, i) => (
            <li key={i} className="break-words">
              {t("cases.results.asked", { question: stored(q) })}
            </li>
          ))}
        </ul>
      ) : run.status === "failed" ? (
        <p className="mt-2 break-words">{run.error ? stored(run.error) : t("cases.results.failed")}</p>
      ) : (
        <p className="mt-2">{t("cases.results.nothing")}</p>
      )}
    </>
  );
}

/** Its duration and what it cost, as a Job's page gives them. */
function Figures({ run }: { run: { durationMs: number | null; spend: { estimatedMicros: number; subscriptionMicros: number } } }) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const amount = useAmount();
  const spent = run.spend.estimatedMicros + run.spend.subscriptionMicros > 0;
  if (run.durationMs === null && !spent) return null;
  return (
    <p className="mt-2 text-[13px] text-muted">
      {run.durationMs !== null && t("cases.results.took", { duration: format.duration(new Date(0), new Date(run.durationMs)) })}
      {run.durationMs !== null && spent && " · "}
      {spent && amount({ ...run.spend, limitCents: null }).line}
    </p>
  );
}

const cell = "block px-4 py-3 align-top text-[14px] sm:table-cell";
/** On a phone the column's name sits above its cell: the header row is read by screen readers only. */
const phoneHead = "mb-1 block text-[12px] font-medium text-muted sm:hidden";

function Side({ children, head }: { children: ReactNode; head: string }) {
  return (
    <td className={cell}>
      <span aria-hidden className={phoneHead}>
        {head}
      </span>
      {children}
    </td>
  );
}

/** One case's result: its running state, then the Job it was kept from beside what the agent does now. */
function CaseResult({ result }: { result: Result }) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const heading = useId();
  const { run, job } = result;
  if (!run) return null;
  const state = run.status === "running" || run.status === "queued" || run.status === "budget" ? run.status : null;
  const then = job ? t("cases.results.then", { when: format.date(job.createdAt) }) : t("cases.results.thenBare");
  return (
    <section aria-labelledby={heading} className="rounded-2xl bg-surface px-5 py-4 shadow-card">
      <h3 id={heading} className="break-words text-[15px] font-medium">
        {result.title}
      </h3>
      {state ? (
        <p role="status" className="mt-2 text-[14px] text-muted">
          {t(`cases.results.${state}`)}
        </p>
      ) : (
        <table className="mt-2 w-full max-sm:block">
          <thead className="max-sm:sr-only">
            <tr className="max-sm:block">
              <th scope="col" className="px-4 py-2 text-left text-[13px] font-medium text-muted">
                {then}
              </th>
              <th scope="col" className="px-4 py-2 text-left text-[13px] font-medium text-muted">
                {t("cases.results.now")}
              </th>
            </tr>
          </thead>
          <tbody className="max-sm:block">
            <tr className="max-sm:block sm:divide-x sm:divide-border">
              <Side head={then}>
                {job ? (
                  <>
                    {job.reply ? <p className="whitespace-pre-wrap break-words">{job.reply}</p> : <p className="text-muted">{t("cases.results.noReply")}</p>}
                    <p className="mt-2">
                      <Link to="/settings/workflows/runs/$runId" params={{ runId: job.id }} className="text-accent hover:underline">
                        {t("cases.results.open")}
                      </Link>
                    </p>
                    <Figures run={job} />
                  </>
                ) : (
                  <p className="text-muted">{t("cases.results.gone")}</p>
                )}
              </Side>
              <Side head={t("cases.results.now")}>
                <Would run={run} />
                <Figures run={run} />
              </Side>
            </tr>
          </tbody>
        </table>
      )}
    </section>
  );
}

/**
 * What each case gave on the agent as it is now, beside what it gave then (`cases.results`). Followed while any case is still
 * on its way, with a polite line that counts the results in. Nothing is approved or applied from here.
 */
export function CaseResults({ agentId }: { agentId: string }) {
  const { t } = useTranslation("agents");
  const results = useQuery({
    ...orpc.cases.results.queryOptions({ input: { agentId } }),
    refetchInterval: (q) => (q.state.data?.some(going) ? 3000 : false),
  });
  const ran = results.data?.filter((r) => r.run) ?? [];
  if (results.error)
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("cases.failed")}
      </p>
    );
  if (ran.length === 0) return null;
  const done = ran.filter((r) => !going(r)).length;
  return (
    <div className="mt-6 grid gap-3">
      <h2 className="text-[16px] font-medium">{t("cases.results.heading")}</h2>
      <p role="status" aria-live="polite" className="text-[13px] text-muted">
        {done === ran.length ? t("cases.results.allDone", { total: ran.length }) : t("cases.results.progress", { done, total: ran.length })}
      </p>
      {ran.map((r) => (
        <CaseResult key={r.id} result={r} />
      ))}
    </div>
  );
}
