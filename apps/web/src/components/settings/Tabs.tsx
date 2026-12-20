import { Link } from "@tanstack/react-router";
import { Tabs as TabsPrimitive } from "radix-ui";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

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
  return (
    <TabsPrimitive.Root value={selected} onValueChange={(key) => onSelect(key as K)}>
      <TabsPrimitive.List aria-label={label} className="mb-6 flex flex-wrap gap-1">
        {tabs.map(([key, text]) => (
          <TabsPrimitive.Trigger
            key={key}
            value={key}
            type="button"
            className={selected === key ? `${tab} bg-primary text-primary-foreground` : `${tab} text-muted hover:bg-hover hover:text-fg`}
          >
            {text}
          </TabsPrimitive.Trigger>
        ))}
      </TabsPrimitive.List>
      {children}
    </TabsPrimitive.Root>
  );
}
