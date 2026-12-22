import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { StemMark, type StemState } from "./StemMark.tsx";

/** How Stem meets a person, before its first key and in each empty conversation: the mark, its hello, and what comes next. */
export function StemGreeting({
  title,
  children,
  folded,
  unfurl,
  state = "idle",
}: {
  title?: string;
  state?: StemState;
  folded?: boolean;
  unfurl?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation("assistant");
  return (
    <div className="flex flex-col items-center text-center">
      <div className="stem-mark short-chat:*:size-12" data-state={unfurl && !folded ? "unfurl" : undefined}>
        <StemMark size={80} state={folded ? "static" : state} />
      </div>
      <p className="mt-6 text-balance font-heading text-3xl leading-tight font-semibold tracking-[-0.045em] text-fg sm:text-4xl short-chat:mt-2 short-chat:text-2xl">
        {title ?? t("greeting")}
      </p>
      {/* Its line is kept while there is nothing to say yet, so the page doesn't jump. */}
      <p className="mt-2.5 min-h-[1.5em] max-w-sm text-balance text-base sm:text-[1.0625rem] text-muted short-chat:mt-1 short-chat:text-sm">{children}</p>
    </div>
  );
}
