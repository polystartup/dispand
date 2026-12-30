import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { ClosedPages } from "../components/dashboard/ClosedPages.tsx";
import { Button } from "@/components/ui/button";
import { NewPage } from "../components/dashboard/NewPage.tsx";
import { PageTitle } from "../components/dashboard/PageTitle.tsx";
import { Empty, List } from "../components/settings/parts.tsx";
import { PageHeader } from "../components/Placeholder.tsx";
import { orpc } from "../lib/api.ts";
import { isReader } from "../lib/roles.ts";
import { useWorkspaces } from "../lib/workspace.tsx";
import { useAskForPage } from "../lib/ask-agent.ts";

export const Route = createFileRoute("/_app/settings/pages")({ component: Pages });

function Pages() {
  const { t } = useTranslation("dashboard");
  const list = useQuery(orpc.pages.list.queryOptions());
  const pages = list.data;
  const ask = useAskForPage();
  const reader = isReader(useWorkspaces().current?.role);
  // A reader neither asks an agent for a page nor makes one.
  const start = reader ? null : (
    <div className="flex flex-wrap gap-2">
      <Button onClick={() => void ask(t("pages.askDraft"))}>{t("pages.ask")}</Button>
      <NewPage />
    </div>
  );
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-x-4">
        <PageHeader title={t("pages.title")} subtitle={t("pages.subtitle")} />
        {pages && pages.length > 0 && start && <div className="mb-8">{start}</div>}
      </div>
      {list.error && (
        <p role="alert" className="text-[14px] text-danger">
          {t("pages.failed")}
        </p>
      )}
      {pages?.length === 0 && (
        <Empty
          illustration={list.error ? undefined : "pages"}
          title={t(reader ? "pages.emptyReaderTitle" : "pages.emptyTitle")}
          text={t(reader ? "pages.emptyReaderText" : "pages.emptyText")}
        >
          {start}
        </Empty>
      )}
      {pages && pages.length > 0 && (
        <List>
          {pages.map((page) => (
            <li key={page.id} className="rounded-lg pr-2">
              <PageTitle page={page} built={page.built} pinButton inputClass="min-h-14.5 border border-input bg-surface px-5 text-[15px]">
                {(title) => (
                  <Link to="/p/$pageId" params={{ pageId: page.id }} className="min-w-0 flex-1 px-5 py-3 transition hover:bg-hover">
                    <span className="block truncate text-[15px] font-medium">{title}</span>
                    <span className="block text-[13px] text-muted">
                      {t(page.built ? (page.builtBy ? "pages.builtBy" : "pages.builtByGone") : "pages.widgets", {
                        agent: page.builtBy,
                        access: t(`pages.access.${page.access}`),
                      })}
                    </span>
                  </Link>
                )}
              </PageTitle>
            </li>
          ))}
        </List>
      )}
      <ClosedPages />
    </>
  );
}
