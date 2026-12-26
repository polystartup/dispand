import { type ReactNode, useId } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { useText } from "../../lib/message.ts";
import { LongList, type Review, RunnerToRun, useSignIns } from "./LoadParts.tsx";

const SIDES = ["from", "to"] as const;
const COUNTED = ["agents", "triggers", "workflows", "pages", "memories", "jobs", "audit", "calls", "decisions", "budgets"] as const;

function Part({ title, children }: { title: string; children: (titleId: string) => ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-2">
      <h3 id={id} className="text-[14px] font-semibold">
        {title}
      </h3>
      {children(id)}
    </section>
  );
}

/** What loading the copy would do, for its owner to read before they do. */
export function LoadReview({ review }: { review: Review }) {
  const { t } = useTranslation("settings");
  const format = useFormat();
  const text = useText();
  const signIns = useSignIns()(review.signInAgain);
  const { from, runners, accounts, repairs } = review;
  const { ownPages = 0, privateMemories = 0, pages = 0, memories = 0, invitations = 0, ...others } = review.counts;
  const counts = { ...others, pages: pages + ownPages, memories: memories + privateMemories };
  const said = (what: "tables" | "rows" | "files" | (typeof COUNTED)[number], count = counts[what] ?? 0) =>
    t(`transfer.review.count.${what}`, { count, n: format.number(count) });
  const back = runners.listed.filter((r) => r.reconnects);
  const toRun = runners.listed.filter((r) => !r.reconnects);
  const held = accounts.rule === "shared" ? accounts.held.conversations + accounts.held.memories + accounts.held.pages : 0;
  const nobody =
    invitations === 0 && accounts.here.listed.length === 0 && (accounts.rule === "alone" ? accounts.accounts === 0 : accounts.invitations.listed.length === 0);
  return (
    <div className="space-y-6">
      {review.stopOldSide && <p className="rounded-2xl bg-stripe p-4 text-[14px] font-medium">{t("transfer.review.backup", { workspace: from.workspace })}</p>}
      <Part title={t("transfer.review.compare")}>
        {() => (
          <div className="grid gap-4 text-[14px] sm:grid-cols-2">
            {SIDES.map((side) => (
              <div key={side} className="min-w-0 rounded-2xl border border-line p-4 wrap-anywhere">
                <h4 className="font-medium">{t(`transfer.review.${side}`)}</h4>
                <dl className="mt-1 space-y-1">
                  <div>
                    <dt className="text-[13px] text-muted">{t("transfer.review.name")}</dt>
                    <dd>{review[side].workspace}</dd>
                  </div>
                  <div>
                    <dt className="text-[13px] text-muted">{t("transfer.review.address")}</dt>
                    <dd>{review[side].address}</dd>
                  </div>
                </dl>
              </div>
            ))}
          </div>
        )}
      </Part>
      <Part title={t("transfer.review.arrives")}>
        {(id) => (
          <ul aria-labelledby={id} className="list-disc space-y-1 pl-5 text-[14px]">
            <li>{t("transfer.review.tables", { tables: said("tables"), rows: said("rows"), files: said("files") })}</li>
            {COUNTED.filter((what) => counts[what]).map((what) => (
              <li key={what}>{said(what)}</li>
            ))}
          </ul>
        )}
      </Part>
      {signIns.listed.length > 0 && <Part title={t("transfer.review.signIn")}>{(id) => <LongList of={signIns} labelledBy={id} item={(line) => line} />}</Part>}
      {runners.listed.length > 0 && (
        <Part title={t("transfer.review.runners")}>
          {() => (
            <>
              {back.length > 0 && (
                <>
                  <p className="text-[14px]">{t("transfer.review.sameAddress")}</p>
                  <LongList of={{ listed: back, more: toRun.length ? 0 : runners.more }} item={(r) => r.name} />
                </>
              )}
              {toRun.length > 0 && (
                <>
                  <p className="text-[14px]">{t("transfer.review.newAddress")}</p>
                  <LongList of={{ listed: toRun, more: runners.more }} item={(r) => <RunnerToRun runner={r} />} />
                </>
              )}
            </>
          )}
        </Part>
      )}
      <Part title={t("transfer.review.people")}>
        {() => (
          <div className="space-y-2 text-[14px]">
            {nobody && <p>{t("transfer.review.ownerOnly")}</p>}
            {accounts.rule === "alone" && accounts.accounts > 0 && <p>{t("transfer.review.accounts", { count: accounts.accounts })}</p>}
            {accounts.here.listed.length > 0 && (
              <>
                <p>{t("transfer.review.here")}</p>
                <LongList of={accounts.here} item={(email) => email} />
              </>
            )}
            {accounts.rule === "shared" && accounts.invitations.listed.length > 0 && (
              <>
                <p>{t("transfer.review.invitations")}</p>
                <LongList of={accounts.invitations} item={(email) => email} />
              </>
            )}
            {invitations > 0 && <p>{t("transfer.review.pending", { count: invitations })}</p>}
            {held > 0 && <p>{t("transfer.review.held", { count: held })}</p>}
          </div>
        )}
      </Part>
      {repairs.listed.length > 0 && <Part title={t("transfer.review.repairs")}>{(id) => <LongList of={repairs} labelledBy={id} item={text} />}</Part>}
    </div>
  );
}
