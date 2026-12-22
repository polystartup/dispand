import { useAui, useAuiEvent } from "@assistant-ui/react";
import { Mic, Square } from "lucide-react";
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { allowsOnline, setOnline } from "../../lib/voice-choice.ts";

/*
 * Dictation into the composer, by the browser's own speech recognition (the Web Speech API).
 * Not assistant-ui's dictation controller: it appends at the end of the draft and writes words not
 * yet final into it, where a press of Send would take them. Here only final words land, at the
 * cursor, and nothing else is ever done with them: no send, no answer, no command.
 * The audio never reaches Dispand: the browser records it and recognizes it on the device or
 * at its maker's service, which the person is told before it is turned on (docs/security/browser.md).
 */

type Recognition = EventTarget & {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  processLocally?: boolean;
  start(): void;
  stop(): void;
  abort(): void;
};
type Availability = "available" | "downloadable" | "downloading" | "unavailable";
type RecognitionClass = {
  new (): Recognition;
  available?: (options: { langs: string[]; processLocally: boolean }) => Promise<Availability>;
  install?: (options: { langs: string[]; processLocally: boolean }) => Promise<boolean>;
};
type ResultList = ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;

const recognitionClass = (): RecognitionClass | undefined =>
  typeof window === "undefined"
    ? undefined
    : ((window as { SpeechRecognition?: RecognitionClass }).SpeechRecognition ??
      (window as { webkitSpeechRecognition?: RecognitionClass }).webkitSpeechRecognition);

/**
 * Whose service hears the voice, when the page can tell: desktop Chrome's is Google's, Edge's Microsoft's,
 * Safari's and every iOS browser's Apple's. On Android it is the phone's own recognizer, whoever made it.
 */
export function speechMaker(userAgent: string): "Google" | "Microsoft" | "Apple" | null {
  if (/iPhone|iPad|CriOS|FxiOS|EdgiOS/.test(userAgent)) return "Apple";
  if (/Android/.test(userAgent)) return null;
  if (/\bEdg\//.test(userAgent)) return "Microsoft";
  if (/OPR\/|SamsungBrowser|YaBrowser/.test(userAgent)) return null;
  if (/Chrome\//.test(userAgent)) return "Google";
  if (/Macintosh/.test(userAgent) && /Safari\//.test(userAgent)) return "Apple";
  return null;
}

/** `words` put in `value` in place of `[start, end)`, a space each side where a word would touch them; and where the cursor goes after. */
export function insertWords(value: string, start: number, end: number, words: string): [string, number] {
  const before = value.slice(0, start);
  const after = value.slice(end);
  const said = words.trim();
  if (!said) return [value, start];
  const head = before + (before && !/\s$/.test(before) ? " " : "") + said;
  return [head + (after && !/^\s/.test(after) ? " " : "") + after, head.length];
}

/** The recognizer's language: the app's, in the region the person's browser names for it. */
function speechLanguage(language: string) {
  const base = language.split("-")[0]!.toLowerCase();
  const named = typeof navigator === "undefined" ? undefined : navigator.languages?.find((l) => l.toLowerCase().split("-")[0] === base && l.includes("-"));
  return named ?? (base === "fr" ? "fr-FR" : "en-US");
}

type Problem = "denied" | "noMic" | "network" | "language" | "noSpeech" | "serviceOff" | "download" | "other";
const PROBLEMS: Record<string, Problem> = {
  "not-allowed": "denied",
  "service-not-allowed": "serviceOff",
  "audio-capture": "noMic",
  network: "network",
  "language-not-supported": "language",
  "no-speech": "noSpeech",
};

/** What the person may choose: download on-device recognition, use the browser maker's service, or both. */
type Ask = { download: boolean; online: boolean; downloading?: boolean };

/** Whether the browser recognizes the language on the device (`true`) or at a service (`false`). Without `available` (Safari), only at a service. */
async function availability(Recognition: RecognitionClass, lang: string, processLocally: boolean): Promise<Availability> {
  if (!Recognition.available) return processLocally ? "unavailable" : "available";
  try {
    return await Recognition.available({ langs: [lang], processLocally });
  } catch {
    return "unavailable";
  }
}

type Listener = {
  /** Words the recognizer settled on, all those of one event together: the cursor read for a second landing would be from before the first. */
  words: (said: string) => void;
  heard: (pending: string) => void;
  problem: (problem: Problem) => void;
  end: () => void;
};

/** A started recognizer, its events passed on while it is `current()`: one aborted or replaced says nothing more. */
function listen(Recognition: RecognitionClass, lang: string, local: boolean, current: (r: Recognition) => boolean, on: Listener): Recognition {
  const recognition = new Recognition();
  recognition.lang = lang;
  recognition.continuous = true;
  recognition.interimResults = true;
  if (local) recognition.processLocally = true;
  let done = 0;
  recognition.addEventListener("result", (event) => {
    if (!current(recognition)) return;
    const results = (event as Event & { results: ResultList }).results;
    let said = "";
    let pending = "";
    for (let i = done; i < results.length; i++) {
      const result = results[i]!;
      if (result.isFinal) {
        said += ` ${result[0]?.transcript ?? ""}`;
        done = i + 1;
      } else pending += result[0]?.transcript ?? "";
    }
    on.words(said.replace(/\s+/g, " "));
    on.heard(pending);
  });
  recognition.addEventListener("error", (event) => {
    const code = (event as Event & { error: string }).error;
    if (!current(recognition) || code === "aborted") return;
    const problem = PROBLEMS[code] ?? "other";
    // On the device, the specification's (and Firefox's) word for a language it has no model for.
    on.problem(local && problem === "serviceOff" ? "language" : problem);
  });
  recognition.addEventListener("end", () => current(recognition) && on.end());
  recognition.start();
  return recognition;
}

/**
 * The dictation button of a chat's composer, and the panel that says what it hears, what failed or
 * where the voice would go. Neither shows where the browser has no speech recognition (nor on the server).
 */
export function useDictation({ field, runId, disabled }: { field: RefObject<HTMLTextAreaElement | null>; runId: string | null; disabled: boolean }): {
  button: ReactNode;
  panel: ReactNode;
} {
  const { t, i18n } = useTranslation("chat");
  const aui = useAui();
  const supported = useSyncExternalStore(
    noChange,
    () => recognitionClass() !== undefined,
    () => false,
  );
  const [listening, setListening] = useState<"local" | "online" | null>(null);
  const [heard, setHeard] = useState("");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const session = useRef<Recognition | null>(null);
  /** Counts the ends, so that an answer from the browser that arrives after one is dropped. */
  const ended = useRef(0);
  const checking = useRef(false);
  const opener = useRef<HTMLButtonElement>(null);
  const lang = speechLanguage(i18n.language);

  /** Ends the session; what it still hears is dropped. Leaving, hiding the page and sending take this way. */
  const abort = useCallback(() => {
    ended.current++;
    setAsk(null);
    const current = session.current;
    session.current = null;
    current?.abort();
    setListening(null);
    setHeard("");
  }, []);

  const land = useCallback(
    (words: string) => {
      const input = field.current;
      const value = aui.composer.getState().text;
      // The cursor is where the person left it, even with the focus on the button; no field, the end.
      const [text, caret] = insertWords(value, input?.selectionStart ?? value.length, input?.selectionEnd ?? value.length, words);
      if (text === value) return;
      aui.composer.setText(text);
      requestAnimationFrame(() => field.current?.setSelectionRange(caret, caret));
    },
    [aui, field],
  );

  function start(local: boolean) {
    // Checked at use: whatever was pending (a check, a download) never starts listening in a hidden page.
    if (document.visibilityState === "hidden") return;
    const Recognition = recognitionClass()!;
    session.current?.abort();
    setProblem(null);
    setListening(local ? "local" : "online");
    try {
      session.current = listen(Recognition, lang, local, (r) => session.current === r, {
        words: land,
        heard: setHeard,
        problem: setProblem,
        end: () => {
          session.current = null;
          setListening(null);
          setHeard("");
        },
      });
    } catch {
      session.current = null;
      setListening(null);
      setProblem("other");
    }
  }

  async function press() {
    if (session.current) return session.current.stop(); // stopping lets the words already said land
    if (checking.current || ask?.downloading) return; // a press while a check or a download is under way changes nothing
    setProblem(null);
    const Recognition = recognitionClass()!;
    // Safari has no `available`: started in the press itself, where it wants it.
    if (!Recognition.available) return allowsOnline("dictation") ? start(false) : setAsk({ download: false, online: true });
    const epoch = ended.current;
    checking.current = true;
    const local = await availability(Recognition, lang, true);
    // Only a browser that recognizes on the device says truly whether a service exists: Firefox has none; Chrome on Android says neither.
    const service = local === "available" || local === "unavailable" || (await availability(Recognition, lang, false)) !== "unavailable";
    checking.current = false;
    if (ended.current !== epoch) return; // left, hid the page or sent meanwhile
    if (local === "available") start(true);
    else if (service && allowsOnline("dictation")) start(false);
    else setAsk({ download: local !== "unavailable", online: service });
  }

  // Not now also drops a download under way: its end starts nothing.
  const dismiss = useCallback(() => {
    ended.current++;
    setAsk(null);
    opener.current?.focus();
  }, []);

  const choose = {
    online: () => {
      setOnline("dictation", true);
      setAsk(null);
      start(false);
    },
    download: async () => {
      setAsk({ ...ask!, downloading: true });
      const epoch = ended.current;
      const installed = await recognitionClass()!
        .install?.({ langs: [lang], processLocally: true })
        .catch(() => false);
      if (ended.current !== epoch) return;
      setAsk(null);
      if (installed) start(true);
      else setProblem("download");
    },
    // The person no longer wants their voice to go to the maker's service: it stops, and will ask again.
    stopOnline: () => {
      setOnline("dictation", false);
      abort();
      opener.current?.focus();
    },
    dismiss,
  };

  // The words go to the conversation dictation started in: switching, leaving, signing out (which leaves) or a closed
  // or hidden conversation ends it, as the effect's cleanup.
  useEffect(() => (disabled ? undefined : abort), [abort, runId, disabled]);
  useAuiEvent("composer.send", abort);
  // Hiding the page ends dictation, or what is pending before it (a check, a download).
  useEffect(() => {
    const hidden = () => document.visibilityState === "hidden" && abort();
    document.addEventListener("visibilitychange", hidden);
    return () => document.removeEventListener("visibilitychange", hidden);
  }, [abort]);
  const open = !!listening || !!ask;
  useEffect(() => {
    if (!open) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (session.current) session.current.stop();
      else dismiss();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [open, abort, dismiss]);

  if (!supported) return { button: null, panel: null };
  const label = listening ? t("dictation.stop") : t("dictation.start");
  return {
    button: (
      <Button
        ref={opener}
        type="button"
        variant={listening ? "secondary" : "ghost"}
        size="icon-sm"
        aria-label={label}
        title={label}
        aria-pressed={!!listening}
        disabled={disabled}
        className={`rounded-full ${listening ? "text-danger" : "text-muted"}`}
        onClick={() => void press()}
      >
        {listening ? <Square aria-hidden /> : <Mic aria-hidden />}
      </Button>
    ),
    panel: <DictationPanel t={t} listening={listening} heard={heard} problem={problem} ask={ask} choose={choose} />,
  };
}

type Choices = { online: () => void; download: () => Promise<void>; stopOnline: () => void; dismiss: () => void };

function DictationPanel({
  t,
  listening,
  heard,
  problem,
  ask,
  choose,
}: {
  t: TFunction<"chat">;
  listening: "local" | "online" | null;
  heard: string;
  problem: Problem | null;
  ask: Ask | null;
  choose: Choices;
}) {
  const maker = speechMaker(navigator.userAgent);
  // Where the page can't tell whose service it is, each sentence says "this browser's" (`_unknown` in the catalogs).
  const by = maker ? { maker } : { context: "unknown" };
  return (
    <>
      {/* The words not yet final are not announced: a screen reader would say them into the microphone. */}
      {listening && (
        <div className="flex basis-full items-start gap-2 px-2 text-[13px] text-muted">
          <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-danger motion-safe:animate-pulse" />
          <p>
            <span role="status">{listening === "local" ? t("dictation.listeningLocal") : t("dictation.listeningOnline", by)}</span>{" "}
            {listening === "online" && (
              <button type="button" className="underline hover:text-fg" onClick={choose.stopOnline}>
                {t("dictation.stopOnline", by)}
              </button>
            )}
          </p>
        </div>
      )}
      {heard && <p className="basis-full px-2 text-fg italic">{heard}</p>}
      {problem && (
        <p role="alert" className="basis-full px-2 text-[13px] text-danger">
          {t(`dictation.problem.${problem}`)}
        </p>
      )}
      {ask && <AskPanel t={t} ask={ask} by={by} choose={choose} />}
    </>
  );
}

/** Where the voice would go, asked before it goes there; on its first choice, the focus. Escape is Not now. */
function AskPanel({ t, ask, by, choose }: { t: TFunction<"chat">; ask: Ask; by: { maker: string } | { context: string }; choose: Choices }) {
  const choices = useRef<HTMLDivElement>(null);
  useEffect(() => choices.current?.querySelector("button")?.focus(), []);
  return (
    <div role="group" aria-labelledby="dictation-ask" className="basis-full rounded-2xl bg-soft p-3 text-[13px]">
      <p id="dictation-ask" className="font-semibold">
        {ask.online ? t("dictation.askTitle", by) : t("dictation.askLocalTitle")}
      </p>
      <p className="mt-1 text-muted">{ask.online ? t("dictation.askBody", by) : t("dictation.askLocalBody")}</p>
      {ask.download && ask.online && <p className="mt-1 text-muted">{t("dictation.askDownload")}</p>}
      <div ref={choices} className="mt-2 flex flex-wrap gap-2">
        {ask.download && (
          <Button type="button" size="sm" disabled={ask.downloading} onClick={() => void choose.download()}>
            {ask.downloading ? t("dictation.downloading") : t("dictation.download")}
          </Button>
        )}
        {ask.online && (
          <Button type="button" size="sm" variant={ask.download ? "secondary" : "default"} disabled={ask.downloading} onClick={choose.online}>
            {t("dictation.useOnline", by)}
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" onClick={choose.dismiss}>
          {t("dictation.notNow")}
        </Button>
      </div>
    </div>
  );
}

const noChange = () => () => {};
