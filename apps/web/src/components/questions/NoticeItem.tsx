import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { useAmount, useResetDate } from "../spending/ThisMonth.tsx";

export type NoticeEntry = Awaited<ReturnType<typeof api.questions.notices>>[number];

/** Each control full width on a phone, stacked. */
const control = "w-full sm:w-auto";

/** What a notice says: its title, its text, a line under it when it has one, and the link it offers. */
function useNoticeWords() {
  const { t } = useTranslation("questions");
  const { t: ts } = useTranslation("spending");
  const format = useFormat();
  const amount = useAmount();
  const resetDate = useResetDate();
  return (notice: NoticeEntry["notice"]) => {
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
        return { title: t("notice.warned.title", { month }), text, lines, link: t("notice.openSpending") };
      }
      // The upgrade notice (unnamed here: a web file naming that word is taken for a WebSocket upgrade, `server/upgrade-entries.test.ts`).
      default: {
        const values = { budget: format.money.limit(notice.budgetCents), jobLimit: format.money.limit(notice.jobLimitCents) };
        return { title: t("notice.upgrade.title", values), text: t("notice.upgrade.text", values), lines: [], link: t("notice.changeBudget") };
      }
    }
  };
}

/** A notice of the Inbox: what it tells, a link to where its budget lives, and Acknowledge while it waits; then who acknowledged it and when. */
export function NoticeItem({ notice }: { notice: NoticeEntry }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const words = useNoticeWords()(notice.notice);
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
          <Button variant="outline" asChild className={control}>
            <Link to="/settings/spending">{words.link}</Link>
          </Button>
          <Button variant="outline" className={control} disabled={acknowledge.isPending} onClick={() => acknowledge.mutate({ questionId: notice.id })}>
            {t("notice.acknowledge")}
          </Button>
        </div>
      ) : (
        <p className="mt-3 text-[13px] text-faint">
          {t(notice.answeredBy?.type === "user" ? "notice.acknowledgedByYou" : "notice.acknowledged")}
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
