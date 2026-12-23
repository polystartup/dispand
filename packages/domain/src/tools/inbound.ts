import { isJsonContentType } from "@modelcontextprotocol/client";
import { type Message, say } from "../messages/index.ts";

/**
 * Everything an MCP server sends passes here, in the connection's `fetch`, before the SDK reads a
 * byte of it: the byte budget and the bound on what one message may hold, so no SDK parsing or
 * validation runs on what wasn't checked. `redact` is applied to what the SDK returns, before
 * anything else reads it.
 */

export const MAX_ACTIONS = 200;
/**
 * What one connection (one listing or call) reads from the server, every response and the whole
 * SSE stream together, counted as it arrives.
 */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** JSON values (objects, arrays, scalars) in one message from the server, at most. */
export const MAX_MESSAGE_VALUES = 100_000;

/** A response the screen refused; its `reason` is a message whose `{{host}}` the owner's error fills. */
export class InboundRefused extends Error {
  override name = "InboundRefused";
  constructor(readonly reason: Message) {
    super(reason.key);
  }
}

/** Why a parsed message is refused, if it is: the SDK's validation works per value, so its cost is bounded here. */
export function inboundProblem(message: unknown): Message | undefined {
  let values = 0;
  const stack: unknown[] = [message];
  while (stack.length) {
    const value = stack.pop();
    if (++values > MAX_MESSAGE_VALUES) return say("tools.fail.tooManyValues");
    if (Array.isArray(value)) for (const item of value) stack.push(item);
    else if (typeof value === "object" && value !== null) for (const item of Object.values(value)) stack.push(item);
  }
  const tools = (message as { result?: { tools?: unknown } } | null)?.result?.tools;
  if (Array.isArray(tools) && tools.length > MAX_ACTIONS) return say("tools.fail.serverTooManyActions", { max: MAX_ACTIONS });
  return undefined;
}

/** Authentication scheme names: the only words of a header value that may come back. */
const SCHEMES = new Set(["bearer", "basic", "token", "digest", "apikey"]);

/** Headers whose values are settings, not secrets (GitHub's MCP server's): "issues" or "true" hidden would break action names and JSON. */
const SETTINGS_HEADERS = new Set(["x-mcp-toolsets", "x-mcp-readonly"]);

/**
 * What of the headers must not come back: each value, and each word of it but a scheme name,
 * whatever their length (a short key is still a key), except of `SETTINGS_HEADERS`; and each secret the URL holds.
 */
function secretsOf(headers: Record<string, string>, urlSecrets: string[]): string[] {
  const found = new Set<string>(urlSecrets.filter(Boolean));
  for (const [name, value] of Object.entries(headers)) {
    if (SETTINGS_HEADERS.has(name.toLowerCase())) continue;
    if (value) found.add(value);
    for (const word of value.split(/\s+/)) if (word && !SCHEMES.has(word.toLowerCase())) found.add(word);
  }
  // As a server may write each inside a JSON text it returns, which is parsed later (a poll's items): escaped, with any of
  // what serializers escape besides, alone or together: `/`, what isn't ASCII, and `<`, `>`, `&` (HTML-safe output), in
  // lower- or uppercase hex (.NET writes `\u003C`).
  const unicode =
    (pattern: RegExp, upper = false) =>
    (text: string) =>
      text.replace(pattern, (c) => {
        const hex = c.charCodeAt(0).toString(16).padStart(4, "0");
        return `\\u${upper ? hex.toUpperCase() : hex}`;
      });
  const escapes = [
    (text: string) => text.replaceAll("/", "\\/"),
    ...[false, true].flatMap((upper) => [unicode(/[\u007f-\uffff]/g, upper), unicode(/[<>&]/g, upper)]),
  ];
  for (const secret of [...found]) {
    let spellings = [JSON.stringify(secret).slice(1, -1)];
    for (const escape of escapes) spellings = spellings.flatMap((text) => [text, escape(text)]);
    for (const text of spellings) found.add(text);
  }
  return [...found].sort((a, b) => b.length - a.length);
}

/**
 * `value` with every header value (but a settings header's), and every secret the URL holds, replaced by "••••", in every
 * string and key. The server got them, so anything it sends back (names, descriptions, results)
 * may hold them. URL secrets sit only in the path or query and hold only characters a URL keeps
 * as they are (`URL_SECRET`), so the server sees them spelled exactly so.
 */
export function redact<T>(value: T, headers: Record<string, string>, urlSecrets: string[] = []): T {
  const secrets = secretsOf(headers, urlSecrets);
  if (secrets.length === 0) return value;
  const clean = (v: unknown): unknown => {
    if (typeof v === "string") return secrets.reduce((text, secret) => text.replaceAll(secret, "••••"), v);
    // A server may send a numeric header value back as a number: masked as a string would be.
    if (typeof v === "number" && secrets.includes(String(v))) return "••••";
    if (Array.isArray(v)) return v.map(clean);
    if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, item]) => [clean(k), clean(item)]));
    return v;
  };
  return clean(value) as T;
}

/** Refuses a message past the bounds; the text itself goes on unchanged (text that isn't JSON too: the SDK refuses it). */
function checkJson(text: string): void {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return;
  }
  const problem = inboundProblem(value);
  if (problem) throw new InboundRefused(problem);
}

type Emit = (text: string) => void;

/** Server-sent events, each passed on whole once its data is checked as one message. */
function checkEvents() {
  let pending = "";
  let lines: string[] = [];
  let data: string[] = [];
  const line = (text: string, emit: Emit) => {
    if (text === "") {
      if (data.length) checkJson(data.join("\n"));
      if (lines.length) emit(`${lines.join("\n")}\n\n`);
      lines = [];
      data = [];
      return;
    }
    lines.push(text);
    if (text.startsWith("data:")) data.push(text.slice(text.startsWith("data: ") ? 6 : 5));
  };
  return {
    push(chunk: string, emit: Emit) {
      // A chunk with no line end only grows the line: splitting all of it again at each chunk would be quadratic.
      if (!/[\r\n]/.test(chunk)) {
        pending += chunk;
        return;
      }
      const split = (pending + chunk).split(/\r\n|\r|\n/);
      pending = split.pop() ?? "";
      for (const text of split) line(text, emit);
    },
    end(emit: Emit) {
      if (pending) line(pending, emit);
      line("", emit);
    },
  };
}

/**
 * The `fetch` of one connection: `inner` (the network policy) with every response body counted
 * against `MAX_RESPONSE_BYTES`, and each message (a body, or an event of a stream) checked with
 * `inboundProblem` before the SDK reads it. Nothing is rewritten: redaction is done on what the
 * SDK returns (`redact`). `refused()` says why a response was refused, if one was.
 */
export function screenedFetch(
  inner: typeof fetch,
  /** Called at the first refusal: the SDK may not notice a stream that failed, so the caller ends the connection. */
  onRefused: (error: InboundRefused) => void,
): { fetch: typeof fetch; refused(): Message | undefined } {
  let seen = 0;
  let refused: Message | undefined;
  /** Runs `step`; a refusal is remembered before it errors the stream. */
  const guarded = <T>(step: () => T): T => {
    try {
      return step();
    } catch (error) {
      if (error instanceof InboundRefused && refused === undefined) {
        refused = error.reason;
        onRefused(error);
      }
      throw error;
    }
  };
  const counted = (body: ReadableStream<Uint8Array>) =>
    body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          guarded(() => {
            if (seen > MAX_RESPONSE_BYTES) throw new InboundRefused(say("tools.fail.tooLarge"));
          });
          controller.enqueue(chunk);
        },
      }),
    );
  const screened = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const response = await inner(input, init);
    if (!response.body) return response;
    const type = response.headers.get("content-type") ?? "";
    const out = new Headers(response.headers);
    out.delete("content-length");
    const meta = { status: response.status, statusText: response.statusText, headers: out };
    // An event stream exactly when the SDK reads one (its own media-type parsing); any other body is read whole.
    if (!isJsonContentType(type) && type.split(";")[0]!.trim().toLowerCase() === "text/event-stream") {
      const events = checkEvents();
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();
      const body = counted(response.body).pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform: (chunk, controller) =>
            guarded(() => events.push(decoder.decode(chunk, { stream: true }), (text) => controller.enqueue(encoder.encode(text)))),
          flush: (controller) => guarded(() => events.end((text) => controller.enqueue(encoder.encode(text)))),
        }),
      );
      return new Response(body, meta);
    }
    // Read whole (within the budget), so the SDK gets a checked message or nothing, whatever its declared type.
    // The bytes go on as they came: a file (an attachment) isn't text, and decoding it would change it.
    const bytes = await new Response(counted(response.body)).arrayBuffer();
    guarded(() => checkJson(new TextDecoder().decode(bytes)));
    return new Response(bytes, meta);
  };
  return { fetch: screened, refused: () => refused };
}
