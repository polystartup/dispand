import { AuiIf, ComposerPrimitive, QueueItemPrimitive, useAuiEvent, useAuiState } from "@assistant-ui/react";
import { Clock, CircleAlert, Pencil, SendHorizontal, X } from "lucide-react";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useStored } from "@/lib/message";
import { touchOnly } from "@/lib/touch";
import type { RunSnapshot } from "../../lib/run-state.ts";

type Queued = RunSnapshot["queue"][number];

/** An item's open editor: the words it had as it opened, and those typed. */
type Edit = { was: string; text: string; saving: boolean };

type Props = {
  /** The run's queued messages, by id: the library's item carries only its words. Null: the run isn't read. */
  queued: ReadonlyMap<string, Queued> | null;
  /** Saves new words for a pending item; false when they didn't land and are still the editor's to keep. */
  onEdit: (queuedId: string, text: string) => Promise<boolean>;
  /** An item was sent while its editor was open: the words typed there. */
  onSentFirst: (text: string) => void;
  /** How the running turn takes a message sent now (its harness's); none: no turn runs, nothing to send now. */
  steering?: { interruptsTools: boolean } | null;
};

/** The messages waiting for the agent's turn to end, above the composer: each can be edited or removed until it goes. */
export function QueuedMessages(props: Props) {
  const { t } = useTranslation("chat");
  // Once the reader sends here, what joins the queue moves in; what was queued before is just there.
  const sent = useRef(false);
  // Kept here, not in the row: it goes with its item, and what was typed must not.
  const [edits, setEdits] = useState<ReadonlyMap<string, Edit>>(new Map());
  const change = (id: string, edit: Partial<Edit> | null) =>
    setEdits((all) => {
      const next = new Map(all);
      if (edit) next.set(id, { was: "", text: "", saving: false, ...all.get(id), ...edit });
      else next.delete(id);
      return next;
    });
  const { queued, onSentFirst } = props;
  useEffect(() => {
    if (!queued) return;
    for (const [id, { was, text, saving }] of edits) {
      // A save under way says itself what became of the words.
      if (saving || queued.has(id)) continue;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the queue changes on the server, not by an event here
      change(id, null);
      if (text.trim() && text.trim() !== was.trim()) onSentFirst(text.trim());
    }
  }, [queued, edits, onSentFirst]);
  useAuiEvent("composer.send", () => {
    sent.current = true;
  });
  return (
    <AuiIf condition={(s) => s.composer.queue.length > 0}>
      <div role="list" aria-label={t("queuedMessages")} className="mx-auto mb-2 flex max-h-48 w-full max-w-3xl flex-col gap-1.5 overflow-y-auto">
        <ComposerPrimitive.Queue>{() => <QueuedMessage {...props} sent={sent} edits={edits} change={change} />}</ComposerPrimitive.Queue>
      </div>
    </AuiIf>
  );
}

function QueuedMessage({
  queued,
  onEdit,
  steering,
  sent,
  edits,
  change,
}: Props & { sent: RefObject<boolean>; edits: ReadonlyMap<string, Edit>; change: (id: string, edit: Partial<Edit> | null) => void }) {
  const { t } = useTranslation("chat");
  const stored = useStored();
  const id = useAuiState((s) => s.queueItem.id);
  const words = useAuiState((s) =>
    s.queueItem.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join(""),
  );
  const item = queued?.get(id);
  const failed = item?.state === "failed";
  const { text: draft = null, saving = false } = edits.get(id) ?? {};
  const [moves] = useState(sent.current);
  const [opened, setOpened] = useState(false);
  async function save() {
    if (draft === null || !draft.trim() || saving) return;
    change(id, { saving: true });
    const saved = await onEdit(id, draft.trim());
    change(id, saved ? null : { saving: false });
  }
  // Gone while it held the focus: the keyboard goes on from the message box, not from the top of the page.
  const row = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const item = row.current;
    return () => {
      if (item?.contains(document.activeElement)) item.parentElement?.parentElement?.querySelector<HTMLTextAreaElement>('textarea[name="input"]')?.focus();
    };
  }, []);
  return (
    <div
      ref={row}
      role="listitem"
      className={`flex flex-wrap items-start gap-2 rounded-xl bg-hover px-3 py-2 text-sm ${moves ? "animate-in fade-in-0 slide-in-from-bottom-3 duration-240 ease-out" : ""}`}
    >
      {failed ? (
        <CircleAlert size={16} className="mt-0.5 shrink-0 text-danger" aria-hidden />
      ) : (
        <Clock size={16} className="mt-0.5 shrink-0 text-muted" aria-hidden />
      )}
      <div className="flex min-w-0 flex-[1_1_12rem] flex-col gap-1">
        {draft === null ? (
          <QueueItemPrimitive.Text className="whitespace-pre-wrap break-words text-fg" />
        ) : (
          <textarea
            aria-label={t("editQueued")}
            value={draft}
            // eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the editor the person asked for
            autoFocus
            rows={2}
            onChange={(e) => change(id, { text: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !saving) change(id, null);
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !touchOnly()) {
                e.preventDefault();
                void save();
              }
            }}
            className="w-full resize-none rounded-lg border border-input bg-surface px-2 py-1 text-base text-fg sm:text-[15px]"
          />
        )}
        <span className={`text-[12px] ${failed ? "text-danger" : "text-muted"}`}>
          {failed ? (item.error ? t("queuedFailed", { error: stored(item.error) }) : t("queuedFailedPlain")) : t("queuedWaiting")}
        </span>
      </div>
      {/* A skill may replace the session: such a message waits for the turn's end. */}
      {!failed && draft === null && steering && !item?.skillId && (
        <QueueItemPrimitive.Steer asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            title={t(steering.interruptsTools ? "steerInterruptHint" : "steerNowHint")}
            className="rounded-full text-muted"
          >
            <SendHorizontal aria-hidden />
            {t(steering.interruptsTools ? "steerInterrupt" : "steerNow")}
          </Button>
        </QueueItemPrimitive.Steer>
      )}
      {!failed &&
        (draft === null ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("editQueued")}
            title={t("editQueued")}
            className="rounded-full text-muted"
            onClick={() => {
              setOpened(true);
              change(id, { was: words, text: words });
            }}
            // eslint-disable-next-line jsx-a11y/no-autofocus -- the editor closed: the focus comes back to its button
            autoFocus={opened}
          >
            <Pencil aria-hidden />
          </Button>
        ) : (
          <>
            <Button type="button" size="sm" disabled={saving || !draft.trim()} onClick={() => void save()} className="rounded-full">
              {t("saveQueued")}
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => change(id, null)} className="rounded-full">
              {t("cancelEdit")}
            </Button>
          </>
        ))}
      <QueueItemPrimitive.Remove asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("removeQueued")}
          title={t("removeQueued")}
          disabled={saving}
          onClick={() => change(id, null)}
          className="rounded-full text-muted"
        >
          <X aria-hidden />
        </Button>
      </QueueItemPrimitive.Remove>
    </div>
  );
}
