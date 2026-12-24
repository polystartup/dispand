import { storable } from "@dispand/runner-protocol";
import { z } from "zod";

// Pure: shared by the workflow model and the data modules, which the model imports, so it lives
// apart from both.

/**
 * Text that reaches a runner: within the protocol's bounds (prompts well under its `TEXT`, so
 * filled-in values have room) and storable (no NUL, no lone surrogate).
 */
export const StorableText = (max: number) => z.string().max(max).refine(storable, "contains a character Dispand can't store (NUL or a lone surrogate)");

/** An organization's or a workspace's name, as people type it. */
export const DisplayName = z.string().trim().min(1).pipe(StorableText(120));

export const MAX_PERSON_NAME = 200;
/** A person's name, as they type it. */
export const PersonName = z
  .string()
  .trim()
  .min(1)
  .max(MAX_PERSON_NAME)
  .refine((name) => !name.includes("\0"));

/** `s` made storable: NUL and lone surrogates become U+FFFD. */
export function storableText(s: string): string {
  return s.replaceAll("\u0000", "\uFFFD").toWellFormed();
}

/** `s` on one line, at most 255 characters: every control and line-breaking character becomes a space. How a file's name is shown to an agent. */
export function oneLine(s: string): string {
  // Cut first: `s` may be megabytes, and each character is replaced by one of its length.
  return [...s.slice(0, 255)]
    .map((c) => {
      const n = c.codePointAt(0)!;
      return n < 0x20 || (n >= 0x7f && n <= 0x9f) || n === 0x2028 || n === 0x2029 ? " " : c;
    })
    .join("");
}
