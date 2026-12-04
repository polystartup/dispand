import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { useAmount, useResetDate } from "../spending/ThisMonth.tsx";

export type NoticeEntry = Awaited<ReturnType<typeof api.questions.notices>>[number];
type Reached = Extract<NoticeEntry["notice"], { notice: "reached" }>;

/** Each control full width on a phone, stacked. */
const control = "w-full sm:w-auto";

/** When a reached budget's work goes on, in its time zone: "at midnight", "on 1 December", for its words and its Wait. */
function useReset() {
  const { t } = useTranslation("questions");
  const resetDate = useResetDate();
  return (notice: Reached) => {
    const date = resetDate(new Date(notice.end), notice.timeZone);
    const zoned = notice.timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone;
    const reset =
      notice.period === "day" ? t(zoned ? "budget.reset.dayZoned" : "budget.reset.day", { zone: notice.timeZone }) : t("budget.reset.month", { date });
    return { reset, until: (key: "wait" | "waited") => t(`budget.${key}.${notice.period}`, { date }) };
  };
}

/** What a notice says: its title, its text, lines under it, the link it offers, its action while it waits, and how it was closed. */
function useNoticeWords() {
  const { t } = useTranslation("questions");
  const { t: ts } = useTranslation("spending");
  const format = useFormat();
  const amount = useAmount();
  const resetDate = useResetDate();
  const resetOf = useReset();
  const acknowledged = (notice: NoticeEntry) => t(notice.answeredBy?.type === "user" ? "notice.acknowledgedByYou" : "notice.acknowledged");
  return (entry: NoticeEntry) => {
    const notice = entry.notice;
    switch (notice.notice) {
      case "warned": {
        const { line, split } = amount({ estimatedMicros: notice.estimatedMicros, subscriptionMicros: notice.subscriptionMicros, limitCents: null });
        const month = format.date(notice.start, { month: "long", timeZone: notice.timeZone });
        const text = t("notice.warned.text", {
          amount: line,
          limit: format.money.limit(notice.limitCents),
          date: resetDate(new Date(notice.end), notice.timeZone),
        });
        // The subscription-use line once, when the amount holds some.
        const lines = [...(split ? [split] : []), ...(notice.subscriptionMicros > 0 ? [ts("subscriptionUse")] : [])];
        return {
          title: t("notice.warned.title", { month }),
          text,
          lines,
          link: t("notice.openSpending"),
          act: t("notice.acknowledge"),
          done: acknowledged(entry),
        };
      }
      case "reached": {
        const { reset, until } = resetOf(notice);
        const title =
          notice.scope === "workspace"
            ? t("budget.title.workspace")
            : t(`budget.title.${notice.scope}.${notice.period}`, {
                agent: (notice.scope === "trigger" ? notice.agentName : notice.name) ?? "",
                trigger: notice.name ?? "",
              });
        const answer = entry.answer;
        const done =
          answer?.action === "waited"
            ? until("waited")
            : answer?.action === "topped-up"
              ? t(`budget.toppedUp.${notice.period}`, { amount: format.money.limit(answer.cents) })
              : answer?.action === "raised"
                ? answer.budget
                  ? t(`budget.raised.${answer.budget.period}`, { amount: format.money.limit(answer.budget.cents) })
                  : t("budget.removed")
                : t("budget.wentOn", { reset });
        // Its person's Stem: theirs to wait for, never to change.
        const stem = notice.scope === "stem";
        return {
          title,
          text: t(stem ? "budget.stemGoesOn" : "budget.goesOn", { reset }),
          lines: [],
          link: stem ? null : t("notice.changeBudget"),
          act: until("wait"),
          done,
        };
      }
      // The upgrade notice (unnamed here: a web file naming that word is taken for a WebSocket upgrade, `server/upgrade-entries.test.ts`).
      default: {
        const values = { budget: format.money.limit(notice.budgetCents), jobLimit: format.money.limit(notice.jobLimitCents) };
        const text = t("notice.upgrade.text", values);
        return {
          title: t("notice.upgrade.title", values),
          text,
          lines: [],
          link: t("notice.changeBudget"),
          act: t("notice.acknowledge"),
          done: acknowledged(entry),
        };
      }
    }
  };
}

/** A notice of the Inbox: what it tells, a link to where its budget lives, and its action while it waits; then how it was closed and when. */
export function NoticeItem({ notice }: { notice: NoticeEntry }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const words = useNoticeWords()(notice);
  const queryClient = useQueryClient();
  const acknowledge = useMutation(
    orpc.questions.acknowledge.mutationOptions({
      onSettled: () => void queryClient.invalidateQueries({ queryKey: orpc.questions.key() }),
    }),
  );
  const open = notice.status === "pending";
  return (
    <article aria-label={t("notice.label", { title: words.title })} className="rounded-2xl bg-surface p-5 shadow-card">
      <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
        <span className="rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium text-fg">{t("notice.tag")}</span>
        <span>{format.dateTime(notice.createdAt)}</span>
      </p>
      <h3 className="text-[15px] font-medium">{words.title}</h3>
      <p className="mt-1 text-[14px]">{words.text}</p>
      {words.lines.map((line) => (
        <p key={line} className="mt-1 text-[13px] text-muted">
          {line}
        </p>
      ))}
      {open ? (
        <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          {words.link && (
            <Button variant="outline" asChild className={control}>
              <Link to="/settings/spending">{words.link}</Link>
            </Button>
          )}
          <Button variant="outline" className={control} disabled={acknowledge.isPending} onClick={() => acknowledge.mutate({ questionId: notice.id })}>
            {words.act}
          </Button>
        </div>
      ) : (
        <p className="mt-3 text-[13px] text-faint">
          {words.done}
          {notice.answeredAt ? ` · ${format.dateTimeSeconds(notice.answeredAt)}` : ""}
        </p>
      )}
      {acknowledge.isError && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {t("notice.acknowledgeFailed")}
        </p>
      )}
    </article>
  );
}
