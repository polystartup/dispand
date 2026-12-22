import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import type { RunSnapshot } from "../../lib/run-state.ts";
import { OpenDraft } from "./OpenDraft.tsx";

type Summary = Awaited<ReturnType<typeof api.deliverables.ofRun>>[number];

/**
 * The mail drafts a run's agent prepared, each as a card with its state in words and "Open", which expands the draft in
 * place. They are read again when the run says something new (a message, a question answered or closed). `openId`: the
 * draft to show open (from the Inbox's "Open draft").
 */
export function RunDrafts({ run, openId }: { run: RunSnapshot | null; openId?: string }) {
  const { t } = useTranslation("deliverables");
  const runId = run?.run.id ?? "";
  const signal = run ? `${run.run.status}${run.messages.length}${run.questions.map((q) => q.status[0]).join("")}` : "";
  const drafts = useQuery({
    ...orpc.deliverables.ofRun.queryOptions({ input: { runId } }),
    queryKey: [...orpc.deliverables.ofRun.queryKey({ input: { runId } }), signal],
    enabled: !!run,
    retry: false,
    // The cards stay (and the open ones keep their edits) while this run's news is read, never another run's.
    placeholderData: (previous, query) => ((query?.queryKey[1] as { input?: { runId?: string } } | undefined)?.input?.runId === runId ? previous : undefined),
  });
  const agents = useQuery({ ...orpc.agents.list.queryOptions(), enabled: !!drafts.data?.length });
  if (!drafts.data?.length) return null;
  const agent = agents.data?.find((a) => a.id === run?.run.agentId)?.name ?? t("theAgent");
  return (
    <section aria-label={t("drafts")} className="mt-3 flex flex-col gap-4">
      {drafts.data.map((d) => (
        <DraftCard key={d.id} draft={d} agent={agent} defaultOpen={d.id === openId} />
      ))}
    </section>
  );
}

/** Where a draft stands, in words: the review's state and the version, or that it was sent or is gone. */
function useStateLine(d: Summary): string {
  const { t } = useTranslation("deliverables");
  const format = useFormat();
  const by = d.review?.answeredBy;
  const userId = by?.type === "user" ? by.userId : undefined;
  const people = useQuery({ ...orpc.agents.people.queryOptions(), enabled: !!userId && d.review?.state === "reviewed" });
  if (d.state === "sent") return t("stateSent", { time: d.sentAt ? format.time(d.sentAt) : "" });
  if (d.state === "sentElsewhere") return t("stateSentElsewhere", { time: d.sentAt ? format.time(d.sentAt) : "" });
  if (d.state === "gone") return t("stateGone");
  if (d.review?.state === "open") return t("stateRequested", { version: d.review.version });
  if (d.review?.state === "changes") return t("stateChanges", { version: d.review.version });
  if (d.review?.state === "reviewed") {
    const name = people.data?.find((p) => p.id === userId)?.name;
    return name ? t("stateReviewed", { name, version: d.review.version }) : t("stateReviewedUnnamed", { version: d.review.version });
  }
  return t("stateDraft", { version: d.version });
}

function DraftCard({ draft, agent, defaultOpen }: { draft: Summary; agent: string; defaultOpen: boolean }) {
  const { t } = useTranslation("deliverables");
  const [open, setOpen] = useState(defaultOpen);
  // Asked again from the address (the Inbox's "Open draft" to a conversation already shown): it opens, as it renders.
  const [asked, setAsked] = useState(defaultOpen);
  if (asked !== defaultOpen) {
    setAsked(defaultOpen);
    if (defaultOpen) setOpen(true);
  }
  const line = useStateLine(draft);
  const detail = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const region = useRef<HTMLDivElement>(null);
  const title = draft.subject?.trim() || t("noSubject");
  // Opened on purpose (or from the Inbox): the person lands on the draft, not where the card was.
  useEffect(() => {
    if (!open) return;
    region.current?.focus();
    // Escape closes it from inside; a dialog of the draft takes its own Escape first.
    const close = (e: KeyboardEvent) => {
      const at = e.target as HTMLElement;
      if (e.key !== "Escape" || e.defaultPrevented || !region.current?.contains(at) || at.closest('[role="dialog"]')) return;
      setOpen(false);
      opener.current?.focus();
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [open]);
  return (
    <article aria-label={t("card", { subject: title })} className="rounded-3xl bg-paper p-4 shadow-card sm:p-6">
      <h3 className="break-words text-[15px] font-semibold">{title}</h3>
      {draft.firstLines && <p className="mt-1 line-clamp-3 break-words text-[14px] text-muted">{draft.firstLines}</p>}
      <p className="mt-2 text-[13px] text-muted">
        {line}
        {draft.state === "draft" && draft.firstLines !== null && !draft.editable && <> · {t("sendFromGmail")}</>}
      </p>
      <div className="mt-3">
        <Button ref={opener} variant="secondary" aria-expanded={open} aria-controls={detail} onClick={() => setOpen((o) => !o)}>
          {open ? t("close") : t("open")}
        </Button>
      </div>
      {open && (
        <div id={detail} ref={region} tabIndex={-1} aria-label={t("draftOf", { subject: title })} role="group" className="mt-3 outline-none">
          <OpenDraft id={draft.id} agent={agent} />
        </div>
      )}
    </article>
  );
}
