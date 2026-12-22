// @vitest-environment jsdom
import { AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, type ThreadMessageLike, useExternalStoreRuntime } from "@assistant-ui/react";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { guessLanguage, pickVoice, readAloudAdapter, spokenText, voiceMaker } from "../../lib/read-aloud.ts";
import "../../test/jsdom-shims.ts";
import { ReadAloud } from "./ReadAloud.tsx";

type Voice = { name: string; lang: string; localService: boolean; default: boolean };
const voice = (name: string, lang: string, localService = true, isDefault = false): Voice => ({ name, lang, localService, default: isDefault });

/** The browser's speech synthesis, driven by the test: which voices it has, what it was asked to say. */
const synth = vi.hoisted(() => {
  const target = new EventTarget();
  return Object.assign(target, {
    voices: [] as Voice[],
    spoken: [] as { text: string; voice: Voice | null; lang: string; finish: () => void; fail: (error: string) => void }[],
    getVoices() {
      return this.voices;
    },
    speak: vi.fn(),
    cancel: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  });
});
class FakeUtterance extends EventTarget {
  voice: Voice | null = null;
  lang = "";
  constructor(public text: string) {
    super();
  }
}

beforeEach(() => {
  synth.voices = [voice("Thomas", "fr-FR", true), voice("Samantha", "en-US", true, true)];
  synth.spoken = [];
  synth.speak.mockImplementation((u: FakeUtterance) =>
    synth.spoken.push({
      text: u.text,
      voice: u.voice,
      lang: u.lang,
      finish: () => u.dispatchEvent(new Event("end")),
      fail: (error) => u.dispatchEvent(Object.assign(new Event("error"), { error })),
    }),
  );
  synth.cancel.mockImplementation(() => synth.spoken.at(-1)?.fail("interrupted"));
  vi.stubGlobal("speechSynthesis", synth);
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const MARKDOWN = [
  "Voici le **plan** pour la livraison de la commande, avec les étapes et les dates.",
  "```ts\nconst secret = 1;\n```",
  "<details><summary>Détails</summary>Ce qui est caché</details>",
  "Voir [la page](https://example.com/page) et ![un schéma](/files/abc) pour la suite.",
].join("\n\n");

function Chat({ messages, language = "en", speech = true }: { messages: ThreadMessageLike[]; language?: "en" | "fr"; speech?: boolean }) {
  const i18n = createI18n(language);
  const runtime = useExternalStoreRuntime({
    messages,
    convertMessage: (m: ThreadMessageLike) => m,
    onNew: async () => {},
    adapters: { speech: speech ? readAloudAdapter(i18n) : undefined },
  });
  return (
    <I18nextProvider i18n={i18n}>
      <AssistantRuntimeProvider runtime={runtime}>
        <ThreadPrimitive.Root>
          <ThreadPrimitive.Messages>
            {({ message }) => (
              <MessagePrimitive.Root data-id={message.id}>
                <ReadAloud />
              </MessagePrimitive.Root>
            )}
          </ThreadPrimitive.Messages>
        </ThreadPrimitive.Root>
      </AssistantRuntimeProvider>
    </I18nextProvider>
  );
}
const said = (id: string, text: string): ThreadMessageLike => ({ id, role: "assistant", content: [{ type: "text", text }] });

test("what is read is the message's words: no code, hidden details, addresses or Markdown marks", () => {
  const text = spokenText(MARKDOWN, "Code block skipped.");
  expect(text).toContain("Voici le plan pour la livraison");
  expect(text).toContain("Code block skipped.");
  expect(text).toContain("Voir la page et un schéma pour la suite.");
  expect(text).not.toMatch(/secret|caché|https|\*\*|\/files/);
  expect(
    spokenText(
      "# Title\n\n- one\n- _two_\n\n> quoted\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nSee https://example.com now, www.example.com or [example.com](https://example.com)",
      "",
    ),
  ).toBe("Title\n\none\n\ntwo\n\nquoted\n\na b\n\n1 2\n\nSee now, or example.com");
  expect(spokenText("```\nunclosed code", "Code.")).toBe("Code.");
  expect(spokenText("<strong>Note</strong> this\n\n```\nx()\n```y\nz()", "Code.")).toBe("Note this\n\nCode.");
  expect(spokenText("Before\n\n  ```ts\n  x()\n  ```\n\n<div>\nhidden words\n</div>\n\nAfter", "Code.")).toBe("Before\n\nCode.\n\nAfter");
});

test("the language is the message's, else the app's", () => {
  expect(guessLanguage("Voici le plan pour la livraison, avec les étapes.", "en")).toBe("fr");
  expect(guessLanguage("Here is the plan for the delivery, with the steps.", "fr")).toBe("en");
  expect(guessLanguage("OK", "fr")).toBe("fr");
});

test("a local voice of the language first, then an online one of it, then a local one of another language", () => {
  const google = voice("Google français", "fr-FR", false);
  expect(pickVoice([google, voice("Thomas", "fr-FR")], "fr")).toMatchObject({ voice: { name: "Thomas" }, remote: false });
  expect(pickVoice([google, voice("Samantha", "en-US")], "fr")).toMatchObject({ voice: google, remote: true });
  expect(pickVoice([voice("Samantha", "en-US")], "fr")).toMatchObject({ voice: { name: "Samantha" }, otherLanguage: true });
  expect(pickVoice([voice("Google US English", "en-US", false)], "fr")).toBeNull();
  expect(voiceMaker(google)).toBe("Google");
  expect(voiceMaker(voice("Microsoft Denise Online (Natural) - French (France)", "fr-FR", false))).toBe("Microsoft");
});

test("one press reads one message, with a local voice of its language; nothing is read by itself", async () => {
  const user = userEvent.setup();
  render(<Chat messages={[said("a1", MARKDOWN), said("a2", "Here is the plan for the delivery.")]} />);
  expect(synth.speak).not.toHaveBeenCalled();
  await user.click(screen.getAllByRole("button", { name: "Read aloud" })[0]!);
  expect(synth.spoken).toHaveLength(1);
  expect(synth.spoken[0]).toMatchObject({ voice: { name: "Thomas" }, lang: "fr" });
  expect(synth.spoken[0]!.text).not.toContain("secret");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Stop reading" }));

  await user.click(screen.getByRole("button", { name: "Pause reading" }));
  expect(synth.pause).toHaveBeenCalled();
  synth.resume.mockClear();
  await user.click(screen.getByRole("button", { name: "Resume reading" }));
  expect(synth.resume).toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Stop reading" }));
  expect(synth.cancel).toHaveBeenCalled();
  expect(screen.getAllByRole("button", { name: "Read aloud" })).toHaveLength(2);

  // A message that ends goes back to Read aloud, and the next one is not read.
  await user.click(screen.getAllByRole("button", { name: "Read aloud" })[1]!);
  expect(synth.spoken.at(-1)).toMatchObject({ voice: { name: "Samantha" }, lang: "en" });
  act(() => synth.spoken.at(-1)!.finish());
  expect(screen.getAllByRole("button", { name: "Read aloud" })).toHaveLength(2);
  expect(synth.spoken).toHaveLength(2);
});

test("an online voice reads only once the person said yes, and the question names who gets the text", async () => {
  synth.voices = [voice("Google français", "fr-FR", false), voice("Samantha", "en-US", true, true)];
  const user = userEvent.setup();
  render(<Chat messages={[said("a1", MARKDOWN)]} />);
  await user.click(screen.getByRole("button", { name: "Read aloud" }));
  expect(screen.getByRole("group", { name: "Read with Google's online voice?" })).toBeTruthy();
  expect(synth.speak).not.toHaveBeenCalled();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("group")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Read aloud" }));

  await user.click(screen.getByRole("button", { name: "Read aloud" }));
  await user.click(screen.getByRole("button", { name: "Read with Google's voice" }));
  expect(synth.spoken[0]).toMatchObject({ voice: { name: "Google français" } });
  expect(localStorage.getItem("dispand.readAloud.online")).toBe("yes");
});

test("without a voice of the message's language, another local voice reads and the line says so; with none, it says so", async () => {
  synth.voices = [voice("Samantha", "en-US", true, true)];
  const user = userEvent.setup();
  const { unmount } = render(<Chat messages={[said("a1", MARKDOWN)]} />);
  await user.click(screen.getByRole("button", { name: "Read aloud" }));
  expect(synth.spoken[0]).toMatchObject({ voice: { name: "Samantha" }, lang: "en-US" });
  expect(screen.getByText(/another voice reads it/)).toBeTruthy();
  // Leaving the conversation stops it.
  const cancels = synth.cancel.mock.calls.length;
  unmount();
  expect(synth.cancel.mock.calls.length).toBe(cancels + 1);

  synth.voices = [];
  render(<Chat messages={[said("a1", MARKDOWN)]} />);
  await user.click(screen.getByRole("button", { name: "Read aloud" }));
  expect(screen.getByText("This device has no voice to read aloud with.")).toBeTruthy();
  expect(synth.speak).toHaveBeenCalledTimes(1);
});

test("in French, the controls speak French", async () => {
  const user = userEvent.setup();
  render(<Chat language="fr" messages={[said("a1", MARKDOWN)]} />);
  await user.click(screen.getByRole("button", { name: "Lire à voix haute" }));
  expect(synth.spoken[0]!.text).toContain("Bloc de code ignoré.");
  expect(screen.getByRole("button", { name: "Arrêter la lecture" })).toBeTruthy();
});

test("a run page's transcript, which has no speech adapter, offers no Read aloud", () => {
  render(<Chat speech={false} messages={[said("a1", MARKDOWN)]} />);
  expect(screen.queryByRole("button", { name: "Read aloud" })).toBeNull();
});

test("the person's own messages offer no Read aloud", () => {
  render(<Chat messages={[{ id: "u1", role: "user", content: [{ type: "text", text: "Here is the plan for the delivery." }] }]} />);
  expect(screen.queryByRole("button", { name: "Read aloud" })).toBeNull();
});
