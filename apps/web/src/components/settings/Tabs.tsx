import { Link } from "@tanstack/react-router";
import { Tabs as TabsPrimitive } from "radix-ui";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useChangedFrom } from "../../lib/changed-from.ts";
import { reducedMotion } from "../../lib/motion.ts";

const tab = "inline-flex min-h-11 items-center rounded-xl px-4 text-sm font-medium transition";

/** Route-based tabs at the top of a settings page: each tab is a link, the current one is marked. */
export function Tabs({ tabs }: { tabs: readonly { to: string; label: string }[] }) {
  const { t } = useTranslation("settings");
  return (
    <nav aria-label={t("tabs")} className="mb-6 flex flex-wrap gap-1">
      {tabs.map((t) => (
        <Link
          key={t.to}
          to={t.to}
          activeOptions={{ exact: true }}
          className={tab}
          inactiveProps={{ className: "text-muted hover:bg-hover hover:text-fg" }}
          activeProps={{ className: "bg-primary text-primary-foreground", "aria-current": "page" }}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}

/** Tabs of one page that switch in place: the selected one is marked, `onSelect` gets its key. */
export function StateTabs<K extends string>({
  label,
  tabs,
  selected,
  onSelect,
  children,
}: {
  label: string;
  tabs: readonly (readonly [K, string])[];
  selected: K;
  onSelect: (key: K) => void;
  children: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const from = useChangedFrom(selected);
  // The selected tab's background comes from the one left: it moves to a neighbour on the same row, and
  // fades in after a jump or across rows. The tab itself is selected at once.
  useLayoutEffect(() => {
    const keys = tabs.map(([key]) => key);
    const [left, next] = [keys.indexOf(from!), keys.indexOf(selected)].map((i) => list.current?.querySelectorAll<HTMLElement>('[role="tab"]')[i]);
    if (!left || !next?.animate || reducedMotion()) return;
    const neighbour = Math.abs(keys.indexOf(from!) - keys.indexOf(selected)) === 1 && left.offsetTop === next.offsetTop;
    const edges = {
      left: [`${left.offsetLeft - next.offsetLeft}px`, "0px"],
      right: [`${next.offsetLeft + next.offsetWidth - left.offsetLeft - left.offsetWidth}px`, "0px"],
    };
    next.animate(neighbour ? edges : { opacity: [0, 1] }, {
      pseudoElement: "::before",
      duration: neighbour ? 190 : 140,
      easing: neighbour ? "cubic-bezier(.16,1,.3,1)" : "ease-out",
    });
    // Only a change of tab moves it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);
  return (
    <TabsPrimitive.Root value={selected} onValueChange={(key) => onSelect(key as K)}>
      <TabsPrimitive.List ref={list} aria-label={label} className="isolate mb-6 flex flex-wrap gap-1">
        {tabs.map(([key, text]) => (
          <TabsPrimitive.Trigger
            key={key}
            value={key}
            type="button"
            // Its background is drawn under every tab's text, so it can pass under a neighbour's.
            className={
              selected === key
                ? `${tab} relative text-primary-foreground before:absolute before:inset-0 before:-z-10 before:rounded-xl before:bg-primary`
                : `${tab} text-muted hover:bg-hover hover:text-fg`
            }
          >
            {text}
          </TabsPrimitive.Trigger>
        ))}
      </TabsPrimitive.List>
      {children}
    </TabsPrimitive.Root>
  );
}
