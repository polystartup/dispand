import { detectImage, type ImageType } from "../data/files.ts";
import {
  isOffice,
  officeRead,
  readerChild,
  readerFlags,
  WATCH_MEMORY,
  type ChildFailure,
  type OfficeReason,
  type OfficeRefusal,
  type OfficeText,
} from "../data/office.ts";
import type { CloudHarnessConfig } from "../harnesses/cloud.ts";
import { oneLine } from "../text.ts";

/** `strict: false`: sent without strict mode, even when its schema fits it. */
export type ToolSpec = { name: string; description: string; inputSchema: Record<string, unknown>; strict?: false };
/** `cut`: its answer stopped before every call in it was finished, so it is answered as cut and never run (`runner.ts`). */
export type ToolCall = { id: string; name: string; args: unknown; cut?: true };

/**
 * A file attached to a user message, or read by a tool (`files_read`): its attachment and name, with its bytes read for each model
 * call (never stored in the transcript). `omitted`: left out of this call by `budgetFiles`, which also reads a PDF's
 * `pages` (`busy`: a busy server couldn't read them in time) and what a Word or Excel file holds (`office`).
 */
export type ChatFile = { id: string; name: string; bytes?: Uint8Array; omitted?: true; pages?: number; office?: OfficeText | OfficeRefusal; busy?: true };

export type ChatItem =
  // `omission`: the line `budgetContext` puts where it left messages out of a call (never stored). `goOn`: the line a
  // person's Go on at the bound of model calls adds (`CloudRunner`), never the request being worked on.
  // `id`: the chat message or answer it is, which a session takes once (`CloudRunner.queue`).
  | { role: "user"; text: string; files?: ChatFile[]; omission?: true; goOn?: true; id?: string }
  // Completed provider-native output is replayed unchanged.
  | { role: "assistant"; text: string; toolCalls: ToolCall[]; raw: unknown }
  // An interrupted stream has text, but no completed provider output or executable tool calls.
  | { role: "assistant"; text: string; toolCalls: []; raw?: never }
  // `files`: what `files_read` read, sent with its result.
  | { role: "tool"; callId: string; name: string; result: string; isError: boolean; files?: ChatFile[] };

export type ModelTurn = {
  text: string;
  toolCalls: ToolCall[];
  raw: unknown;
  stop: "end" | "tool_use" | "max_tokens" | "refusal";
  /**
   * The tokens the provider counted for this call, absent when it sent none: `input` includes the
   * cached input, of which `cacheRead` was read from the cache and `cacheWrite` written to it
   * (Anthropic's alone; OpenAI reports none), `cacheWrite1h` of those for an hour.
   */
  usage?: Usage;
};

export type Usage = { input: number; output: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number };

export type TurnInput = {
  system: string;
  items: ChatItem[];
  tools: ToolSpec[];
  signal: AbortSignal;
  onText: (delta: string) => void;
  /** The provider's counts so far, each time it sends some: a call that fails after them was billed for them. */
  onUsage?: (usage: Usage) => void;
  /** The bytes of each streamed delta (`generatedBytes`): a call cut before its counts is sized from them. */
  onGenerated?: (bytes: number) => void;
  /** A tool call began to stream: like text, a call that fails after it is never made again. */
  onToolCall?: () => void;
};

/**
 * The bytes a streamed delta generated, as the runner's `forwardedCall` sizes a cut call: every
 * string in it (text, thinking or reasoning, a tool's name and arguments), never its framing (`type`, `role`, `id`).
 */
export function generatedBytes(delta: unknown): number {
  if (typeof delta === "string") return Buffer.byteLength(delta);
  if (Array.isArray(delta)) return delta.reduce((n: number, d) => n + generatedBytes(d), 0);
  if (!delta || typeof delta !== "object") return 0;
  return Object.entries(delta).reduce((n, [k, v]) => n + (k === "type" || k === "role" || k === "id" ? 0 : generatedBytes(v)), 0);
}

export interface ModelClient {
  turn(input: TurnInput): Promise<ModelTurn>;
}

/** `free`: the model's price says its endpoint doesn't charge (`spending/prices.ts`): no default output cap is sent. */
export type ClientHarness = CloudHarnessConfig & { apiKey?: string; free?: true };
export type ClientDeps = { fetch?: typeof fetch };

// The keywords every provider takes in strict mode. A list of those taken, not of those refused: providers
// differ on the others (`minLength`, `maximum`, `maxItems`, `format`, `oneOf`…), and refuse ones they don't know.
const STRICT_KEYWORDS = new Set([
  "$schema",
  "title",
  "description",
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "anyOf",
]);

// Whether providers accept this schema with `strict: true`: every object lists all its properties
// as required and allows no others, and no part of it has a keyword outside `STRICT_KEYWORDS`.
// Other schemas are sent without `strict`, rather than having the whole request refused.
export function strictCompatible(schema: unknown): boolean {
  if (Array.isArray(schema)) return schema.every(strictCompatible);
  if (typeof schema !== "object" || schema === null) return true;
  const node = schema as Record<string, unknown>;
  if (!Object.keys(node).every((k) => STRICT_KEYWORDS.has(k))) return false;
  const properties = (node.properties as Record<string, unknown> | undefined) ?? {};
  if ([node.type].flat().includes("object") || "properties" in node || "additionalProperties" in node) {
    const required = Array.isArray(node.required) ? node.required : [];
    if (node.additionalProperties !== false || !Object.keys(properties).every((k) => required.includes(k))) return false;
  }
  // Only what holds schemas: a field may be named like a keyword.
  return [...Object.values(properties), node.items, node.anyOf].every(strictCompatible);
}

// Tool arguments the model sent as text that isn't JSON: the loop answers them with an error.
export function parseArgs(text: string): unknown {
  try {
    return JSON.parse(text === "" ? "{}" : text);
  } catch {
    return { __invalid: text };
  }
}

/** A call's arguments as its history sends them back: none when they aren't JSON, as a server that reads them would refuse every later call. */
export function replayedArgs(text: string): string {
  try {
    JSON.parse(text);
    return text;
  } catch {
    return "{}";
  }
}

/**
 * What one model call may carry of a chat's files, whatever the provider, so an attachment within
 * Dispand's own limits never gets the call refused (which would end the session, and every later
 * one, since the history is sent again each time):
 * - an image of at most 3.75 MB, which is 5 MB in base64, the strictest provider's limit (Anthropic);
 * - a PDF of at most 100 pages (Anthropic's limit), counted by pdf.js; one it can't read is a line;
 * - text up to 100,000 characters per file, a Word or Excel file's (`officeRead`) included, the rest cut with a line saying so;
 * - per call, 16 MiB of files (about 21 MB in base64, under the 32 MB request limit) and 300,000
 *   characters of text, where a PDF page counts as 3,000 (so about 100k tokens at most), the
 *   newest messages' files first: older ones become a line. Tokens aren't counted: this keeps a
 *   chat's files well within a context window, not exactly to it.
 */
export const MAX_IMAGE_INPUT_BYTES = 3_750_000;
export const MAX_PDF_PAGES = 100;
export const MAX_TEXT_INPUT_CHARS = 100_000;
export const MAX_FILE_INPUT_BYTES = 16 * 1024 * 1024;
export const MAX_TEXT_CHARS_PER_CALL = 300_000;
const PDF_PAGE_CHARS = 3_000;

/**
 * How much processor time pdf.js may take to read one PDF, counted over all its threads, and how long on the clock (past which the
 * server was busy, never the file at fault), for its pages and for its text. Counting 300 pages takes under half a second, and 10 MB of
 * objects to scan about 1 s. Reading the text of 300 plain pages takes about 1.3 s; of dense ones (600 bits of text and 4,000 shapes a
 * page) up to the 200,000 characters kept, about 2.5 s. Tests lower them.
 */
export const pdfLimits = { pages: { cpuSeconds: 5, wallMs: 60_000 }, text: { cpuSeconds: 20, wallMs: 60_000 } };
const PDF_READ_HEAP_MB = 96;

/**
 * Why a PDF wasn't read: damaged or made in a way pdf.js doesn't read (`unreadable`), past its reader's limits (`too-complex`), or, no
 * fault of the file and never kept, a server too busy to read it in time or whose reader couldn't start (`busy`).
 */
export type PdfRefusal = "unreadable" | "too-complex" | "busy";
const pdfRefusal = (failure: ChildFailure): PdfRefusal =>
  failure === "too-complex" ? "too-complex" : failure === "busy" || failure === "not-started" ? "busy" : "unreadable";

/** The child that reads a PDF's pages: its bytes on stdin, the count on stdout. */
const PDF_PAGES_SCRIPT = `
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c)).on("end", async () => {
  const { getDocument } = await import(process.argv[1]);
  const doc = await getDocument({ data: new Uint8Array(Buffer.concat(chunks)), verbosity: 0 }).promise;
  process.stdout.write(String(doc.numPages));
  process.exit(0);
});`;

/**
 * A PDF's pages as pdf.js reads them (its current revision, compressed page trees included), or why it can't. The PDF may come from
 * anyone, so pdf.js reads it in a child process with no environment, a 96 MB heap and 5 seconds of processor time (`readerChild`): a
 * crafted file can neither block the server nor exhaust its memory, and one past those limits is `too-complex`. One still running after
 * 60 seconds on the clock is `busy`.
 */
export async function pdfPages(bytes: Uint8Array): Promise<number | PdfRefusal> {
  const pdfjs = import.meta.resolve("pdfjs-dist/legacy/build/pdf.mjs");
  // A count is a few bytes; the rest leaves room for what the shell or Node may write on stderr, which counts too.
  const { stdout, failure } = await readerChild(
    [`--max-old-space-size=${PDF_READ_HEAP_MB}`, "--input-type=module", "-e", PDF_PAGES_SCRIPT, pdfjs],
    pdfLimits.pages,
    { input: bytes, maxBuffer: 16_384 },
  );
  if (failure) return pdfRefusal(failure);
  const pages = Number(stdout);
  return Number.isSafeInteger(pages) && pages >= 0 ? pages : "unreadable";
}

/** With how much heap pdf.js may read one PDF's text, on how many of its pages; all its memory is bounded as an Office file's reader's. */
const PDF_TEXT_HEAP_MB = 128;
const PDF_TEXT_PAGES = 300;

/** The child that reads a PDF's text, up to its last page read or past the characters asked: its bytes on stdin, the text and whether it was cut on stdout. */
const PDF_TEXT_SCRIPT = `${WATCH_MEMORY}
const [pdfjs, maxPages, maxChars] = process.argv.slice(1);
await watchMemory();
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const { getDocument } = await import(pdfjs);
const doc = await getDocument({ data: new Uint8Array(Buffer.concat(chunks)), verbosity: 0 }).promise;
let text = "";
let page = 0;
while (page < doc.numPages && page < maxPages && text.length <= maxChars) {
  const { items } = await (await doc.getPage(++page)).getTextContent();
  text += (page > 1 ? "\\n" : "") + items.map((i) => i.str + (i.hasEOL ? "\\n" : "")).join("");
}
const cut = page < doc.numPages || text.length > maxChars;
process.stdout.write(JSON.stringify({ text: text.slice(0, maxChars), cut }), () => process.exit(0));`;

/**
 * The text of a PDF's first 300 pages, at most `maxChars` of it, and whether there is more; or why it can't be read. Read as
 * `pdfPages` reads its pages, in a child process with no environment and no network, a 128 MB heap (512 MB of memory in all,
 * since what a page inflates to is held outside the heap) and 20 seconds of processor time. `signal` ends it early, as `unreadable`.
 */
export async function pdfText(bytes: Uint8Array, maxChars: number, signal?: AbortSignal): Promise<{ text: string; cut: boolean } | PdfRefusal> {
  const pdfjs = import.meta.resolve("pdfjs-dist/legacy/build/pdf.mjs");
  const { stdout, failure } = await readerChild(
    [...readerFlags(PDF_TEXT_HEAP_MB), "-e", PDF_TEXT_SCRIPT, pdfjs, String(PDF_TEXT_PAGES), String(maxChars)],
    pdfLimits.text,
    // A character takes at most 6 bytes in JSON; the rest leaves room for Node's warnings on stderr, which counts too.
    { input: bytes, maxBuffer: 6 * maxChars + 16_384, signal },
  );
  return failure ? pdfRefusal(failure) : (JSON.parse(stdout) as { text: string; cut: boolean });
}

type Measured = { kind: "image"; mime: ImageType } | { kind: "pdf" } | { kind: "office" } | { kind: "text"; text: string } | { kind: "other" };

/** What a file is, by its first bytes (never its name). */
function measure(bytes: Uint8Array): Measured {
  const image = detectImage(bytes);
  if (image) return { kind: "image", mime: image };
  if (Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-") return { kind: "pdf" };
  if (isOffice(bytes)) return { kind: "office" };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.includes("\0")) return { kind: "text", text };
  } catch {
    // Not UTF-8: a binary file.
  }
  return { kind: "other" };
}

/** PDFs' pages by attachment id, as `pdfPages` read them: a busy server's refusal is never kept. */
const pagesRead = new Map<string, number | PdfRefusal>();

/** What Office files hold by attachment id, as `officeRead` read them: the least recently used go first. */
const officesRead = new Map<string, OfficeText | OfficeRefusal>();
const MAX_OFFICES_READ = 200;
const MAX_OFFICE_CHARS_READ = 20_000_000;
const heldChars = (read: OfficeText | OfficeRefusal) => ("text" in read ? read.text.length : 0);

/** Refusals a later read may not repeat, as a busy server's: never kept. */
const PASSING: OfficeReason[] = ["too-complex", "not-started", "busy"];

/** An attachment's `officeRead`: its bytes never change, so what they say is read once, not at every call. */
async function officeOf(id: string, bytes: Uint8Array): Promise<OfficeText | OfficeRefusal> {
  const read = officesRead.get(id) ?? (await officeRead(bytes, { text: true }));
  if ("reason" in read && PASSING.includes(read.reason)) return read;
  officesRead.delete(id);
  officesRead.set(id, read);
  let chars = [...officesRead.values()].reduce((n, r) => n + heldChars(r), 0);
  for (const [oldest, held] of officesRead) {
    if (officesRead.size <= MAX_OFFICES_READ && chars <= MAX_OFFICE_CHARS_READ) break;
    officesRead.delete(oldest);
    chars -= heldChars(held);
  }
  return read;
}

/** The text a file is sent as: its own, or the one read in a Word or Excel file; undefined for any other. */
const textOf = (m: Measured, file: ChatFile) =>
  m.kind === "text" ? m.text : m.kind === "office" && file.office && "text" in file.office ? file.office.text : undefined;

/**
 * The items with the files past a call's budgets (`MAX_FILE_INPUT_BYTES`, `MAX_TEXT_CHARS_PER_CALL`,
 * counted from the newest) marked `omitted`, their bytes dropped, and each PDF's `pages` and each Office file's text read.
 * `pdf`: whether the provider takes PDFs; when it doesn't, they cost nothing, since they go as a line.
 */
export async function budgetFiles(items: ChatItem[], options: { pdf: boolean } = { pdf: true }): Promise<ChatItem[]> {
  let bytesLeft = MAX_FILE_INPUT_BYTES;
  let charsLeft = MAX_TEXT_CHARS_PER_CALL;
  const out = [...items];
  for (let i = out.length - 1; i >= 0; i--) {
    const item = out[i]!;
    if ((item.role !== "user" && item.role !== "tool") || !item.files?.length) continue;
    const files = [...item.files];
    for (let j = files.length - 1; j >= 0; j--) {
      const f = files[j]!;
      if (!f.bytes) continue;
      const m = measure(f.bytes);
      let chars = 0;
      let sent = f.bytes.length;
      if (m.kind === "text") chars = Math.min(m.text.length, MAX_TEXT_INPUT_CHARS);
      else if (m.kind === "pdf" && options.pdf) {
        // A file's bytes never change: read once per attachment, not at every call, unless the server was too busy to.
        let read = pagesRead.get(f.id);
        if (read === undefined) {
          read = await pdfPages(f.bytes);
          if (pagesRead.size >= 10_000) pagesRead.clear();
          if (read !== "busy") pagesRead.set(f.id, read);
        }
        const pages = typeof read === "number" ? read : MAX_PDF_PAGES + 1;
        files[j] = read === "busy" ? { ...f, busy: true } : { ...f, pages };
        if (pages <= MAX_PDF_PAGES) chars = pages * PDF_PAGE_CHARS;
        else sent = 0;
      } else if (m.kind === "office") {
        const office = await officeOf(f.id, f.bytes);
        files[j] = { ...f, office };
        // Its text goes, not its bytes.
        sent = "text" in office ? Buffer.byteLength(office.text) : 0;
        chars = Math.min(heldChars(office), MAX_TEXT_INPUT_CHARS);
      } else if (m.kind !== "image" || f.bytes.length > MAX_IMAGE_INPUT_BYTES) sent = 0;
      if (sent <= bytesLeft && chars <= charsLeft) {
        bytesLeft -= sent;
        charsLeft -= chars;
      } else files[j] = { id: f.id, name: f.name, omitted: true };
    }
    out[i] = { ...item, files };
  }
  return out;
}

/** Tokens are estimated, not counted: a token per 3 bytes of UTF-8, which no language or JSON undercounts by much. */
const BYTES_PER_TOKEN = 3;
const IMAGE_TOKENS = 6_000;
const PDF_PAGE_TOKENS = 3_000;
/** A message's own framing, and a file's line when it isn't sent. */
const ITEM_TOKENS = 10;

const textTokens = (text: string) => Math.ceil(Buffer.byteLength(text) / BYTES_PER_TOKEN);

/** A file as `fileInput` will send it, after `budgetFiles`. */
function fileTokens(file: ChatFile, pdf: boolean): number {
  if (file.omitted || !file.bytes) return ITEM_TOKENS;
  const m = measure(file.bytes);
  if (m.kind === "image") return file.bytes.length <= MAX_IMAGE_INPUT_BYTES ? IMAGE_TOKENS : ITEM_TOKENS;
  if (m.kind === "pdf") return pdf && file.pages !== undefined && file.pages <= MAX_PDF_PAGES ? file.pages * PDF_PAGE_TOKENS : ITEM_TOKENS;
  const text = textOf(m, file);
  return text === undefined ? ITEM_TOKENS : textTokens(text.slice(0, MAX_TEXT_INPUT_CHARS));
}

function itemTokens(item: ChatItem, pdf: boolean): number {
  if (item.role === "user") return ITEM_TOKENS + textTokens(item.text) + (item.files ?? []).reduce((n, f) => n + fileTokens(f, pdf), 0);
  // Its raw content is what is sent: thinking and tool calls included.
  if (item.role === "assistant") return ITEM_TOKENS + textTokens(item.raw === undefined ? item.text : JSON.stringify(item.raw));
  return ITEM_TOKENS + textTokens(item.result) + (item.files ?? []).reduce((n, f) => n + fileTokens(f, pdf), 0);
}

export const OMITTED_TEXT = "[Earlier messages of this conversation are left out here: with them, it would no longer fit what the model takes in one call.]";

/**
 * The items to send within `budget` estimated tokens, with the system prompt and the tools: the
 * whole history when it fits. Otherwise the oldest messages are left out, each run of them
 * replaced by an `omission` line, never:
 * - the first user message (the task) or the latest one (what is being done now), a Go on not counted as one, and
 *   the latest Go on;
 * - the latest message and the tool results after it;
 * - a tool call without its results, nor a result without its call (an assistant message and the
 *   results after it go or stay together).
 * When even those pass the budget, they are sent as they are. What is left out comes in steps of a
 * quarter of the budget, counted from the oldest: the cut stays where it is from one call to the
 * next until the history grows by another step, so the provider's prompt cache keeps working.
 */
export function budgetContext(
  items: ChatItem[],
  options: { budget: number; system: string; tools: ToolSpec[]; pdf: boolean },
): { items: ChatItem[]; tokens: number; omitted: number } {
  // An assistant message and the tool results after it; any other item alone.
  const units: ChatItem[][] = [];
  for (const item of items) {
    if (item.role === "tool" && units.length > 0) units.at(-1)!.push(item);
    else units.push([item]);
  }
  const sizes = units.map((unit) => unit.reduce((n, item) => n + itemTokens(item, options.pdf), 0));
  const fixed = textTokens(options.system) + textTokens(JSON.stringify(options.tools));
  let tokens = sizes.reduce((a, b) => a + b, fixed);
  if (tokens <= options.budget) return { items, tokens, omitted: 0 };
  const first = items.find((x) => x.role === "user");
  const latest = items.findLast((x) => x.role === "user" && !x.goOn);
  const goOn = items.findLast((x) => x.role === "user" && x.goOn);
  const kept = (i: number) => i === units.length - 1 || [first, latest, goOn].includes(units[i]![0]);
  const step = Math.max(1, Math.floor(options.budget / 4));
  const goal = Math.ceil((tokens - options.budget) / step) * step;
  const left = new Set<number>();
  let dropped = 0;
  for (let i = 0; i < units.length && dropped < goal; i++) {
    if (kept(i)) continue;
    left.add(i);
    dropped += sizes[i]!;
  }
  const out: ChatItem[] = [];
  units.forEach((unit, i) => {
    if (!left.has(i)) out.push(...unit);
    else if (!left.has(i - 1)) out.push({ role: "user", text: OMITTED_TEXT, omission: true });
  });
  const omitted = [...left].reduce((n, i) => n + units[i]!.length, 0);
  tokens += out.filter((x) => x.role === "user" && x.omission).length * (ITEM_TOKENS + textTokens(OMITTED_TEXT)) - dropped;
  return { items: out, tokens, omitted };
}

/**
 * What a model is given for an attached file (`measure`): a raster image as image input, a PDF as
 * document input (where the provider takes one: `pdf`), UTF-8 text and a Word or Excel file's text as text; anything else, a file
 * past the bounds above, and a file gone, as a line saying so.
 */
export type FileInput =
  { kind: "image"; mime: ImageType; base64: string } | { kind: "pdf"; base64: string } | { kind: "text"; text: string } | { kind: "note"; text: string };

const OFFICE_KIND = { word: "Word document", excel: "Excel workbook" };
const BUSY = "Dispand is too busy to read it just now, so try again in a moment";
/** Why an Office file isn't read, in words; any other reason is a format that isn't read at all. */
const OFFICE_REFUSED: Partial<Record<OfficeReason, string>> = {
  protected: "it is protected by a password",
  "too-complex": "it takes more time or memory than Dispand gives one file",
  unreadable: "it is damaged, or made in a way Dispand doesn't read",
  "not-started": "Dispand couldn't open it just now, so try again in a moment",
  busy: BUSY,
};

export function fileInput(file: ChatFile, options: { pdf: boolean } = { pdf: true }): FileInput {
  const named = `“${oneLine(file.name)}”`;
  if (file.omitted)
    return { kind: "note", text: `The attached file ${named} isn't sent again: with the files of later messages, it would pass what one model call takes.` };
  if (!file.bytes) return { kind: "note", text: `The attached file ${named} is no longer available.` };
  const cannot = {
    kind: "note" as const,
    text: `The attached file ${named} (${file.bytes.length} bytes) is in a format or a size this model can't read: only images up to 3.75 MB, PDFs of at most 100 pages (where the model takes them), Word (.docx) and Excel (.xlsx) files and text are.`,
  };
  const m = measure(file.bytes);
  if (m.kind === "image")
    return file.bytes.length > MAX_IMAGE_INPUT_BYTES ? cannot : { kind: "image", mime: m.mime, base64: Buffer.from(file.bytes).toString("base64") };
  // Its pages as `budgetFiles` read them: none read, it isn't sent.
  if (m.kind === "pdf") {
    if (options.pdf && file.busy) return { kind: "note", text: `The attached file ${named} can't be read: ${BUSY}.` };
    return options.pdf && file.pages !== undefined && file.pages <= MAX_PDF_PAGES
      ? { kind: "pdf", base64: Buffer.from(file.bytes).toString("base64") }
      : cannot;
  }
  const text = textOf(m, file);
  if (text !== undefined) {
    const what = file.office?.kind ? `${named} (${OFFICE_KIND[file.office.kind]})` : named;
    if (text.length <= MAX_TEXT_INPUT_CHARS) return { kind: "text", text: `The attached file ${what}:\n${text}` };
    // Never between the two halves of a surrogate pair.
    const end = /[\ud800-\udbff]/.test(text[MAX_TEXT_INPUT_CHARS - 1]!) ? MAX_TEXT_INPUT_CHARS - 1 : MAX_TEXT_INPUT_CHARS;
    return {
      kind: "text",
      text: `The attached file ${what}:\n${text.slice(0, end)}\n\n[Cut here: the file goes on for ${text.length - end} more characters, past what one model call takes.]`,
    };
  }
  const refused = file.office && "reason" in file.office && OFFICE_REFUSED[file.office.reason];
  if (refused) return { kind: "note", text: `The attached file ${named} can't be read: ${refused}.` };
  return cannot;
}

/**
 * What a session on a CLI, whose worker opens no Word or Excel file, is told one holds: its text cut as a model call's, or why it can't
 * be read; null for any other file.
 */
export async function officeInput(file: { id: string; name: string; bytes: Uint8Array }): Promise<string | null> {
  if (!isOffice(file.bytes)) return null;
  const office = await officeOf(file.id, file.bytes);
  const input = "text" in office || OFFICE_REFUSED[office.reason] ? fileInput({ ...file, office }) : null;
  return input && "text" in input ? input.text : null;
}
