import { visibleDeep } from "@dispand/domain/visible-text";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";

export type NoteEntry = Awaited<ReturnType<typeof api.notes.list>>[number];

/**
 * A note an agent left its person without stopping (`notes/notes.ts`): who left it (the agent, the Job's trigger), when, a
 * link to the run, and its words as plain text: never Markdown, never a clickable link, since a Job that read outside text
 * may write a misleading one. Mark as read keeps it in the list, muted.
 */
export function NoteItem({ note: left, onMarked }: { note: NoteEntry; onMarked: (text: string) => void }) {
  // Shown with its hidden characters written out (`visibleText`).
  const note = visibleDeep(left);
  const { t } = useTranslation("questions");
  const format = useFormat();
  const mark = useMutation(orpc.notes.markRead.mutationOptions({ onSuccess: () => onMarked(t("note.marked")) }));
  const from = note.agentName ?? t("run");
  return (
    <article aria-label={t("note.label", { from })} className={`rounded-3xl bg-paper p-4 sm:p-6 shadow-card ${note.readAt ? "opacity-70" : ""}`}>
      <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
        <span className="rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium text-accent">{t("note.tag")}</span>
        <span>{from}</span>
        {note.triggerName && (
          <>
            <span aria-hidden>·</span>
            <span>{note.triggerName}</span>
          </>
        )}
        <span aria-hidden>·</span>
        <span>{format.dateTime(note.createdAt)}</span>
        <span aria-hidden>·</span>
        <Link to="/settings/workflows/runs/$runId" params={{ runId: note.runId }} className="inline-flex min-h-11 items-center text-accent hover:underline">
          {t("openRun")}
        </Link>
      </p>
      <p className="whitespace-pre-wrap break-words text-[14px]">{note.text}</p>
      <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
        {note.readAt ? (
          <span className="text-[13px] text-muted">{t("note.read")}</span>
        ) : (
          <Button variant="outline" disabled={mark.isPending} onClick={() => mark.mutate({ noteId: note.id })}>
            {t("note.markRead")}
          </Button>
        )}
      </div>
      {mark.isError && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {t("note.markFailed")}
        </p>
      )}
    </article>
  );
}
