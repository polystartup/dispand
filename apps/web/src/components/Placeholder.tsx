import { useTranslation } from "react-i18next";
import { usePageTitle } from "../lib/page-title.ts";

export function PageHeader({ title, subtitle }: { title: string; subtitle?: string }) {
  usePageTitle(title);
  return (
    <header className="mb-8 min-w-0">
      <h1 className="font-heading text-[1.75rem] font-semibold leading-tight tracking-[-0.035em] wrap-anywhere sm:text-[2.125rem]">{title}</h1>
      {subtitle && <p className="mt-1 text-base text-muted">{subtitle}</p>}
    </header>
  );
}

/** Screen that is not built yet. */
export function Placeholder({ title, subtitle }: { title: string; subtitle?: string }) {
  const { t } = useTranslation("dashboard");
  return (
    <>
      <PageHeader title={title} />
      <div className="grid place-items-center rounded-2xl bg-surface px-6 py-16 text-center shadow-card">
        <p className="text-[17px] font-medium">{t("placeholder.soon")}</p>
        <p className="mt-1 max-w-sm text-[14px] text-muted">{subtitle ?? t("placeholder.soonText")}</p>
      </div>
    </>
  );
}
