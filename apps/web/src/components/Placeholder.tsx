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
