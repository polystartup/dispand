import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { PageTitle } from "../components/dashboard/PageTitle.tsx";
import { EmptyPage, PageView } from "../components/dashboard/PageView.tsx";
import { api, orpc } from "../lib/api.ts";

export const Route = createFileRoute("/_app/p/$pageId")({ component: Page });

function Page() {
  const { t } = useTranslation("dashboard");
  const { pageId } = Route.useParams();
  const page = useQuery(orpc.pages.get.queryOptions({ input: { id: pageId } }));
  if (page.error && !page.data) {
    const gone = (page.error as { code?: string }).code === "NOT_FOUND";
    return (
      <div className="grid place-items-center rounded-2xl bg-surface px-6 py-16 text-center shadow-card">
        <p role="alert" className="text-[17px] font-medium">
          {gone ? t("page.gone") : t("page.failed")}
        </p>
        <Link to="/" className="mt-2 inline-flex min-h-11 items-center text-[14px] text-accent hover:underline">
          {t("page.goHome")}
        </Link>
      </div>
    );
  }
  if (!page.data) return null;
  // A new key per page: an edit in progress doesn't follow to the next page.
  return <Loaded key={page.data.id} page={page.data} />;
}

type LoadedPage = Awaited<ReturnType<typeof api.pages.get>>;

function Loaded({ page }: { page: LoadedPage }) {
  const { t } = useTranslation("dashboard");
  const heading = (title: string) => <h1 className="truncate text-[28px] font-semibold leading-tight tracking-tight">{title}</h1>;
  return (
    <PageView
      page={page}
      heading={
        page.kind === "page" ? (
          <PageTitle page={page} inputClass="bg-transparent text-[28px] font-semibold leading-tight tracking-tight">
            {heading}
          </PageTitle>
        ) : (
          heading(page.title)
        )
      }
      empty={<EmptyPage text={t("page.emptyText")} />}
    />
  );
}
