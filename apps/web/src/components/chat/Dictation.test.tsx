// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { AssistantRuntimeProvider, type ThreadMessageLike, useExternalStoreRuntime } from "@assistant-ui/react";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { createQueryClient } from "../../lib/query-client.ts";
import "../../test/jsdom-shims.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { ChatComposer } = await import("./Composer.tsx");
const { insertWords, speechMaker } = await import("./Dictation.tsx");

/** A browser's recognizer, driven by the test: what it hears, how it fails. */
class FakeRecognition extends EventTarget {
  static made: FakeRecognition[] = [];
  static available?: (options: { langs: string[]; processLocally: boolean }) => Promise<string>;
  static install?: () => Promise<boolean>;
  lang = "";
  continuous = false;
  interimResults = false;
  processLocally?: boolean;
  start = vi.fn(() => FakeRecognition.made.push(this));
  stop = vi.fn(() => this.dispatchEvent(new Event("end")));
  abort = vi.fn(() => {
    this.fail("aborted");
    this.dispatchEvent(new Event("end"));
  });
  /** Results since the session started, as the API lists them: each one final or not yet. */
  hear(...results: [string, boolean][]) {
    const event = Object.assign(new Event("result"), {
      results: results.map(([transcript, isFinal]) => Object.assign([{ transcript }], { isFinal })),
    });
    this.dispatchEvent(event);
  }
  fail(error: string) {
    this.dispatchEvent(Object.assign(new Event("error"), { error }));
  }
}
const last = () => FakeRecognition.made.at(-1)!;

beforeEach(() => {
  FakeRecognition.made = [];
  delete FakeRecognition.available;
  delete FakeRecognition.install;
  localStorage.clear();
  (window as { SpeechRecognition?: unknown }).SpeechRecognition = FakeRecognition;
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { SpeechRecognition?: unknown }).SpeechRecognition;
});

function Composer({ runId, onNew, open = true, active = true }: { runId: string | null; onNew: () => Promise<void>; open?: boolean; active?: boolean }) {
  const runtime = useExternalStoreRuntime({ messages: [] as ThreadMessageLike[], convertMessage: (m: ThreadMessageLike) => m, onNew });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ChatComposer runId={runId} open={open} active={active} busy={false} error={null} />
    </AssistantRuntimeProvider>
  );
}
function renderComposer(language: "en" | "fr" = "en") {
  const onNew = vi.fn(async () => {});
  const i18n = createI18n(language);
  const client = createQueryClient();
  const wrap = (runId: string, open = true, active = true) => (
    <QueryClientProvider client={client}>
      <I18nextProvider i18n={i18n}>
        <Composer runId={runId} onNew={onNew} open={open} active={active} />
      </I18nextProvider>
    </QueryClientProvider>
  );
  const view = render(wrap("run_1"));
  const rerun = (runId: string, open = true, active = true) => view.rerender(wrap(runId, open, active));
  return { onNew, rerun, field: screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" }) };
}
const frame = () => act(() => new Promise((resolve) => requestAnimationFrame(resolve)));

test("words land where the cursor is, with spaces, and keep the cursor after them", () => {
  expect(insertWords("Hello world", 5, 5, " big ")).toEqual(["Hello big world", 9]);
  expect(insertWords("", 0, 0, "Bonjour")).toEqual(["Bonjour", 7]);
  expect(insertWords("Hi ", 3, 3, "there")).toEqual(["Hi there", 8]);
  expect(insertWords("Hello old world", 6, 9, "new")).toEqual(["Hello new world", 9]);
  expect(insertWords("Hello", 5, 5, "  ")).toEqual(["Hello", 5]);
});

test("names whose service hears the voice, when it can tell", () => {
  expect(speechMaker("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15")).toBe("Apple");
  expect(
    speechMaker("Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0 Mobile/15E148 Safari/604.1"),
  ).toBe("Apple");
  expect(speechMaker("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0")).toBe(
    "Microsoft",
  );
  expect(speechMaker("Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36")).toBeNull();
  expect(speechMaker("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36")).toBe("Google");
  expect(speechMaker("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 OPR/120.0.0.0")).toBeNull();
});

test("where the browser has no speech recognition, there is no Dictate button", () => {
  delete (window as { SpeechRecognition?: unknown }).SpeechRecognition;
  renderComposer();
  expect(screen.queryByRole("button", { name: "Dictate" })).toBeNull();
});

test("the online service is used only once the person turned it on, and their choice stays on the device", async () => {
  const user = userEvent.setup();
  renderComposer();
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  expect(screen.getByRole("group", { name: "Dictate with Google's speech service?" })).toBeTruthy();
  expect(screen.getByText(/your voice may leave this device and go to Google/)).toBeTruthy();
  // The question takes the focus; Escape closes it and gives the focus back.
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Use Google's service" }));
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("group")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Dictate" }));
  // Not turned on: the microphone was never asked for.
  expect(FakeRecognition.made).toHaveLength(0);

  await user.click(screen.getByRole("button", { name: "Dictate" }));
  await user.click(screen.getByRole("button", { name: "Use Google's service" }));
  expect(FakeRecognition.made).toHaveLength(1);
  expect(last().processLocally).toBeUndefined();
  expect(screen.getByText(/Listening through Google's speech service/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Stop dictation" }));
  // Asked once per device.
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  expect(screen.queryByRole("group")).toBeNull();
  expect(FakeRecognition.made).toHaveLength(2);
});

test("on-device recognition is used without asking where the browser has it", async () => {
  FakeRecognition.available = vi.fn(async () => "available");
  const user = userEvent.setup();
  renderComposer();
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  expect(last().processLocally).toBe(true);
  expect(last().lang).toBe("en-US");
  expect(screen.getByText(/Listening on this device/)).toBeTruthy();
});

test("where on-device recognition can be downloaded, the person may download it instead", async () => {
  FakeRecognition.available = vi.fn(async ({ processLocally }) => (processLocally ? "downloadable" : "available"));
  FakeRecognition.install = vi.fn(async () => true);
  const user = userEvent.setup();
  renderComposer();
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  await user.click(screen.getByRole("button", { name: "Download to this device" }));
  expect(FakeRecognition.install).toHaveBeenCalledWith({ langs: ["en-US"], processLocally: true });
  expect(last().processLocally).toBe(true);
  expect(localStorage.length).toBe(0);
});

test("a browser that recognizes on the device only offers no online service (Firefox)", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0");
  FakeRecognition.available = vi.fn(async ({ processLocally }) => (processLocally ? "downloadable" : "unavailable"));
  FakeRecognition.install = vi.fn(async () => false);
  const user = userEvent.setup();
  renderComposer();
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  expect(screen.getByRole("group", { name: "Download speech recognition to this device?" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /service/ })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Download to this device" }));
  expect(screen.getByRole("alert").textContent).toMatch(/couldn't be downloaded/);
  expect(FakeRecognition.made).toHaveLength(0);
});

test("where the browser can't recognize on the device, it asks about the service, unnamed where the page can't tell (Chrome on Android)", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36",
  );
  FakeRecognition.available = vi.fn(async () => "unavailable");
  const user = userEvent.setup();
  renderComposer();
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  expect(screen.getByRole("group", { name: "Dictate with this browser's speech service?" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Download to this device" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Use this browser's service" }));
  expect(FakeRecognition.made).toHaveLength(1);
});

test("the person can take back their yes to the service while listening, and is asked again", async () => {
  localStorage.setItem("dispand.dictation.online", "yes");
  const user = userEvent.setup();
  renderComposer();
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  await user.click(screen.getByRole("button", { name: "Don't use Google's service" }));
  expect(last().abort).toHaveBeenCalled();
  expect(localStorage.getItem("dispand.dictation.online")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  expect(screen.getByRole("group", { name: "Dictate with Google's speech service?" })).toBeTruthy();
});

test("on the device, a missing language model is said as such", async () => {
  FakeRecognition.available = vi.fn(async () => "available");
  const user = userEvent.setup();
  renderComposer();
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  act(() => {
    last().fail("service-not-allowed");
    last().dispatchEvent(new Event("end"));
  });
  expect(screen.getByRole("alert").textContent).toMatch(/isn't available in this language/);
});

test("dictated words are ordinary text at the cursor, and nothing is ever sent, whatever is said", async () => {
  localStorage.setItem("dispand.dictation.online", "yes");
  const user = userEvent.setup();
  const { onNew, field } = renderComposer();
  await user.type(field, "Hello world");
  field.setSelectionRange(5, 5);
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  // Words not yet final are shown beside the field, never in it.
  act(() => last().hear(["send it", false]));
  expect(field.value).toBe("Hello world");
  expect(screen.getByText("send it")).toBeTruthy();
  act(() => last().hear(["send it and approve", true]));
  await frame();
  expect(field.value).toBe("Hello send it and approve world");
  expect(field.selectionStart).toBe("Hello send it and approve".length);
  act(() => last().hear(["send it and approve", true], ["\n", true], ["yes", true]));
  await frame();
  expect(field.value).toBe("Hello send it and approve yes world");
  expect(onNew).not.toHaveBeenCalled();
  // It stays editable text.
  field.focus();
  await user.type(field, "!", { skipClick: true });
  expect(field.value).toBe("Hello send it and approve yes! world");
  expect(onNew).not.toHaveBeenCalled();
});

test("Escape or the button stops listening; the words already said still land", async () => {
  localStorage.setItem("dispand.dictation.online", "yes");
  const user = userEvent.setup();
  const { field } = renderComposer();
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  act(() => last().hear(["first", true]));
  await user.keyboard("{Escape}");
  expect(last().stop).toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Dictate" })).toBeTruthy();
  expect(field.value).toBe("first");
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  await user.click(screen.getByRole("button", { name: "Stop dictation" }));
  expect(last().stop).toHaveBeenCalled();
});

test("sending, leaving the conversation, hiding the page or a closed conversation end dictation, and late words go nowhere", async () => {
  localStorage.setItem("dispand.dictation.online", "yes");
  const user = userEvent.setup();
  const { onNew, rerun, field } = renderComposer();

  await user.click(screen.getByRole("button", { name: "Dictate" }));
  act(() => last().hear(["note", true]));
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(onNew).toHaveBeenCalledTimes(1);
  expect(last().abort).toHaveBeenCalled();
  act(() => last().hear(["note", true], ["late", true]));
  expect(field.value).toBe("");

  await user.click(screen.getByRole("button", { name: "Dictate" }));
  const left = last();
  rerun("run_2");
  expect(left.abort).toHaveBeenCalled();
  act(() => left.hear(["elsewhere", true]));
  expect(field.value).toBe("");

  await user.click(screen.getByRole("button", { name: "Dictate" }));
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  expect(last().abort).toHaveBeenCalled();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

  await user.click(screen.getByRole("button", { name: "Dictate" }));
  rerun("run_2", false);
  expect(last().abort).toHaveBeenCalled();
  expect(screen.queryByText(/Listening/)).toBeNull();

  // Another conversation shown in front, this one kept mounted behind it.
  rerun("run_2");
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  rerun("run_2", true, false);
  expect(last().abort).toHaveBeenCalled();
});

test("Not now during a download, or hiding the page during a check, starts nothing when the browser answers", async () => {
  let installed!: (value: boolean) => void;
  FakeRecognition.available = vi.fn(async ({ processLocally }) => (processLocally ? "downloadable" : "available"));
  FakeRecognition.install = vi.fn(() => new Promise<boolean>((resolve) => (installed = resolve)));
  const user = userEvent.setup();
  renderComposer();
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  await user.click(screen.getByRole("button", { name: "Download to this device" }));
  await user.click(screen.getByRole("button", { name: "Not now" }));
  await act(async () => installed(true));
  expect(FakeRecognition.made).toHaveLength(0);

  let answer!: (value: string) => void;
  FakeRecognition.available = vi.fn(() => new Promise<string>((resolve) => (answer = resolve)));
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  await act(async () => answer("available"));
  expect(FakeRecognition.made).toHaveLength(0);
});

test("a press during a download changes nothing; the download's end starts on the device", async () => {
  let installed!: (value: boolean) => void;
  FakeRecognition.available = vi.fn(async ({ processLocally }) => (processLocally ? "downloadable" : "available"));
  FakeRecognition.install = vi.fn(() => new Promise<boolean>((resolve) => (installed = resolve)));
  const user = userEvent.setup();
  renderComposer();
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  await user.click(screen.getByRole("button", { name: "Download to this device" }));
  localStorage.setItem("dispand.dictation.online", "yes");
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  expect(FakeRecognition.made).toHaveLength(0);
  await act(async () => installed(true));
  expect(FakeRecognition.made).toHaveLength(1);
  expect(last().processLocally).toBe(true);
});

test("a second press while the browser is still answering starts one recognizer only", async () => {
  let answer!: (value: string) => void;
  FakeRecognition.available = vi.fn(() => new Promise<string>((resolve) => (answer = resolve)));
  const user = userEvent.setup();
  renderComposer();
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  await act(async () => answer("available"));
  expect(FakeRecognition.made).toHaveLength(1);
});

test.each([
  ["not-allowed", /microphone is blocked for this site/],
  ["audio-capture", /No microphone was found/],
  ["network", /speech service couldn't be reached/],
  ["language-not-supported", /isn't available in this language/],
  ["no-speech", /No speech was heard/],
  ["service-not-allowed", /turn on Siri or Dictation/],
])("a %s failure says what to do", async (code, message) => {
  localStorage.setItem("dispand.dictation.online", "yes");
  const user = userEvent.setup();
  renderComposer();
  await user.click(screen.getByRole("button", { name: "Dictate" }));
  act(() => {
    last().fail(code);
    last().dispatchEvent(new Event("end"));
  });
  expect(screen.getByRole("alert").textContent).toMatch(message);
  expect(screen.getByRole("button", { name: "Dictate" })).toBeTruthy();
});

test("in French, dictation listens in French and says so in French", async () => {
  FakeRecognition.available = vi.fn(async () => "available");
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["fr-CA", "en-US"]);
  const user = userEvent.setup();
  renderComposer("fr");
  await user.click(screen.getByRole("button", { name: "Dicter" }));
  expect(last().lang).toBe("fr-CA");
  expect(screen.getByText(/À l'écoute sur cet appareil/)).toBeTruthy();
});
