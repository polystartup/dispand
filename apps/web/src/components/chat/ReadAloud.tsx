import { useAui, useAuiState } from "@assistant-ui/react";
import { Pause, Play, Square, Volume2 } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { readingOf, voiceMaker } from "../../lib/read-aloud.ts";
import { allowsOnline, setOnline } from "../../lib/voice-choice.ts";

const ICON = "grid size-11 place-items-center rounded-lg text-faint hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent";

/** Chrome lists its voices only after `voiceschanged`: listening from the first render has them ready by the first press. */
const subscribeVoices = (changed: () => void) => {
  window.speechSynthesis.addEventListener("voiceschanged", changed);
  return () => window.speechSynthesis.removeEventListener("voiceschanged", changed);
};
const voiceCount = () => window.speechSynthesis.getVoices().length;

/**
 * Read aloud, beside Copy under an agent's message: one press reads this message, never another one by itself;
 * Pause or Resume, and Stop. Not shown where the browser has no speech synthesis (nor on the server).
 */
export function ReadAloud() {
  const supported = useSyncExternalStore(
    noChange,
    () => typeof window.speechSynthesis !== "undefined",
    () => false,
  );
  // An agent's message in a conversation; a run page's transcript has no speech adapter.
  const speech = useAuiState((s) => s.thread.capabilities.speech && s.message.role === "assistant");
  return supported && speech ? <Reader /> : null;
}

function Reader() {
  const { t, i18n } = useTranslation("chat");
  const aui = useAui();
  useSyncExternalStore(subscribeVoices, voiceCount, () => 0);
  const speaking = useAuiState((s) => !!s.message.speech);
  const [paused, setPaused] = useState(false);
  const [note, setNote] = useState<"otherLanguage" | "noVoice" | null>(null);
  const [ask, setAsk] = useState<{ maker: string | null } | null>(null);
  const opener = useRef<HTMLButtonElement>(null);

  // Leaving the conversation (which unmounts it) stops what it reads.
  const reading = useRef(false);
  useEffect(() => {
    reading.current = speaking;
  }, [speaking]);
  useEffect(() => () => void (reading.current && window.speechSynthesis.cancel()), []);

  function read(online = false) {
    const markdown = aui.message
      .getState()
      .content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n\n");
    const { plan } = readingOf(markdown, t("readAloud.code"), i18n.language);
    if (!plan) return setNote("noVoice");
    if (plan.remote && !online && !allowsOnline("readAloud")) return setAsk({ maker: voiceMaker(plan.voice) });
    setAsk(null);
    setNote(plan.otherLanguage ? "otherLanguage" : null);
    setPaused(false);
    aui.message.speak();
  }
  function pause() {
    if (paused) window.speechSynthesis.resume();
    else window.speechSynthesis.pause();
    setPaused(!paused);
  }
  function dismiss() {
    setAsk(null);
    opener.current?.focus();
  }

  const by = ask?.maker ? { maker: ask.maker } : { context: "unknown" };
  return (
    <>
      {/* One button reads and stops: the focus stays on it, and its new name is announced. */}
      <button
        ref={opener}
        type="button"
        aria-label={speaking ? t("readAloud.stop") : t("readAloud.start")}
        title={speaking ? t("readAloud.stop") : t("readAloud.start")}
        className={ICON}
        onClick={() => (speaking ? aui.message.stopSpeaking() : read())}
      >
        {speaking ? <Square size={14} aria-hidden /> : <Volume2 size={14} aria-hidden />}
      </button>
      {speaking && (
        <button
          type="button"
          aria-label={paused ? t("readAloud.resume") : t("readAloud.pause")}
          title={paused ? t("readAloud.resume") : t("readAloud.pause")}
          className={ICON}
          onClick={pause}
        >
          {paused ? <Play size={14} aria-hidden /> : <Pause size={14} aria-hidden />}
        </button>
      )}
      {note && (speaking || note === "noVoice") && <span className="self-center px-1 text-[12px] text-muted">{t(`readAloud.${note}`)}</span>}
      {ask && (
        <AskOnline
          title={t("readAloud.askTitle", by)}
          body={t("readAloud.askBody", by)}
          yes={t("readAloud.useOnline", by)}
          no={t("readAloud.notNow")}
          onYes={() => {
            setOnline("readAloud", true);
            read(true);
          }}
          onNo={dismiss}
        />
      )}
    </>
  );
}

/** Where the text would go, asked before it goes there; the focus on its first choice, Escape is Not now. */
function AskOnline({ title, body, yes, no, onYes, onNo }: { title: string; body: string; yes: string; no: string; onYes: () => void; onNo: () => void }) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => e.key === "Escape" && onNo();
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [onNo]);
  return (
    <div role="group" aria-label={title} className="mt-1 basis-full rounded-2xl bg-soft p-3 text-[13px]">
      <p className="font-semibold">{title}</p>
      <p className="mt-1 text-muted">{body}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button ref={first} type="button" size="sm" onClick={onYes}>
          {yes}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onNo}>
          {no}
        </Button>
      </div>
    </div>
  );
}

const noChange = () => () => {};
