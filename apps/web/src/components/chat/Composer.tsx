import { ComposerPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import { ArrowUp, LayoutTemplate, MessageSquarePlus, Paperclip, Square } from "lucide-react";
import { type ComponentProps, type ReactElement, type ReactNode, useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { touchOnly } from "@/lib/touch";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { readyMade } from "../../lib/ready-made.ts";
import { AssistantInput } from "../assistant/AssistantInput.tsx";
import { ComposerAttachment } from "./Attachment.tsx";
import { useDictation } from "./Dictation.tsx";
import { SetupBar } from "./SetupBar.tsx";
import { ChatInput, ComposerQuote } from "./Thread.tsx";

type Props = {
  runId: string | null;
  /** The person's first sight of Stem, just started: the field takes the focus, unless they put it elsewhere meanwhile. */
  firstMeeting?: boolean;
  /** The agent whose chat takes skill commands; null in an agent's chat that takes none, absent in a workflow's. */
  commandsAgentId?: string | null;
  draftHarnessId?: string;
  tools?: ReactNode;
  open: boolean;
  /** The conversation on screen: one kept mounted behind another is not (`ChatSessionHost`). */
  active?: boolean;
  /** The chat takes no message any more, from anyone. */
  over?: boolean;
  /** Why the reader can't write here, where it is for another reason than its being over. */
  locked?: string | null;
  /** The workspace reads what is sent here. */
  shared?: boolean;
  /** What waits above: a question, answered there alone, or approvals (how many), which a message answers too, approving none. */
  waiting?: "question" | { approvals: number };
  /** Set when none of what waits is the reader's to answer: whom it waits for, or null when no name can be given. */
  waitsFor?: string | null;
  busy: boolean;
  error: string | null;
  /** The messages queued while the agent works (`QueuedMessages`). */
  queued?: ReactNode;
  showNewConversation?: boolean;
  onNewConversation?: () => void;
};

// At module level, so the list's memo keeps it from one render to the next.
const composerAttachment = () => <ComposerAttachment />;

function WaitingHint({ open, waiting, waitsFor }: Pick<Props, "open" | "waiting" | "waitsFor">) {
  const { t } = useTranslation("chat");
  if (waitsFor) return t("waitsForPerson", { name: waitsFor });
  if (waitsFor === null) return t("waitsForOther");
  // Closed, what still waits is a checkpoint's Approval, which can outlive its run: its answer decides the root's work.
  if (!open) return t("answerAboveOver");
  return typeof waiting === "object" ? t("replyAnswers", { count: waiting.approvals }) : t("answerAbove");
}

/** The key form just left with the focus, so none is held: one taken since (a menu opened while Stem started) stays. */
function useFirstMeetingFocus(firstMeeting: boolean | undefined, typing: boolean) {
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (firstMeeting && typing && (!document.activeElement || document.activeElement === document.body)) field.current?.focus();
  }, [firstMeeting, typing]);
  return field;
}

/** The ready-made setups, behind a button in the composer's row: it takes no height of its own on a small screen. Each fills the message box, never sends. */
function ReadyMadeMenu({ draft }: Readonly<{ draft: boolean }>) {
  const { t } = useTranslation("chat");
  const aui = useAui();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t("readyMadeMenu")}
          title={t("readyMadeMenu")}
          // Kept in place under a draft, so typing never moves the row: out of sight, of Tab and of screen readers.
          className={`rounded-full text-muted ready-room:hidden ${draft ? "invisible" : ""}`}
        >
          <LayoutTemplate aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64 rounded-xl border-0 p-2 shadow-pop">
        {readyMade(t).map((setup) => (
          <DropdownMenuItem key={setup.id} onSelect={() => aui.composer.setText(setup.prompt)} className="min-h-11 text-sm">
            {setup.title}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function StopResponse({ busy }: { busy: boolean }) {
  const { t } = useTranslation("chat");
  return (
    <ComposerPrimitive.Cancel asChild>
      <Button type="button" variant="outline" size="icon-sm" aria-label={t("stopResponse")} title={t("stopResponse")} disabled={busy} className="rounded-full">
        <Square aria-hidden />
      </Button>
    </ComposerPrimitive.Cancel>
  );
}

export function ChatComposer({
  runId,
  firstMeeting,
  commandsAgentId,
  draftHarnessId,
  tools,
  open,
  active = true,
  over = !open,
  locked,
  shared,
  waiting,
  waitsFor,
  busy,
  error,
  queued,
  showNewConversation,
  onNewConversation,
}: Props) {
  const { t } = useTranslation("chat");
  const lockedId = useId();
  const aui = useAui();
  const text = useAuiState((s) => s.composer.text);
  const canSend = useAuiState((s) => s.composer.canSend);
  // A new conversation that offers starters is Stem's: the ready-made setups are listed here where its greeting has no room, until a draft starts.
  const offersReadyMade = useAuiState((s) => s.thread.suggestions.length > 0) && !runId;
  const running = useAuiState((s) => s.thread.isRunning);
  // Cancel also cancels local submission; our API only interrupts an established turn.
  const canStop = useAuiState((s) => s.thread.isRunning && s.thread.capabilities.cancel && s.composer.submission === undefined);
  function chooseSkill(entry: { name: string; skillId?: string }) {
    const config = aui.composer.getState().runConfig;
    aui.composer.setRunConfig({ ...config, custom: { ...config.custom, skill: entry } });
  }
  const field = useFirstMeetingFocus(firstMeeting, open && waiting !== "question");
  const dictation = useDictation({ field, runId, disabled: !active || !open || waiting === "question" });
  const input: ReactElement<ComponentProps<typeof ChatInput>> = (
    <ChatInput
      ref={field}
      aria-label={t("message")}
      aria-describedby={locked ? lockedId : undefined}
      minRows={1}
      disabled={!open || waiting === "question"}
      placeholder={over ? t("over") : t(!shared ? "message" : window.matchMedia("(max-width: 639px)").matches ? "messageSharedShort" : "messageShared")}
      onKeyDown={(e) => {
        // The stock input blocks Enter during a turn without a queue; Dispand accepts steering.
        if (running && canSend && e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && !e.nativeEvent.isComposing && !touchOnly()) {
          e.preventDefault();
          e.currentTarget.closest("form")?.requestSubmit();
        }
      }}
      className={`${tools ? "w-full basis-full" : "flex-[1_1_12rem]"} min-h-11 min-w-0 resize-none bg-transparent px-2 py-2 text-base leading-relaxed focus-visible:outline-hidden! placeholder:text-faint disabled:opacity-60`}
    />
  );
  return (
    <div className={`shrink-0 pb-[max(1rem,env(safe-area-inset-bottom))] pt-2 ${tools ? "px-4" : "bg-surface px-2"}`}>
      {error && (
        <p role="alert" className="mb-2 px-1 text-[13px] text-danger">
          {error}
        </p>
      )}
      {locked && (
        <p id={lockedId} className="mx-auto mb-2 max-w-[50rem] px-1 text-[13px] text-muted wrap-anywhere">
          {locked}
        </p>
      )}
      {waiting && (
        <p className="mx-auto mb-2 max-w-[50rem] px-1 text-[13px] text-muted">
          <WaitingHint open={open} waiting={waiting} waitsFor={waitsFor} />
        </p>
      )}
      {queued}
      {runId && open && !waiting && <SetupBar runId={runId} />}
      <ComposerPrimitive.AttachmentDropzone asChild disabled={!open || waiting === "question" || busy}>
        <ComposerPrimitive.Root
          className={`mx-auto flex w-full max-w-[50rem] flex-wrap items-end rounded-3xl bg-composer shadow-composer has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-accent data-[dragging=true]:outline-2 data-[dragging=true]:outline-accent ${tools ? "gap-1 p-3 sm:px-4" : "gap-1 p-2"}`}
          onSubmit={(e) => {
            if (running) {
              e.preventDefault();
              if (canSend) aui.composer.send();
            }
          }}
        >
          <ComposerQuote />
          <div className="flex basis-full flex-wrap gap-1.5 empty:hidden">
            <ComposerPrimitive.Attachments>{composerAttachment}</ComposerPrimitive.Attachments>
          </div>
          {dictation.panel}
          {commandsAgentId !== undefined ? (
            <AssistantInput
              agentId={commandsAgentId}
              draftHarnessId={draftHarnessId}
              runId={runId}
              onTextChange={(value) => aui.composer.setText(value)}
              onSkillChange={chooseSkill}
              inputProps={{ ...input.props, value: text }}
            />
          ) : (
            input
          )}
          <div className={`ml-auto flex max-w-full flex-wrap items-center justify-end ${tools ? "w-full gap-2" : "gap-1"}`}>
            {runId && (showNewConversation || !tools) && onNewConversation && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("newConversation")}
                title={t("newConversation")}
                className="rounded-full text-muted"
                disabled={busy}
                onClick={onNewConversation}
              >
                <MessageSquarePlus aria-hidden />
              </Button>
            )}
            {offersReadyMade && open && <ReadyMadeMenu draft={!!text} />}
            {dictation.button}
            <ComposerPrimitive.AddAttachment
              multiple
              disabled={!open || waiting === "question" || busy}
              aria-label={t("attachFile")}
              title={t("attachFile")}
              className="grid size-11 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg disabled:opacity-60"
            >
              <Paperclip size={16} aria-hidden />
            </ComposerPrimitive.AddAttachment>
            {tools && <div className="min-w-0 flex-1">{tools}</div>}
            {canStop && <StopResponse busy={busy} />}
            {running ? (
              <Button type="submit" size="icon-sm" aria-label={t("send")} disabled={busy || !text.trim() || !canSend} className="rounded-full">
                <ArrowUp aria-hidden />
              </Button>
            ) : (
              <ComposerPrimitive.Send asChild>
                <Button type="button" size="icon-sm" aria-label={t("send")} disabled={!text.trim() || busy || !canSend} className="rounded-full">
                  <ArrowUp aria-hidden />
                </Button>
              </ComposerPrimitive.Send>
            )}
          </div>
        </ComposerPrimitive.Root>
      </ComposerPrimitive.AttachmentDropzone>
      {!waiting && !locked && (
        <p className="mx-auto mt-2 hidden max-w-[50rem] px-1 text-xs text-faint md:block pointer-coarse:not-any-pointer-fine:hidden">{t("hintSend")}</p>
      )}
    </div>
  );
}
