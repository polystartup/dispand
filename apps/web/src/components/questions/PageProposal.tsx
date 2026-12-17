import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Code, Play } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { PAGE_POWERS, type PagePower, type Powers } from "@dispand/domain/pages/powers";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { ArtifactFrame } from "../ArtifactFrame.tsx";
import { Button } from "../ui/button.tsx";
import type { ProposalView } from "./ProposalItems.tsx";

type Item = ProposalView["items"][number];

/** The one page a proposal makes, when that is all it does: it has a card of its own. Null for any other, and once retention removed its title. */
export function pageOf(proposal: ProposalView): (Item & { title: string }) | null {
  const [item] = proposal.items;
  const title = (item?.input as { title?: unknown } | null)?.title;
  return proposal.items.length === 1 && item?.tool === "pages_build" && typeof title === "string" ? { ...item, title } : null;
}

/** What approving a new page gives, in the app's own words, and the page itself: the agent's words say nothing here. */
export function PageProposal({ page, names, asked }: { page: Item & { title: string }; names: ProposalView["names"]; asked: boolean }) {
  const { t } = useTranslation("questions");
  return (
    <>
      <p className="text-[17px] leading-snug font-semibold tracking-[-0.01em]">{t("proposal.page.title", { title: page.title })}</p>
      <PagePowers page={page} names={names} />
      {asked && <PagePreview page={page} />}
    </>
  );
}

/** Everything the page may do once approved, one line for each power it declares, and who may use it. */
export function PagePowers({ page, names }: { page: Item; names: ProposalView["names"] }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const given = powersOf(page);
  const powers = (Object.keys(PAGE_POWERS) as PagePower[]).filter((power) => given[power] !== undefined);
  // A table deleted since it was proposed has no name left, and its id would tell a person nothing.
  const tables = (on: "all" | string[]) =>
    on === "all" ? t("proposal.page.allTables") : format.list(on.map((id) => names[id]?.name ?? t("proposal.deleted.table")));
  return (
    <div className="flex flex-col gap-1 text-[14px]">
      {powers.length === 0 ? (
        <p>{t("proposal.page.noPowers")}</p>
      ) : (
        <>
          <p>{t("proposal.page.can")}</p>
          <ul className="list-disc pl-5">
            {powers.map((power) => (
              <li key={power}>{t(`proposal.page.powers.${power}`, { tables: tables(given[power]!) })}</li>
            ))}
          </ul>
          <p>{t("proposal.page.onlyReads")}</p>
        </>
      )}
      <p>{t("proposal.page.who")}</p>
    </div>
  );
}

const powersOf = (page: Item) => (page.input as { powers?: Powers } | null)?.powers ?? {};

/**
 * The page as it will run once approved: same code, same policy. Nobody approved it yet, so it starts on a click, as any
 * artifact does (docs/security/browser.md), and its code can be read without running it.
 */
export function PagePreview({ page }: { page: Item }) {
  const { code } = page;
  const { t } = useTranslation(["questions", "chat"]);
  const [running, setRunning] = useState(false);
  const [failed, setFailed] = useState(false);
  const [showCode, setShowCode] = useState(false);
  if (code === undefined)
    return (
      <p role="alert" className="text-[13px] text-danger">
        {t("proposal.page.unread")}
      </p>
    );
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {running ? (
        <div role="group" aria-label={t("proposal.page.preview")} className="min-w-0 rounded-lg border border-line p-1">
          <ArtifactFrame code={code} onFailed={() => setFailed(true)} approved />
          {failed && (
            <p role="status" className="p-2 text-[13px] text-danger">
              {t("proposal.page.broken")}
            </p>
          )}
        </div>
      ) : (
        <div className="flex flex-col items-start gap-2 rounded-lg bg-soft p-3">
          <Button type="button" variant="outline" onClick={() => setRunning(true)}>
            <Play aria-hidden />
            {t("proposal.page.try")}
          </Button>
          <p className="text-[13px] text-muted">{t("proposal.page.tryWarning")}</p>
          {Object.keys(powersOf(page)).length > 0 && <p className="text-[13px] text-muted">{t("proposal.page.examples")}</p>}
        </div>
      )}
      <Button type="button" size="sm" variant="ghost" className="self-start" aria-expanded={showCode} onClick={() => setShowCode(!showCode)}>
        <Code aria-hidden />
        {t(showCode ? "chat:artifactHideCode" : "chat:artifactShowCode")}
      </Button>
      {/* Literal text: React writes it as a text node, so the markup creates no element. */}
      {showCode && <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-soft p-3 font-mono text-[12px]">{code}</pre>}
    </div>
  );
}

/** A page made of an approved proposal, as it is now; `children` once it is deleted. */
export function PageReady({ id, children }: { id: string; children?: ReactNode }) {
  const { t } = useTranslation("questions");
  // Read again as the page is made: the sidebar shows this list.
  const pages = useQuery({ ...orpc.pages.list.queryOptions(), refetchOnMount: "always" });
  const page = pages.data?.find((p) => p.id === id);
  if (!page) return pages.data && children;
  return (
    <div className="flex flex-col items-start gap-1">
      <p className="text-[15px] font-semibold">{t("proposal.page.ready", { title: page.title })}</p>
      {page.pinnedAt && <p className="text-[13px] text-muted">{t("proposal.page.pinned")}</p>}
      <Button asChild className="mt-2">
        <Link to="/p/$pageId" params={{ pageId: id }}>
          {t("proposal.page.open")}
        </Link>
      </Button>
    </div>
  );
}
