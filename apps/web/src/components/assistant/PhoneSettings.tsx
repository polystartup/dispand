import { ChevronLeft, ChevronRight } from "lucide-react";
import { type ComponentProps, type CSSProperties, type ReactNode, type RefObject, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SheetClose, SheetContent, SheetTitle } from "@/components/ui/sheet";
import type { Column, OneColumn } from "../settings/HarnessModelPicker.tsx";

const PHONE = "(max-width: 639px)";

export function usePhone() {
  return useSyncExternalStore(
    (changed) => {
      const query = window.matchMedia(PHONE);
      query.addEventListener("change", changed);
      return () => query.removeEventListener("change", changed);
    },
    () => window.matchMedia(PHONE).matches,
    // The server has no screen: it renders the wide layout, and a phone switches after hydration.
    () => false,
  );
}

/** A phone's keyboard may cover the page without resizing it: the sheet stays in what is left visible. */
function useVisibleArea() {
  const [style, setStyle] = useState<CSSProperties>({});
  useEffect(() => {
    const area = window.visualViewport;
    if (!area) return;
    const fit = () => setStyle({ bottom: Math.max(0, window.innerHeight - area.offsetTop - area.height), maxHeight: area.height * 0.92 });
    fit();
    area.addEventListener("resize", fit);
    area.addEventListener("scroll", fit);
    return () => {
      area.removeEventListener("resize", fit);
      area.removeEventListener("scroll", fit);
    };
  }, []);
  return style;
}

/** The bottom sheet. In a picker, Escape goes back to the summary; on the summary it closes. */
export function PhoneSheetContent({
  column,
  onBack,
  ...props
}: { column: Column | null; onBack: () => void } & Pick<ComponentProps<typeof SheetContent>, "children">) {
  const style = useVisibleArea();
  return (
    <SheetContent
      side="bottom"
      showCloseButton={false}
      aria-describedby={undefined}
      style={style}
      onEscapeKeyDown={(e) => {
        if (!column) return;
        e.preventDefault();
        onBack();
      }}
      className="max-h-[92dvh] gap-0 rounded-t-2xl bg-surface pb-[env(safe-area-inset-bottom)]"
      {...props}
    />
  );
}

/** The summary of the settings, or the full-width list of one of them: a single one opens straight on its list. */
export function PhoneSettings({
  rows,
  title,
  status,
  query,
  search,
  column,
  onColumn,
  openedRef,
  scope,
  alerts,
}: Parameters<OneColumn["render"]>[0] & {
  /** The summary's heading. */
  title: string;
  column: Column | null;
  onColumn: (column: Column | null) => void;
  /** The row last opened, which takes the focus back. */
  openedRef: RefObject<Column | null>;
  /** Whose the model settings are, said under the rows. */
  scope: string | null;
  alerts: ReactNode;
}) {
  const { t } = useTranslation(["assistant", "agents"]);
  const back = useRef<HTMLButtonElement>(null);
  const buttons = useRef(new Map<Column, HTMLButtonElement>());
  const current = rows.length === 1 ? rows[0] : rows.find((r) => r.column === column);
  // A picker opened or left here slides; the sheet opening on one shows it as it is.
  const view = current?.column ?? null;
  const [shown, setShown] = useState(view);
  const [moved, setMoved] = useState(false);
  if (shown !== view) {
    setShown(view);
    setMoved(true);
  }
  const searched = current?.column === "agents" || current?.column === "models" ? current.column : null;
  useEffect(() => {
    if (column) {
      openedRef.current = column;
      back.current?.focus();
    } else if (openedRef.current) buttons.current.get(openedRef.current)?.focus();
  }, [column, openedRef]);
  return (
    <>
      <div className="flex min-h-14 shrink-0 items-center gap-1 px-2">
        {current && rows.length > 1 && (
          <Button ref={back} type="button" variant="ghost" className="gap-1 px-2" onClick={() => onColumn(null)}>
            <ChevronLeft aria-hidden />
            {t("back")}
          </Button>
        )}
        <SheetTitle className="min-w-0 flex-1 truncate px-2 text-base">{current && rows.length > 1 ? t(`rows.${current.column}`) : title}</SheetTitle>
        <SheetClose asChild>
          <Button type="button" variant="ghost" className="text-accent">
            {t("done")}
          </Button>
        </SheetClose>
      </div>
      {searched && (
        <div className="shrink-0 px-3 pb-2">
          <Input
            type="search"
            aria-label={t(`agents:picker.search.${searched}`)}
            placeholder={t(`agents:picker.search.${searched}`)}
            value={query(searched)}
            onChange={(e) => search(searched, e.target.value)}
          />
        </div>
      )}
      <div className="min-h-0 overflow-x-clip overflow-y-auto overscroll-contain">
        <div
          key={view ?? ""}
          className={
            !moved
              ? undefined
              : current
                ? "animate-in fade-in-0 slide-in-from-right-10 duration-220 ease-out"
                : "animate-in fade-in-0 slide-in-from-left-6 duration-180 ease-out"
          }
        >
          {current ? (
            // The desktop list's rows and fields, at a finger's size.
            <div className="p-2 [&_button]:min-h-11 [&_input]:h-11">{current.list}</div>
          ) : (
            <>
              <div className="m-2 space-y-0.5 rounded-xl bg-stripe p-1">
                {rows.map((r) => (
                  <button
                    key={r.column}
                    ref={(button) => {
                      if (button) buttons.current.set(r.column, button);
                    }}
                    type="button"
                    className="flex min-h-14 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[15px] hover:bg-hover"
                    onClick={() => {
                      search(r.column, "");
                      onColumn(r.column);
                    }}
                  >
                    <span className="shrink-0">{t(`rows.${r.column}`)}</span>{" "}
                    <span className="ml-auto min-w-0 text-right text-muted wrap-anywhere">{r.value}</span>
                    <ChevronRight aria-hidden className="size-4 shrink-0 text-muted" />
                  </button>
                ))}
              </div>
              {status}
              {scope && <p className="px-4 py-3 text-[13px] text-muted">{scope}</p>}
            </>
          )}
        </div>
        {alerts}
      </div>
    </>
  );
}
