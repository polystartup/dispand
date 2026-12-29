import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { ConversationFilter as Filter } from "../../lib/conversation-filter.ts";

/** Past this many agents, a search field heads the list. */
export const SEARCH_FROM = 8;

/** An agent the person can open, and how much of its work under way they may open (`more`: past the page that was read). */
export type FilterAgent = { id: string; name: string; atWork: number };

type Option = { value: Filter; label: string; atWork?: number };

/** One choice of the list: picked with a click, or with Enter from the list or its search field, which keep the focus. */
function OptionRow({
  id,
  option,
  selected,
  active,
  atWork,
  onPick,
  onPoint,
  onKeyDown,
}: Readonly<{
  id: string;
  option: Option;
  selected: boolean;
  active: boolean;
  atWork: string | null;
  onPick: () => void;
  onPoint: () => void;
  onKeyDown: (event: KeyboardEvent) => void;
}>) {
  return (
    <div
      id={id}
      role="option"
      tabIndex={-1}
      aria-selected={selected}
      onClick={onPick}
      onKeyDown={onKeyDown}
      onPointerMove={onPoint}
      className={cn("flex min-h-11 cursor-default items-center gap-2.5 rounded-xl px-2.5 text-[0.875rem] text-fg", active && "bg-selected")}
    >
      <span className="grid w-3.5 shrink-0 place-items-center">
        {selected ? <Check size={14} aria-hidden className="text-accent" /> : atWork && <span aria-hidden className="size-2 rounded-full bg-success" />}
      </span>
      <span className="min-w-0 flex-1 truncate">{option.label}</span>
      {atWork && <span className="shrink-0 text-[0.75rem] text-muted">{atWork}</span>}
    </div>
  );
}

/**
 * Whose conversations the sidebar shows: the person's own, those others share, or one agent's, those at work first. A button
 * opening a listbox, moved through with the arrows (from the search field once there is one), picked with Enter, closed with Esc.
 */
export function ConversationFilter({
  value,
  agents,
  more,
  onChange,
}: Readonly<{ value: Filter; agents: FilterAgent[]; more: boolean; onChange: (value: Filter) => void }>) {
  const { t, i18n } = useTranslation("shell");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const id = useId();
  const byName = (a: FilterAgent, b: FilterAgent) => a.name.localeCompare(b.name, i18n.language);
  const sorted = [...agents.filter((a) => a.atWork).sort(byName), ...agents.filter((a) => !a.atWork).sort(byName)];
  const searchable = agents.length > SEARCH_FROM;
  const needle = query.trim().toLocaleLowerCase(i18n.language);
  const found = needle ? sorted.filter((a) => a.name.toLocaleLowerCase(i18n.language).includes(needle)) : sorted;
  const options: Option[] = [
    ...(needle
      ? []
      : [
          { value: "personal" as const, label: t("history.personal") },
          { value: "workspace" as const, label: t("history.workspace") },
        ]),
    ...found.map((a) => ({ value: `agent:${a.id}` as const, label: a.name, atWork: a.atWork })),
  ];
  const current = value.startsWith("agent:") ? agents.find((a) => `agent:${a.id}` === value) : undefined;
  const label = current?.name ?? t(value === "workspace" ? "history.workspace" : "history.personal");
  const optionId = (i: number) => `${id}-${i}`;
  const pick = (next: Filter) => {
    setOpen(false);
    onChange(next);
  };
  const keys = (event: KeyboardEvent) => {
    const last = options.length - 1;
    const move = { ArrowDown: Math.min(active + 1, last), ArrowUp: Math.max(active - 1, 0), Home: 0, End: last }[event.key];
    if (move !== undefined) {
      event.preventDefault();
      setActive(move);
      document.getElementById(optionId(move))?.scrollIntoView?.({ block: "nearest" });
    } else if (event.key === "Enter" && options[active]) {
      event.preventDefault();
      pick(options[active].value);
    }
  };
  const atWork = (n: number) => t("history.filter.atWork", { n, more: more ? "+" : "" });
  const firstAgent = options.findIndex((o) => o.value.startsWith("agent:"));
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) return;
        setQuery("");
        // From the whole list, as the search is cleared.
        setActive(Math.max(0, ["personal", "workspace", ...sorted.map((a) => `agent:${a.id}`)].indexOf(value)));
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-haspopup="listbox"
          aria-label={t("history.filter.label", { choice: label })}
          className="flex min-h-11 w-full items-center gap-2 rounded-xl border border-line bg-surface px-3 text-left text-[0.8125rem] font-semibold text-fg hover:bg-hover"
        >
          {!!current?.atWork && <span aria-hidden className="size-2 shrink-0 rounded-full bg-success" />}
          <span className="min-w-0 flex-1 truncate">{label}</span>
          <ChevronDown size={14} aria-hidden className="shrink-0 text-muted" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        className="w-[max(var(--radix-popover-trigger-width),16rem)] p-2"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (searchable ? search.current : list.current)?.focus();
        }}
      >
        {searchable && (
          <input
            ref={search}
            role="combobox"
            aria-expanded
            aria-controls={`${id}-list`}
            aria-activedescendant={options[active] ? optionId(active) : undefined}
            aria-autocomplete="list"
            aria-label={t("history.filter.search")}
            placeholder={t("history.filter.search")}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={keys}
            className="mb-1.5 h-11 w-full rounded-xl border border-input bg-surface px-3 text-[0.875rem] text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        )}
        <ul
          ref={list}
          id={`${id}-list`}
          role="listbox"
          tabIndex={searchable ? -1 : 0}
          aria-label={t("history.filter.list")}
          aria-activedescendant={!searchable && options[active] ? optionId(active) : undefined}
          onKeyDown={searchable ? undefined : keys}
          className="max-h-[min(60vh,24rem)] overflow-y-auto outline-none"
        >
          {options.map((option, i) => (
            <li key={option.value} role="presentation">
              {i === firstAgent && (
                <div role="presentation" className={cn("px-2.5 pb-1 text-[0.75rem] font-medium text-muted", i > 0 && "mt-1.5 border-t border-line pt-2")}>
                  {t("history.filter.agents")}
                </div>
              )}
              <OptionRow
                id={optionId(i)}
                option={option}
                selected={option.value === value}
                active={i === active}
                atWork={option.atWork ? atWork(option.atWork) : null}
                onPick={() => pick(option.value)}
                onPoint={() => setActive(i)}
                onKeyDown={keys}
              />
            </li>
          ))}
        </ul>
        {!options.length && (
          <p role="status" className="px-2.5 py-2 text-[0.8125rem] text-muted">
            {t("history.filter.noMatch", { query: query.trim() })}
          </p>
        )}
        {needle && !!options.length && (
          <p role="status" className="px-2.5 pt-1.5 text-[0.75rem] text-muted">
            {t("history.filter.found", { n: options.length, total: agents.length })}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
