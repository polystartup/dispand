import { storable } from "@dispand/runner-protocol";

// Whether a text is JSON the database stores, read a piece at a time and never parsed: `JSON.parse` makes up to 90 bytes of
// each character or two of a text someone else wrote, and the libraries that read JSON as a stream hold each string whole.

/** How deep lists and objects go. PostgreSQL's own parser stops before. */
const MAX_DEPTH = 10_000;
/** The longest number or word: JavaScript writes none past 25 characters. */
const MAX_WORD = 1000;
/** As far as it goes, what needs no look: a string's characters but quotes, escapes and control ones; a number's or a word's; spaces. */
// oxlint-disable-next-line no-control-regex -- JSON refuses them in a string
const PLAIN = /[^"\\\u0000-\u001f]*/y;
const WORD = /[-+.\w]*/y;
const SPACE = /[ \t\n\r]*/y;
const VALUE = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?)$/;
const ESCAPE = /^(?:["\\/bfnrt]|u[0-9a-fA-F]{4})$/;

/** What may come next: a value; the same or the end of its list; a key; the same or the end of its object; `:`; `,` or an end; nothing. */
type Next = "value" | "item" | "key" | "member" | "colon" | "after" | "end";

/** Reads one JSON text. `object`: it must be an object. */
export class JsonReader {
  /** Whether each list or object open is an object. */
  readonly #open = new Uint8Array(MAX_DEPTH);
  #depth = 0;
  #next: Next = "value";
  #wrong = false;
  /** What a piece ended within: a string, whose last escape may be unfinished (`#escape`), or a number or a word. */
  #inString = false;
  #isKey = false;
  #escape: string | undefined;
  #word = "";
  /** A string's last escape was the first half of a character: its second half must be the next. */
  #half = false;

  constructor(readonly object = false) {}

  /** Reads the next piece, which never ends within a character. False once the text can't be JSON the database stores. */
  push(piece: string): boolean {
    if (!this.#wrong) this.#wrong = !storable(piece) || !this.#read(piece);
    return !this.#wrong;
  }
  /** Whether the text, now at its end, is whole. */
  end(): boolean {
    return !this.#wrong && !this.#inString && this.#endWord() && this.#next === "end";
  }

  #read(text: string): boolean {
    const skip = (what: RegExp, from: number) => ((what.lastIndex = from), what.test(text), what.lastIndex);
    for (let at = 0; at < text.length;) {
      if (this.#escape !== undefined) {
        this.#escape += text[at++]!;
        if (this.#escape.length < (this.#escape.startsWith("u") ? 5 : 1)) continue;
        if (!this.#endEscape(this.#escape)) return false;
        this.#escape = undefined;
      } else if (this.#inString) {
        const to = skip(PLAIN, at);
        if (this.#half && (to > at || text[to] !== "\\")) return false;
        at = to;
        if (at === text.length) return true;
        const mark = text[at++]!;
        if (mark === "\\") this.#escape = "";
        else if (mark !== '"') return false;
        else {
          this.#inString = false;
          if (this.#isKey) this.#next = "colon";
          else this.#ended();
        }
      } else {
        const to = skip(WORD, at);
        if (to > at) {
          if (this.#word === "" && this.#next !== "value" && this.#next !== "item") return false;
          this.#word += text.slice(at, Math.min(to, at + MAX_WORD + 1));
          if (this.#word.length > MAX_WORD) return false;
          at = to;
          continue;
        }
        if (!this.#endWord()) return false;
        at = skip(SPACE, at);
        if (at < text.length && !WORD_START.test(text[at]!) && !this.#mark(text[at++]!)) return false;
      }
    }
    return true;
  }

  #endEscape(escape: string): boolean {
    if (!ESCAPE.test(escape)) return false;
    const code = escape.length === 5 ? Number.parseInt(escape.slice(1), 16) : -1;
    const second = code >= 0xdc00 && code <= 0xdfff;
    if (code === 0 || second !== this.#half) return false;
    this.#half = code >= 0xd800 && code <= 0xdbff;
    return true;
  }

  /** The number or word read, if any, now that something else follows. */
  #endWord(): boolean {
    if (this.#word === "") return true;
    const good = VALUE.test(this.#word) && !(this.object && this.#depth === 0);
    this.#word = "";
    this.#ended();
    return good;
  }

  #ended(): void {
    this.#next = this.#depth === 0 ? "end" : "after";
  }

  #mark(mark: string): boolean {
    const next = this.#next;
    const inObject = this.#depth > 0 && this.#open[this.#depth - 1] === 1;
    const takesValue = next === "value" || next === "item";
    switch (mark) {
      case '"':
        this.#isKey = next === "key" || next === "member";
        this.#inString = true;
        return this.#isKey || (takesValue && !(this.object && this.#depth === 0));
      case "{":
      case "[":
        if (!takesValue || this.#depth === MAX_DEPTH || (this.object && this.#depth === 0 && mark === "[")) return false;
        this.#open[this.#depth++] = mark === "{" ? 1 : 0;
        this.#next = mark === "{" ? "member" : "item";
        return true;
      case "}":
      case "]":
        if (this.#depth === 0 || inObject !== (mark === "}") || (next !== "after" && next !== (inObject ? "member" : "item"))) return false;
        this.#depth--;
        this.#ended();
        return true;
      case ",":
        this.#next = inObject ? "key" : "value";
        return next === "after";
      case ":":
        this.#next = "value";
        return next === "colon";
      default:
        return false;
    }
  }
}
const WORD_START = /[-+.\w]/;

/** Whether a whole text is JSON the database stores. */
export function isJson(text: string, object = false): boolean {
  const reader = new JsonReader(object);
  return reader.push(text) && reader.end();
}
