import { visibleDeep } from "@dispand/domain/visible-text";
import { Check, X } from "lucide-react";
import { useTranslation } from "react-i18next";

type Condition = "open" | "head" | "mergeable" | "threads" | "checks" | "below";

/** A `queue_merge` Approval's pull request, as GitHub showed it when the card was read (`git/card.ts`). */
export type MergeView = { repository: string; pullRequest: number; head: string; base: string } & (
  | { unread: "private" | "unreadable" }
  | {
      title: string;
      url: string;
      branch: string;
      author: string | null;
      fork: boolean;
      way: "queue" | "squash" | "merge" | "rebase" | null;
      checks: { passed: number; failed: number; pending: number } | null;
      unresolved: number | null;
      conditions: { key: Condition; ok: boolean }[];
      outdated?: { checked: string; now: string };
    }
);

/** What allowing a `queue_merge` call merges: the pull request at the approved commit, how, and what GitHub says of it now. */
export function MergeCard({ card: read }: { card: MergeView }) {
  const { t } = useTranslation("questions");
  // The agent's repository and GitHub's title and branch, shown with their hidden characters written out (`visibleText`).
  const card = visibleDeep(read);
  const head = card.head.slice(0, 7);
  const asked = t("merge.asks", { number: card.pullRequest, repository: card.repository, base: card.base, head });
  // The whole commit the call names, so the card shows every value of it.
  const commit = <p className="break-all font-mono text-[12.5px] text-muted">{t("merge.commit", { head: card.head })}</p>;
  if ("unread" in card)
    return (
      <section aria-label={t("merge.label")} className="flex flex-col gap-2 text-[14px]">
        <p>{asked}</p>
        {commit}
        <p className="rounded-lg bg-hover px-3 py-2 text-[13px] text-muted">{t(`merge.unread.${card.unread}`)}</p>
      </section>
    );
  const checks = card.checks;
  return (
    <section aria-label={t("merge.label")} className="flex flex-col gap-2 text-[14px]">
      <p>{asked}</p>
      {commit}
      <p className="font-medium break-words">
        <a href={card.url} target="_blank" rel="noreferrer" className="underline">
          {card.title}
        </a>{" "}
        <span className="text-muted">· {card.branch}</span>
      </p>
      {/* Anyone may open a pull request, forks included: its title and text are theirs, not a person of this workspace's. */}
      <p className={card.fork ? "font-medium text-danger" : "text-muted"}>
        {t(card.fork ? "merge.openedFork" : "merge.opened", { author: card.author ?? t("merge.ghost") })}
      </p>
      {card.outdated && (
        <p className="font-medium text-danger">{t("merge.outdated", { checked: card.outdated.checked.slice(0, 7), now: card.outdated.now.slice(0, 7) })}</p>
      )}
      <p>{card.way ? t(`merge.way.${card.way}`, { base: card.base }) : t("merge.way.none")}</p>
      <ul className="space-y-0.5 text-[13px]">
        {card.conditions.map((c) => (
          <li key={c.key} className={c.ok ? undefined : "text-danger"}>
            {c.ok ? <Check aria-hidden className="inline size-3.5" /> : <X aria-hidden className="inline size-3.5" />}{" "}
            {c.key === "checks"
              ? checks === null
                ? t("merge.checks.unread")
                : checks.passed + checks.failed + checks.pending === 0
                  ? t("merge.checks.none")
                  : t("merge.checks.counts", { passed: checks.passed, failed: checks.failed, pending: checks.pending })
              : c.key === "threads" && card.unresolved !== null && card.unresolved > 0
                ? t("merge.threads", { count: card.unresolved })
                : t(`merge.condition.${c.key}`, { context: c.ok ? "ok" : "not", head })}
            <span className="sr-only">{c.ok ? t("merge.ok") : t("merge.notOk")}</span>
          </li>
        ))}
      </ul>
      {card.conditions.some((c) => !c.ok) && <p className="text-danger">{t("merge.refused")}</p>}
    </section>
  );
}
