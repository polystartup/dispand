// What a person reads before deciding must be all there is: a character that draws as nothing (or
// changes how the rest reads) is written out, never dropped, so what is approved is what is acted on.

/** Draws as nothing or reorders text: default-ignorable, format, control, unassigned, private-use, lone surrogate. */
const HIDDEN = String.raw`[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}]`;
/** Scripts whose spelling uses a zero-width joiner or non-joiner between letters. */
const JOINING = String.raw`[\p{Script_Extensions=Arabic}\p{Script_Extensions=Syriac}\p{Script_Extensions=Nko}\p{Script_Extensions=Mongolian}\p{Script_Extensions=Thaana}\p{Script_Extensions=Devanagari}\p{Script_Extensions=Bengali}\p{Script_Extensions=Gurmukhi}\p{Script_Extensions=Gujarati}\p{Script_Extensions=Oriya}\p{Script_Extensions=Tamil}\p{Script_Extensions=Telugu}\p{Script_Extensions=Kannada}\p{Script_Extensions=Malayalam}\p{Script_Extensions=Sinhala}\p{Script_Extensions=Myanmar}\p{Script_Extensions=Khmer}]`;
const PICTO = String.raw`\p{Extended_Pictographic}`;

// Kept as typed, each bounded by visible characters on both sides so no run of hidden ones rides on it:
// a line break or tab; a joiner between two letters of a joining script, or between two emoji; one
// emoji presentation selector after an emoji; one ideographic variation selector after a Han character;
// a subdivision flag's tag sequence. Anything else hidden is written out.
// Built from the constant parts above, never from input (a Semgrep false positive).
// nosemgrep
const SHOWN = new RegExp(
  [
    String.raw`[\n\t]|\r(?=\n)`,
    String.raw`(?<=${JOINING}\p{M}*)[\u200C\u200D](?=${JOINING})`,
    String.raw`(?<=${PICTO}[\p{Emoji_Modifier}\uFE0F]?)\u200D(?=${PICTO})`,
    String.raw`(?<=\p{Emoji})[\uFE0E\uFE0F]`,
    String.raw`(?<=\p{Script=Han})[\u{E0100}-\u{E01EF}]`,
    // The only subdivision flags emoji has: England, Scotland, Wales.
    String.raw`\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}`,
    `(${HIDDEN})`,
  ].join("|"),
  "gu",
);

/** `text` with every hidden character written out as `⟨U+E0041⟩`: what a person sees before deciding on it. */
export const visibleText = (text: string): string =>
  text.replace(SHOWN, (kept, hidden: string | undefined) =>
    hidden === undefined ? kept : `⟨U+${hidden.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`,
  );

/** `text` holds a character `visibleText` writes out. */
export const hasHiddenText = (text: string): boolean => visibleText(text) !== text;

/**
 * `value` with `visibleText` applied to every string in it, property names included: for showing it, never for
 * sending it back. Two names that read the same once written out are both kept, the later one numbered.
 */
export function visibleDeep<T>(value: T): T {
  if (typeof value === "string") return visibleText(value) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => visibleDeep(v)) as T;
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const names = new Set<string>();
  const entries = Object.entries(value as Record<string, unknown>).map(([k, v]) => {
    let name = visibleText(k);
    let n = 1;
    while (names.has(name)) name = `${visibleText(k)} (${++n})`;
    names.add(name);
    return [name, visibleDeep(v)];
  });
  return Object.fromEntries(entries) as T;
}

/** `text` as a string literal safe inside an HTML script element: no `<`, `>` or line separator left as is. */
const inlined = (text: string) => JSON.stringify(text).replace(/[<>\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** `visibleText` as a script for a page that can't import it (the connector's views). */
export const visibleTextScript = `const visibleText = (text) => text.replace(new RegExp(${inlined(SHOWN.source)}, "gu"), (kept, hidden) => hidden === undefined ? kept : "⟨U+" + hidden.codePointAt(0).toString(16).toUpperCase().padStart(4, "0") + "⟩");\n`;
