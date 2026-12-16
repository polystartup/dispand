import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { NewPage } from "../components/dashboard/NewPage.tsx";
import { PageTitle } from "../components/dashboard/PageTitle.tsx";
import { Empty, List } from "../components/settings/parts.tsx";
import { PageHeader } from "../components/Placeholder.tsx";
import { orpc } from "../lib/api.ts";

export const Route = createFileRoute("/_app/settings/pages")({ component: Pages });

function Pages() {
  const { t } = useTranslation("dashboard");
  const list = useQuery(orpc.pages.list.queryOptions());
  const pages = list.data?.filter((p) => p.kind === "page");
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-x-4">
        <PageHeader title={t("pages.title")} subtitle={t("pages.subtitle")} />
        {pages && pages.length > 0 && <NewPage className="mb-8" />}
      </div>
      {list.error && (
        <p role="alert" className="text-[14px] text-danger">
          {t("pages.failed")}
        </p>
      )}
      {pages?.length === 0 && (
        <Empty title={t("pages.emptyTitle")} text={t("pages.emptyText")}>
          <NewPage />
        </Empty>
      )}
      {pages && pages.length > 0 && (
        <List>
          {pages.map((page) => (
            <li key={page.id} className="rounded-lg pr-2">
              <PageTitle page={page} pinButton inputClass="min-h-14.5 bg-surface px-5 text-[15px] ring-1 ring-line">
                {(title) => (
                  <Link
                    to="/p/$pageId"
                    params={{ pageId: page.id }}
                    className="min-w-0 flex-1 truncate px-5 py-4 text-[15px] font-medium transition hover:bg-hover"
                  >
                    {title}
                  </Link>
                )}
              </PageTitle>
            </li>
          ))}
        </List>
      )}
    </>
  );
}
