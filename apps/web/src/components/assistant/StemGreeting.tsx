import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

/** Stem's mark: a sprout rooted in Dispand's spectrum bar. `folded`, its leaves wait closed; `unfurl` opens them as it appears. */
function StemMark({ folded, unfurl }: { folded?: boolean; unfurl?: boolean }) {
  return (
    <div className="stem-mark" data-state={folded ? "folded" : unfurl ? "unfurl" : undefined} aria-hidden>
      <StemSprout />
    </div>
  );
}

export function StemSprout() {
  return (
    <svg viewBox="0 0 96 96" fill="none" strokeLinecap="round" aria-hidden>
      <g className="stem-leaf-left">
        <path fill="var(--stem-left)" d="M47 64C25 65 11 53 10 32C32 32 46 43 47 64Z" />
        <path stroke="var(--stem-vein)" strokeWidth="3" d="M48 72Q43 56 24 44" />
      </g>
      <g className="stem-leaf-right">
        <path fill="var(--stem-right)" d="M49 51C45 26 60 11 87 10C87 35 73 50 49 51Z" />
        <path stroke="var(--stem-vein)" strokeWidth="3" d="M48 57Q52 39 73 23" />
      </g>
      <path stroke="var(--stem-vein)" strokeWidth="3.6" d="M48 96V57" />
    </svg>
  );
}

/** How Stem meets a person, before its first key and in each empty conversation: the mark, its hello, and what comes next. */
export function StemGreeting({ title, children, ...mark }: { title?: string; folded?: boolean; unfurl?: boolean; children?: ReactNode }) {
  const { t } = useTranslation("assistant");
  return (
    <div className="flex flex-col items-center text-center">
      <StemMark {...mark} />
      <p className="mt-6 text-balance font-heading text-3xl leading-tight font-semibold tracking-[-0.045em] text-fg sm:text-4xl">{title ?? t("greeting")}</p>
      {/* Its line is kept while there is nothing to say yet, so the page doesn't jump. */}
      <p className="mt-2.5 min-h-[1.5em] max-w-sm text-balance text-base sm:text-[1.0625rem] text-muted">{children}</p>
    </div>
  );
}
