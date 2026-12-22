import type { AssistantRuntime, SpeechSynthesisAdapter } from "@assistant-ui/react";
import type { i18n as I18n } from "i18next";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { useEffect } from "react";
import { allowsOnline } from "./voice-choice.ts";

/*
 * Read-aloud of one agent message, by the browser's own speech synthesis, through assistant-ui's
 * speech adapter (`adapters.speech`, `aui.message.speak()`), which keeps one message speaking at a time.
 * What is read is the message's words, not its Markdown: code, hidden details, link addresses and
 * images are left out. The voice is a local one of the message's language; an online voice (which
 * sends the text to its maker) only once the person said yes on this device (docs/security/browser.md).
 */

/** The words of a message's Markdown as a person would read them; `code` stands for a code block. */
export function spokenText(markdown: string, code: string): string {
  // The parser AgentText renders with (GFM), so what is read is what is shown: HTML is skipped there too.
  const tree = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  return words(tree, code)
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function words(node: Nodes, code: string): string {
  switch (node.type) {
    case "code":
      return `\n\n${code}\n\n`;
    case "html":
    case "thematicBreak":
    case "definition":
    case "footnoteDefinition":
    case "footnoteReference":
      return "";
    case "text":
    case "inlineCode":
      return node.value;
    case "image":
      return node.alt ?? "";
    case "break":
      return "\n";
    case "link": {
      // A bare address (an autolink, `www.…` included) is noise to a listener; a link's own words are read.
      const label = node.children.map((n) => words(n, code)).join("");
      return [label, `http://${label}`, `mailto:${label}`].includes(node.url) ? "" : label;
    }
  }
  if (!("children" in node)) return "";
  const parts = node.children.map((n: Nodes) => words(n, code));
  if (node.type === "tableRow") return `${parts.join(" ")}\n`;
  // Blocks apart, so the voice pauses between them; the words inside a block run on.
  return ["root", "blockquote", "list", "listItem", "table"].includes(node.type) ? parts.join("\n\n") : parts.join("");
}

const MARKS = {
  fr: /\b(le|la|les|des|une|est|sont|pour|avec|que|qui|dans|vous|nous|pas|sur|et|du|au|ce|cette|je)\b|[éèêàçùâîôû]/gi,
  en: /\b(the|and|is|are|to|of|with|for|you|that|this|it|not|on|we|be|have|will|can|your)\b/gi,
};

/** French or English, by the words the message uses most; `fallback` (the app's language) when it can't tell. */
export function guessLanguage(text: string, fallback: string): "fr" | "en" {
  const fr = text.match(MARKS.fr)?.length ?? 0;
  const en = text.match(MARKS.en)?.length ?? 0;
  if (fr > en * 1.5 && fr >= 2) return "fr";
  if (en > fr * 1.5 && en >= 2) return "en";
  return fallback.startsWith("fr") ? "fr" : "en";
}

type Voice = Pick<SpeechSynthesisVoice, "name" | "lang" | "localService" | "default">;
export type VoicePlan = { voice: Voice; remote: boolean; otherLanguage: boolean } | null;

/** The voice to read `lang` with: a local one of that language, else an online one of it, else a local one of another language. */
export function pickVoice(voices: readonly Voice[], lang: string): VoicePlan {
  const ours = voices.filter((v) => v.lang.toLowerCase().replace("_", "-").split("-")[0] === lang);
  const first = (list: Voice[]) => list.find((v) => v.default) ?? list[0];
  const local = first(ours.filter((v) => v.localService));
  if (local) return { voice: local, remote: false, otherLanguage: false };
  const online = first(ours);
  if (online) return { voice: online, remote: true, otherLanguage: false };
  const other = first(voices.filter((v) => v.localService));
  return other ? { voice: other, remote: false, otherLanguage: true } : null;
}

/** Who receives the text an online voice reads, when its name says: Chrome's "Google …", Edge's "Microsoft … Online". */
export function voiceMaker(voice: Voice): "Google" | "Microsoft" | null {
  if (/^Google\b/.test(voice.name)) return "Google";
  if (/Microsoft/.test(voice.name) && /Online/.test(voice.name)) return "Microsoft";
  return null;
}

/** What a message would be read with: its words, their language, the voice. */
export function readingOf(markdown: string, code: string, appLanguage: string) {
  const text = spokenText(markdown, code);
  const lang = guessLanguage(text, appLanguage);
  return { text, lang, plan: pickVoice(window.speechSynthesis.getVoices(), lang) };
}

/**
 * assistant-ui's speech adapter, reading with the voice `readingOf` picks. A remote voice is used only
 * where the person said yes on this device; without it, nothing is read (the button asks first).
 */
export function readAloudAdapter(i18n: I18n): SpeechSynthesisAdapter {
  return {
    speak(markdown) {
      // Read in the app's language of the moment the message is read.
      const { text, lang, plan } = readingOf(markdown, i18n.t("chat:readAloud.code"), i18n.language);
      const subscribers = new Set<() => void>();
      const utterance: SpeechSynthesisAdapter.Utterance = {
        status: { type: "running" },
        cancel: () => {
          window.speechSynthesis.cancel();
          end("cancelled");
        },
        subscribe: (callback) => {
          subscribers.add(callback);
          return () => subscribers.delete(callback);
        },
      };
      function end(reason: "finished" | "cancelled" | "error") {
        if (utterance.status.type === "ended") return;
        utterance.status = { type: "ended", reason };
        for (const callback of subscribers) callback();
      }
      if (!plan || (plan.remote && !allowsOnline("readAloud")) || !text) {
        utterance.status = { type: "ended", reason: "error" };
        return utterance;
      }
      const speech = new SpeechSynthesisUtterance(text);
      speech.voice = plan.voice as SpeechSynthesisVoice;
      speech.lang = plan.otherLanguage ? plan.voice.lang : lang;
      speech.addEventListener("end", () => end("finished"));
      // A cancel (ours, or another message's start) ends it as "interrupted" or "canceled": not a failure.
      speech.addEventListener("error", (e) => end(e.error === "interrupted" || e.error === "canceled" ? "cancelled" : "error"));
      window.speechSynthesis.cancel();
      // A reading left paused would hold the new one in the queue.
      window.speechSynthesis.resume();
      window.speechSynthesis.speak(speech);
      return utterance;
    },
  };
}

/** A conversation put behind another stops reading aloud (`ReadAloud` stops it as it leaves the page). */
export function useStopReadingBehind(active: boolean, runtime: AssistantRuntime) {
  useEffect(() => {
    if (!active) return;
    return () => void (runtime.thread.getState().speech && window.speechSynthesis.cancel());
  }, [active, runtime]);
}
