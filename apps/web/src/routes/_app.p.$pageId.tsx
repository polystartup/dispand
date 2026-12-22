import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { BuiltPage } from "../components/dashboard/BuiltPage.tsx";
import { PageTitle } from "../components/dashboard/PageTitle.tsx";
import { PageView } from "../components/dashboard/PageView.tsx";
import { api, orpc } from "../lib/api.ts";

export const Route = createFileRoute("/_app/p/$pageId")({ component: Page });

function Page() {
  const { t } = useTranslation("dashboard");
  const { pageId } = Route.useParams();
  // Not kept once left: a built page runs at its latest version, never the one read on an earlier visit, nor once it is deleted.
  const page = useQuery({ ...orpc.pages.get.queryOptions({ input: { id: pageId } }), gcTime: 0 });
  if (page.error && !page.data) {
    const gone = (page.error as { code?: string }).code === "NOT_FOUND";
    return (
      <div className="grid place-items-center rounded-2xl bg-surface px-6 py-16 text-center shadow-card">
        <p role="alert" className="text-[17px] font-medium">
          {gone ? t("page.gone") : t("page.failed")}
        </p>
        <Link to="/settings/pages" className="mt-2 inline-flex min-h-11 items-center text-[14px] text-accent hover:underline">
          {t("page.seeAll")}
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
  useEffect(() => {
    document.title = `${page.title} · Dispand`;
    return () => void (document.title = "Dispand");
  }, [page.title]);
  // On a phone the app's top bar holds a built page's menu, beside the search, and the title is a compact line under the bar (the title input, while renamed, covers the bar).
  if (page.built)
    return (
      <BuiltPage
        page={page}
        latest={page.built}
        heading={(onRestored) => (
          <PageTitle
            page={page}
            built
            onRestored={onRestored}
            inputClass="bg-surface text-[16px] font-semibold max-md:fixed max-md:inset-x-0 max-md:top-0 max-md:z-30 max-md:h-12 max-md:rounded-none max-md:px-4"
            menuClass="max-md:fixed max-md:top-0.5 max-md:right-16 max-md:z-20"
          >
            {(title) => (
              <h1 className="min-w-0 truncate text-[16px] font-semibold max-md:flex-1 max-md:bg-surface max-md:px-4 max-md:py-1.5 max-md:text-[14px]">
                {title}
              </h1>
            )}
          </PageTitle>
        )}
      />
    );
  const heading = (
    <PageTitle page={page} built={false} inputClass="bg-transparent text-[28px] font-semibold leading-tight tracking-tight">
      {(title) => <h1 className="truncate text-[28px] font-semibold leading-tight tracking-tight">{title}</h1>}
    </PageTitle>
  );
  return <PageView page={page} heading={heading} />;
}
