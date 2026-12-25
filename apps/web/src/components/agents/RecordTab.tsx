import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, useState } from "react";
import { useTranslation } from "react-i18next";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { Empty } from "../settings/parts.tsx";
import { cell as textCell, numberCell, table } from "../spending/Table.tsx";

// A week's cells share one line: a count that links is a 44 px target, centred, so every cell is centred with it.
const weekCell = numberCell.replace("align-top", "align-middle");

type Read = Awaited<ReturnType<typeof api.agents.record>>;
type Week = Read["weeks"][number];
type Mark = Read["marks"][number];
type Count = "jobs" | "finished" | "failed" | "stopped";

/** The columns after the week, in order: a count of Jobs links to them (`LINKED`). */
const COLUMNS = ["jobs", "finished", "failed", "stopped", "approvals", "refused", "questions", "median", "cost"] as const;
type Column = (typeof COLUMNS)[number];
const HEAD = ["week", ...COLUMNS] as const;
const LINKED: Partial<globalThis.Record<Column, Count>> = { jobs: "jobs", finished: "finished", failed: "failed", stopped: "stopped" };
const PLAIN = { approvals: "approvalsAsked", refused: "approvalsRefused", questions: "questionsLapsed" } as const;
const WEEKS = 12;
// The viewer's own zone, as nothing in the app keeps a person's.
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * An agent's Jobs counted week by week, newest first, with where its settings changed between them. Counts only: no rate,
 * no score. Each count of Jobs opens the Jobs tab on those Jobs.
 */
export function RecordTab({ agentId }: { agentId: string }) {
  const { t } = useTranslation("agents");
  const [triggerId, setTriggerId] = useState("");
  const timeZone = zone();
  const triggers = useQuery(orpc.triggers.list.queryOptions({ input: { agentId } }));
  const record = useQuery(orpc.agents.record.queryOptions({ input: { agentId, weeks: WEEKS, timeZone, ...(triggerId && { triggerId }) } }));
  const none = record.data && record.data.weeks.every((w) => w.jobs === 0) && record.data.marks.length === 0;
  return (
    <>
      <p className="mb-4">
        <label className="flex flex-wrap items-center gap-2 text-[14px]">
          {t("record.trigger")}
          <select
            value={triggerId}
            onChange={(e) => setTriggerId(e.target.value)}
            className="min-h-11 rounded-md border border-input bg-transparent px-2 text-[14px]"
          >
            <option value="">{t("record.allTriggers")}</option>
            {triggers.data?.map((tr) => (
              <option key={tr.id} value={tr.id}>
                {tr.name}
              </option>
            ))}
          </select>
        </label>
      </p>
      {record.error && (
        <p role="alert" className="text-[14px] text-danger">
          {t("record.failed")}
        </p>
      )}
      {none && (
        <Empty title={t("record.empty")} text="">
          {null}
        </Empty>
      )}
      {record.data && !none && <Weeks record={record.data} agentId={agentId} triggerId={triggerId} timeZone={timeZone} />}
    </>
  );
}

function Weeks({ record, agentId, triggerId, timeZone }: { record: Read; agentId: string; triggerId: string; timeZone: string }) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const label = (w: Week) => format.dayRange(w.start, new Date(w.end.getTime() - 1), timeZone);
  const marksIn = (w: Week) => record.marks.filter((m) => m.at >= w.start && m.at < w.end);
  const markText = (m: Mark) =>
    m.kinds
      .map((kind) =>
        kind === "model" && m.model
          ? t("record.mark.model", { from: m.model.from ?? t("record.mark.default"), to: m.model.to ?? t("record.mark.default") })
          : t(`record.mark.${kind}`),
      )
      .join(" · ");
  /** A count of Jobs links to the Jobs it counts; a zero is plain. */
  const cell = (w: Week, column: Column) => {
    const linked = LINKED[column];
    if (column === "median") return w.medianMs === null ? "–" : format.duration(new Date(0), new Date(w.medianMs));
    if (column === "cost") return format.money.spend(w.costCents * 10_000);
    if (!linked) return format.number(w[PLAIN[column as keyof typeof PLAIN]]);
    if (w[linked] === 0) return format.number(0);
    return (
      <Link
        to="/settings/agents/$id"
        params={{ id: agentId }}
        search={{
          tab: "jobs",
          jobsOnly: true,
          ...(linked !== "jobs" && { status: linked }),
          ...(triggerId && { triggerId }),
          from: w.start.toISOString(),
          to: w.end.toISOString(),
        }}
        aria-label={t("record.open", { what: t(`record.col.${column}`), count: w[linked], week: label(w) })}
        className="inline-flex min-h-11 items-center text-accent hover:underline"
      >
        {format.number(w[linked])}
      </Link>
    );
  };
  return (
    <>
      <div className="hidden overflow-x-auto sm:block">
        <table className={table}>
          <caption className="pb-2 text-left text-[13px] text-muted">{t("record.caption")}</caption>
          <thead>
            <tr>
              {HEAD.map((c) => (
                <th key={c} scope="col" className="px-2 py-2.5 text-left align-top text-[13px] font-medium text-muted sm:px-3">
                  {t(`record.col.${c}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {record.weeks.map((w) => (
              <Fragment key={w.start.getTime()}>
                <tr>
                  <th scope="row" className={`${weekCell} font-normal`}>
                    {label(w)}
                  </th>
                  {w.jobs === 0 ? (
                    <td colSpan={COLUMNS.length} className={`${textCell.replace("align-top", "align-middle")} text-muted`}>
                      {t("record.noJobs")}
                    </td>
                  ) : (
                    COLUMNS.map((c) => (
                      <td key={c} className={`${weekCell} tabular-nums`}>
                        {cell(w, c)}
                      </td>
                    ))
                  )}
                </tr>
                {marksIn(w).map((m) => (
                  <tr key={m.at.getTime()}>
                    <td colSpan={COLUMNS.length + 1} className={`${textCell} text-[13px] text-muted`}>
                      {markText(m)}
                    </td>
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
      {/* A phone: a card a week, its counts a list read label first. */}
      <ul className="space-y-3 sm:hidden" aria-label={t("record.caption")}>
        {record.weeks.map((w) => (
          <li key={w.start.getTime()} className="space-y-2">
            <div className="rounded-2xl bg-surface px-4 py-3 shadow-card">
              <h3 className="text-[15px] font-medium">{label(w)}</h3>
              {w.jobs === 0 ? (
                <p className="text-[14px] text-muted">{t("record.noJobs")}</p>
              ) : (
                <dl className="mt-2 grid grid-cols-2 gap-x-3 text-[14px]">
                  {COLUMNS.map((c) => (
                    <Fragment key={c}>
                      <dt className="flex min-h-11 items-center text-muted">{t(`record.col.${c}`)}</dt>
                      <dd className="flex min-h-11 items-center tabular-nums">{cell(w, c)}</dd>
                    </Fragment>
                  ))}
                </dl>
              )}
            </div>
            {marksIn(w).map((m) => (
              <p key={m.at.getTime()} className="px-4 text-[13px] text-muted">
                {markText(m)}
              </p>
            ))}
          </li>
        ))}
      </ul>
      <p className="mt-4 text-[13px] text-muted">{t("record.note")}</p>
    </>
  );
}
