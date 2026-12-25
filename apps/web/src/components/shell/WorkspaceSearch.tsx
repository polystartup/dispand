import shell from "#web-shell";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ArrowUpRight, Search, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { conversationTarget, useAgentAndPerson } from "../../lib/conversation-link.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { managesWorkspace } from "../../lib/roles.ts";
import type { ShellPerson, ShellWorkspace } from "../../shell/contract.ts";
import { useShellText } from "./ShellPlace.tsx";
import { useHasConnections } from "../settings/ConnectedApps.tsx";
import { visibleWorkspaceDestinations } from "./workspace-destinations.ts";

export function isWorkspaceSearchShortcut(event: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "key" | "isComposing">) {
  return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && !event.isComposing && event.key.toLowerCase() === "k";
}

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  person: ShellPerson;
  opener?: HTMLElement | null;
  onSelectResult?: () => void;
};
type Hit = { key: string; label: string; detail?: string; select: () => void };
type RecordHit = { id: string; name: string };
const conversationStates = ["approval", "question", "failed", "working", "completed", "paused", "queued", "stopped", "waiting", "idle"] as const;
const groupOrder = [
  "pages",
  "agents",
  "workflows",
  "goTo",
  "memories",
  "plugins",
  "tools",
  "skills",
  "harnesses",
  "runners",
  "people",
  "tables",
  "help",
  "personalConversations",
  "workspaceConversations",
] as const;
type Group = (typeof groupOrder)[number];

export function WorkspaceSearch({ open, onOpenChange, person, onSelectResult, opener }: Props) {
  const { current } = useWorkspaces();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && current && (
        <SearchContents
          opener={opener}
          key={current.workspaceId}
          workspace={current}
          person={person}
          onSelectResult={onSelectResult}
          close={() => onOpenChange(false)}
        />
      )}
    </Dialog>
  );
}

type SearchContext = Pick<Props, "person"> & { workspace: ShellWorkspace };

function useSearchResults({ workspace, person }: SearchContext, normalized: string) {
  const { t } = useTranslation(["search", "shell"]);
  const shellText = useShellText();
  const agentAndPerson = useAgentAndPerson();
  const navigateTo = useNavigate();
  const navigate: typeof navigateTo = async (options) => {
    await navigateTo(options);
    // Editors and dialogs opened by a deep link manage their own focus.
    requestAnimationFrame(() => {
      if (!document.activeElement?.closest("main, [role=dialog][data-state=open], [role=menu][data-state=open]")) {
        document.querySelector<HTMLElement>("main")?.focus({ preventScroll: true });
      }
    });
  };
  const [term, setTerm] = useState("");
  const query = normalized.toLocaleLowerCase();
  const matches = (label: string) => !!query && label.toLocaleLowerCase().includes(query);
  useEffect(() => {
    const timer = setTimeout(() => setTerm(normalized), 160);
    return () => clearTimeout(timer);
  }, [normalized]);
  const enabled = !!term && term === normalized;
  const resources = useQuery(orpc.search.resources.queryOptions({ input: { query: term }, enabled, gcTime: 0 }));
  const guide = useQuery(orpc.help.pages.queryOptions({ input: { query: term }, enabled, staleTime: Infinity }));
  const states = conversationStates.filter((state) => term && t(`shell:history.state.${state}`).toLocaleLowerCase().includes(term.toLocaleLowerCase()));
  const conversations = useQuery(orpc.runs.conversations.queryOptions({ input: { query: term, ...(states.length > 0 && { states }) }, enabled, gcTime: 0 }));
  const manages = managesWorkspace(workspace.role);
  const connected = useHasConnections();
  const groups: Record<Group, Hit[]> = {
    pages: [],
    agents: [],
    workflows: [],
    goTo: [],
    memories: [],
    plugins: [],
    tools: [],
    skills: [],
    harnesses: [],
    runners: [],
    people: [],
    tables: [],
    help: [],
    personalConversations: [],
    workspaceConversations: [],
  };
  // A destination: its tabs and parts show the destination they are in.
  function staticHit(label: string, select: () => void, detail?: string) {
    if (matches(label)) groups.goTo.push({ key: `nav-${label}`, label, detail, select });
  }
  staticHit(t("shell:inbox.label"), () => void navigate({ to: "/inbox" }));
  staticHit(t("shell:nav.help"), () => void navigate({ to: "/help" }));
  for (const destination of visibleWorkspaceDestinations(manages, connected)) {
    staticHit(t(`shell:${destination.label}`), () => void navigate({ to: destination.to }));
    for (const { label, to } of destination.aliases) staticHit(t(`shell:${label}`), () => void navigate({ to }), t(`shell:${destination.label}`));
  }
  try {
    for (const { label, href } of shell.searchEntries?.({ workspace, person, t: shellText }) ?? []) {
      staticHit(label, () => window.location.assign(href));
    }
  } catch {
    // A shell's optional account entries can fail without hiding the workspace's results.
  }
  const found = enabled && !resources.isError ? resources.data : undefined;
  if (found) {
    const add = (group: Group, rows: RecordHit[], select: (id: string) => void) => {
      groups[group].push(...rows.map(({ id, name }) => ({ key: `${group}-${id}`, label: name, select: () => select(id) })));
    };
    add("pages", found.pages, (id) => void navigate({ to: "/p/$pageId", params: { pageId: id } }));
    add("agents", found.agents, (id) => void navigate({ to: "/settings/agents/$id", params: { id } }));
    add("workflows", found.workflows, (id) => void navigate({ to: "/settings/workflows/$id", params: { id } }));
    for (const memory of found.memories) {
      const search = { tab: "memory" as const, memory: memory.id };
      const { tableId, scope } = memory;
      // The reader's own private memory with an agent is on the Memory page.
      const agentId = scope === "person" ? null : memory.agentId;
      groups.memories.push({
        key: `memory-${memory.id}`,
        label: memory.name,
        select: () => {
          if (tableId) void navigate({ to: "/settings/data/$tableId", params: { tableId }, search });
          else if (agentId) void navigate({ to: "/settings/agents/$id", params: { id: agentId }, search });
          else void navigate({ to: "/settings/memory", search: { memory: memory.id } });
        },
      });
    }
    add("plugins", found.plugins, (plugin) => void navigate({ to: "/settings/plugins/installed", search: { plugin } }));
    add("tools", found.tools, (tool) => void navigate({ to: "/settings/tools", search: { tool } }));
    add("skills", found.skills, (skill) => void navigate({ to: "/settings/skills", search: { skill } }));
    add("harnesses", found.harnesses, (harness) => void navigate({ to: "/settings/harnesses", search: { harness } }));
    add("runners", found.runners, (runner) => void navigate({ to: "/settings/harnesses/runners", search: { runner } }));
    if (manages) add("people", found.people, (person) => void navigate({ to: "/settings/people", search: { person } }));
    for (const field of found.fields) {
      groups.tables.push({
        key: `field-${field.id}`,
        label: field.name,
        detail: field.tableName,
        select: () => void navigate({ to: "/settings/data/$tableId", params: { tableId: field.tableId }, search: { field: field.id } }),
      });
    }
    add("tables", found.tables, (tableId) => void navigate({ to: "/settings/data/$tableId", params: { tableId } }));
  }
  // The guide's pages that hold the words, those naming them in their title or description first.
  for (const page of (enabled && guide.data) || []) {
    if (groups.help.length === 5) break;
    groups.help.push({
      key: `help-${page.path}`,
      label: page.title,
      detail: page.group || undefined,
      select: () => void navigate({ to: "/help", search: { page: page.path } }),
    });
  }
  if (enabled && !conversations.isError) {
    for (const row of conversations.data ?? []) {
      groups[row.scope === "personal" ? "personalConversations" : "workspaceConversations"].push({
        key: `conversation-${row.id}`,
        label: row.title ?? t("shell:history.untitled"),
        detail: [
          agentAndPerson(row),
          ...(row.scope === "personal" && row.shared ? [t("shell:history.shared")] : []),
          t(`shell:history.state.${row.state}`),
        ].join(" · "),
        select: () => void navigate(conversationTarget(row)),
      });
    }
  }
  const loading = !!query && (!enabled || resources.isFetching || conversations.isFetching || guide.isFetching);
  const paused = enabled && (resources.isPaused || conversations.isPaused || guide.isPaused);
  const failed = enabled && (resources.isError || conversations.isError || guide.isError);
  function retry() {
    if (resources.isError) void resources.refetch();
    if (guide.isError) void guide.refetch();
    if (conversations.isError) void conversations.refetch();
  }
  return { groups, loading, paused, failed, retry };
}

function SearchContents({ close, onSelectResult, opener, ...context }: SearchContext & Pick<Props, "onSelectResult" | "opener"> & { close: () => void }) {
  const { t } = useTranslation(["search", "common"]);
  const [input, setInput] = useState("");
  const normalized = input.trim();
  const { groups, loading, paused, failed, retry } = useSearchResults(context, normalized);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const leaving = useRef(false);
  const [selection, setSelection] = useState<string | null>(null);
  const hits = groupOrder.flatMap((group) => groups[group]);
  // New groups can arrive above the option selected with the arrow keys. Keep its identity.
  const active = hits.length
    ? Math.max(
        0,
        hits.findIndex((hit) => hit.key === selection),
      )
    : -1;
  const optionId = (index: number) => `${listId}-${index}`;
  function move(delta: number) {
    if (!hits.length) return;
    const next = (active + hits.length + delta) % hits.length;
    setSelection(hits[next]!.key);
    document.getElementById(optionId(next))?.scrollIntoView?.({ block: "nearest" });
  }
  function choose(hit: Hit) {
    leaving.current = true;
    close();
    onSelectResult?.();
    hit.select();
  }
  return (
    <DialogContent
      aria-describedby={undefined}
      className="top-[min(22dvh,9rem)] flex max-h-[72dvh] max-w-xl translate-y-0 flex-col gap-0 overflow-hidden rounded-2xl p-0 shadow-pop"
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        returnTo.current = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
        inputRef.current?.focus();
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (leaving.current) return;
        const target = returnTo.current?.isConnected ? returnTo.current : document.querySelector<HTMLElement>("main");
        target?.focus({ preventScroll: true });
      }}
    >
      <DialogTitle className="sr-only">{t("title")}</DialogTitle>
      <div className="flex items-center gap-3 px-4">
        <Search size={18} className="shrink-0 text-muted" aria-hidden />
        <input
          ref={inputRef}
          role="combobox"
          aria-label={t("title")}
          aria-expanded
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={active >= 0 ? optionId(active) : undefined}
          autoComplete="off"
          maxLength={120}
          value={input}
          placeholder={t("placeholder")}
          onChange={(event) => {
            setInput(event.target.value);
            setSelection(null);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              move(event.key === "ArrowDown" ? 1 : -1);
            } else if (event.key === "Enter" && hits[active]) {
              event.preventDefault();
              choose(hits[active]);
            }
          }}
          className="my-1.5 h-11 min-w-0 flex-1 rounded-lg bg-transparent px-2 text-base text-fg placeholder:text-muted focus-visible:outline-offset-0"
        />
        <DialogClose
          aria-label={t("common:actions.close")}
          className="touch-area relative grid size-9 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover"
        >
          <X size={16} aria-hidden />
        </DialogClose>
      </div>
      <div className={normalized ? "min-h-0 overflow-y-auto p-2 pt-0" : ""}>
        <div role="listbox" id={listId} aria-label={t("results")}>
          {groupOrder.map(
            (group) =>
              groups[group].length > 0 && (
                <div key={group} role="group" aria-label={t(`groups.${group}`)}>
                  <div aria-hidden className="px-3 pb-1 pt-3 text-xs font-medium text-muted">
                    {t(`groups.${group}`)}
                  </div>
                  {groups[group].map((hit, localIndex) => {
                    const i = hits.indexOf(groups[group][0]!) + localIndex;
                    return (
                      <button
                        type="button"
                        tabIndex={-1}
                        key={hit.key}
                        id={optionId(i)}
                        role="option"
                        aria-selected={active === i}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => choose(hit)}
                        className="flex min-h-11 w-full text-left cursor-pointer items-center justify-between gap-3 rounded-lg px-3 text-sm hover:bg-hover aria-selected:bg-active"
                      >
                        <span className="min-w-0">
                          <span className="block truncate">{hit.label}</span>{" "}
                          {hit.detail && <span className="block truncate text-xs text-muted">{hit.detail}</span>}
                        </span>
                        {active === i && <ArrowUpRight size={14} aria-hidden className="shrink-0 text-muted" />}
                      </button>
                    );
                  })}
                </div>
              ),
          )}
        </div>
        <div role="status" className="text-sm text-muted">
          {loading && <p className="px-3 py-3">{t("loading")}</p>}
          {paused && <p className="px-3 py-3">{t("offline")}</p>}
          {failed && (
            <p className="px-3 py-3">
              {t("failed")}{" "}
              <button type="button" className="text-accent underline" onClick={retry}>
                {t("retry")}
              </button>
            </p>
          )}
          {normalized && !loading && !paused && !failed && !hits.length && <p className="px-3 py-5">{t("empty", { query: normalized })}</p>}
        </div>
      </div>
    </DialogContent>
  );
}
