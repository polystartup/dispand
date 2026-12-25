import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { AgentMarkdown } from "../components/chat/AgentText.tsx";
import { Empty, List } from "../components/settings/parts.tsx";
import { PageHeader } from "../components/Placeholder.tsx";
import { orpc } from "../lib/api.ts";
import { NEW_CONVERSATION, useChatSessions } from "../lib/chat-sessions-context.ts";

// The Help page: the user guide of the version the server runs, which ships with it (no internet needed), and Stem beside it.

export const Route = createFileRoute("/_app/help")({
  component: Help,
  validateSearch: z.object({
    /** A page of the guide, by its path (`agents/stem`). What the list is searched for stays out of the address: it may be private. */
    page: z.string().max(200).optional().catch(undefined),
  }),
});

function Help() {
  const { page } = Route.useSearch();
  return page ? <GuidePage path={page} /> : <GuideIndex />;
}

/** **Ask Stem**: a new conversation with Stem, its message started with `draft`. */
function AskStem({ draft }: { draft: string }) {
  const { t } = useTranslation("dashboard");
  const sessions = useChatSessions();
  const navigate = useNavigate();
  return (
    <Button
      variant="secondary"
      onClick={() => {
        sessions.newAssistantConversation(undefined, draft);
        void navigate({ to: "/assistant", search: { run: NEW_CONVERSATION } });
      }}
    >
      {t("help.ask")}
    </Button>
  );
}

function GuideIndex() {
  const { t, i18n } = useTranslation("dashboard");
  const [input, setInput] = useState("");
  const term = input.trim();
  const [q, setQ] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQ(term), 160);
    return () => clearTimeout(timer);
  }, [term]);
  const list = useQuery({ ...orpc.help.pages.queryOptions({ input: q ? { query: q } : {} }), placeholderData: keepPreviousData, staleTime: Infinity });
  const pages = list.data;
  const searchId = useId();
  // The list comes in the guide's order, a group's pages together; a search's, as found.
  const groups: { label: string; pages: NonNullable<typeof pages> }[] = [];
  for (const page of pages ?? []) {
    const last = groups.at(-1);
    if (last && (q || last.label === page.group)) last.pages.push(page);
    else groups.push({ label: q ? "" : page.group, pages: [page] });
  }
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-x-4">
        <PageHeader title={t("help.title")} subtitle={t("help.subtitle")} />
        <div className="mb-8">
          <AskStem draft={term} />
        </div>
      </div>
      <label htmlFor={searchId} className="mb-2 block text-sm font-medium">
        {t("help.search")}
      </label>
      <input
        id={searchId}
        type="search"
        value={input}
        maxLength={120}
        autoComplete="off"
        onChange={(event) => setInput(event.target.value)}
        className="mb-2 h-11 w-full rounded-lg border border-input bg-surface px-3 text-base text-fg"
      />
      <p role="status" className="mb-6 text-[13px] text-muted">
        {q && pages && !list.isPlaceholderData ? t("help.count", { count: pages.length }) : ""}
        {!i18n.language.startsWith("en") && <span className="block">{t("help.english")}</span>}
      </p>
      {list.isError && (
        <p role="alert" className="text-[14px] text-danger">
          {t("help.failed")}{" "}
          <button type="button" className="text-accent underline" onClick={() => void list.refetch()}>
            {t("help.retry")}
          </button>
        </p>
      )}
      {q && pages?.length === 0 && !list.isPlaceholderData && (
        <Empty title={t("help.emptyTitle", { query: q })} text={t("help.emptyText")}>
          <AskStem draft={q} />
        </Empty>
      )}
      {groups.map(
        (group) =>
          group.pages.length > 0 && (
            <section key={group.label} className="mb-10">
              {group.label && <h2 className="mb-3 text-[15px] font-semibold">{group.label}</h2>}
              <List>
                {group.pages.map((page) => (
                  <li key={page.path}>
                    <Link to="/help" search={{ page: page.path }} className="block min-h-11 px-5 py-3 transition hover:bg-hover">
                      <span className="block text-[15px] font-medium">{page.title}</span>
                      <span className="block text-[13px] text-muted">{page.description}</span>
                    </Link>
                  </li>
                ))}
              </List>
            </section>
          ),
      )}
    </>
  );
}

// Guide pages are hard-wrapped Markdown: their line breaks are no breaks, as on the docs site.
const article =
  "min-w-0 max-w-[65ch] text-base leading-relaxed text-fg [&_p]:whitespace-normal! [&_p+p]:mt-3 [&_h2]:mt-8! [&_h2]:mb-2 [&_h3]:mt-6! [&_ul]:my-2! [&_ol]:my-2! [&_blockquote]:my-3";

/** A heading's id as the docs site makes it (`Who receives what` → `who-receives-what`). */
const slug = (text: string) =>
  text
    .trim()
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");

function GuidePage({ path }: { path: string }) {
  const { t } = useTranslation("dashboard");
  const page = useQuery({ ...orpc.help.page.queryOptions({ input: { path } }), staleTime: Infinity, retry: false });
  const heading = useRef<HTMLHeadingElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const hash = useRouterState({ select: (s) => s.location.hash });
  // Opening a page puts the reader at its title, as a new page would; a link to a section, at that section, once the page is there.
  useEffect(() => {
    // Its sections' ids, as the docs site gives them: what its links' `#section` name.
    for (const h of body.current?.querySelectorAll("h2, h3, h4") ?? []) h.id = slug(h.textContent ?? "");
    const section = hash ? document.getElementById(decodeURIComponent(hash)) : null;
    if (section) section.scrollIntoView();
    else heading.current?.focus({ preventScroll: true });
  }, [page.data?.path, hash]);
  return (
    <article>
      <Link to="/help" search={{}} className="mb-4 inline-flex min-h-11 items-center gap-1.5 text-sm text-muted hover:text-fg">
        <ArrowLeft size={14} aria-hidden />
        {t("help.back")}
      </Link>
      {page.isError && (
        <p role="alert" className="text-[14px] text-danger">
          {page.error.message}
        </p>
      )}
      {page.data && (
        <>
          <div className="flex flex-wrap items-start justify-between gap-x-4">
            <header className="mb-8 min-w-0">
              <h1
                ref={heading}
                tabIndex={-1}
                // Only a target for focus, never a control: the global focus ring, unlayered, would win over a utility.
                style={{ outline: "none" }}
                className="font-heading text-[1.75rem] font-semibold leading-tight tracking-[-0.035em] wrap-anywhere sm:text-[2.125rem]"
              >
                {page.data.title}
              </h1>
              <p className="mt-1 text-base text-muted">{page.data.description}</p>
            </header>
            <div className="mb-8">
              <AskStem draft={t("help.askAbout", { title: page.data.title })} />
            </div>
          </div>
          <div ref={body} className={article}>
            <AgentMarkdown key={page.data.path} text={page.data.text} />
          </div>
        </>
      )}
    </article>
  );
}
