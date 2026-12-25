import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { PageHeader } from "../components/Placeholder.tsx";
import { List } from "../components/settings/parts.tsx";
import { orpc } from "../lib/api.ts";
import { useFormat } from "../lib/format.ts";
import { localTimezone } from "../lib/timezone.ts";

export const Route = createFileRoute("/_app/summary")({ component: MorningSummary });

const lineClass = "flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-5 py-3 text-[15px]";
const DAY_MS = 86_400_000;
/** How many days `date` is from `now` on this browser's calendar: rounded, as a day the clocks change isn't 24 hours. */
const daysAway = (date: Date, now: Date) => Math.round((new Date(date).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / DAY_MS);

/** A day in words: "today", "yesterday", "Monday" within the past week, else "December 12". */
function useDay(now: Date) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  return (date: Date) => {
    const days = daysAway(date, now);
    if (Math.abs(days) <= 1) return format.relative(days, "day");
    if (days < 0 && days > -7) return format.date(date, { weekday: "long" });
    return t("summary.date", { date: format.date(date, { day: "numeric", month: "long" }) });
  };
}

/**
 * The page a morning summary opens (`notifications/summary.ts`): what moves on soon and what waits, as they are now, and what
 * the person's Jobs did over the last summary's period; up to now on its own day.
 */
function MorningSummary() {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const [now] = useState(() => new Date());
  const day = useDay(now);
  const last = useQuery(orpc.questions.summary.queryOptions());
  // Before the first one: the last 24 hours, as it will read.
  const since = last.data?.since ?? new Date(now.getTime() - DAY_MS);
  const until = last.data && daysAway(last.data.until, now) !== 0 ? last.data.until : undefined;
  const away = useQuery({ ...orpc.questions.away.queryOptions({ input: { since, until, timeZone: localTimezone() } }), enabled: last.isSuccess });
  const moment = (date: Date) => t("summary.moment", { day: day(date), time: format.time(date) });
  const ends = (n: { jobs: number; finished: number; failed: number; stopped: number }) =>
    [
      n.finished > 0 && t("summary.finished", { count: n.finished }),
      n.failed > 0 && t("summary.failed", { count: n.failed }),
      n.stopped > 0 && t("summary.stopped", { count: n.stopped }),
      n.jobs > n.finished + n.failed + n.stopped && t("summary.going", { count: n.jobs - n.finished - n.failed - n.stopped }),
    ]
      .filter(Boolean)
      .join(", ");
  const { movingOn = [], waiting, jobs } = away.data ?? {};
  // The period read, which may start later than the one asked for.
  const from = away.data?.since ?? since;
  const inbox = (
    <Button asChild variant="outline">
      <Link to="/inbox">{t("summary.openInbox")}</Link>
    </Button>
  );
  return (
    <>
      <PageHeader title={t("summary.title")} />
      {(last.error || away.error) && (
        <p role="alert" className="text-[14px] text-danger">
          {t("summary.loadFailed")}
        </p>
      )}
      {away.data && (
        <div className="max-w-2xl space-y-10">
          {until && <p className="text-[14px] text-muted">{t("summary.newer")}</p>}
          {movingOn.length > 0 && (
            <Part title={t("summary.soon")}>
              <List>
                {movingOn.map((q) => (
                  <li key={q.id}>
                    <Link to="/inbox" search={{ item: q.id }} className="flex min-h-11 items-center px-5 py-3 text-[15px] transition hover:bg-hover">
                      {t(q.lastHop ? "summary.closes" : "summary.movesOn", {
                        agent: q.agentName ?? q.workflowName ?? t("summary.deletedAgent"),
                        when: t("summary.at", { day: day(q.answerBy), time: format.time(q.answerBy) }),
                      })}
                    </Link>
                  </li>
                ))}
              </List>
            </Part>
          )}
          {waiting && waiting.count > 0 && (
            <Part title={t("summary.waits")}>
              <p className="mb-4 text-[15px]">{t("summary.waiting", { count: waiting.count, day: day(waiting.oldestAt ?? now) })}</p>
              {inbox}
            </Part>
          )}
          {jobs && jobs.totals.jobs > 0 && (
            <Part title={until ? t("summary.period", { from: moment(from), to: moment(until) }) : t("summary.since", { when: moment(from) })}>
              <p className="mb-3 text-[15px]">{t("summary.jobs", { count: jobs.totals.jobs, ends: ends(jobs.totals) })}</p>
              <List>
                {jobs.rows
                  .toSorted((a, b) => b.failed - a.failed || b.stopped - a.stopped || b.jobs - a.jobs)
                  .map((r) => {
                    const line = (
                      <>
                        <span className="min-w-0 wrap-anywhere font-medium">
                          {[r.agentName ?? t("summary.deletedAgent"), r.triggerName].filter(Boolean).join(" · ")}
                        </span>
                        <span className={r.failed > 0 ? "text-danger" : "text-muted"}>{ends(r)}</span>
                      </>
                    );
                    return (
                      <li key={`${r.agentId}:${r.triggerId}`}>
                        {r.agentId ? (
                          <Link
                            to="/settings/agents/$id"
                            params={{ id: r.agentId }}
                            search={{ tab: "jobs" }}
                            className={`${lineClass} transition hover:bg-hover`}
                          >
                            {line}
                          </Link>
                        ) : (
                          <div className={lineClass}>{line}</div>
                        )}
                      </li>
                    );
                  })}
              </List>
              <p className="mt-3 text-[13px] text-muted">{t("summary.conversations")}</p>
            </Part>
          )}
          {movingOn.length + (waiting?.count ?? 0) + (jobs?.totals.jobs ?? 0) === 0 && (
            <>
              <p className="text-[15px]">{t("summary.nothing", { when: moment(from) })}</p>
              {inbox}
            </>
          )}
        </div>
      )}
    </>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h2 id={id} className="mb-3 text-[17px] font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}
