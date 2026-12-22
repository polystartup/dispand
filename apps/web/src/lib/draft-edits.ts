/** A mail draft's fields as the person types them: recipients are one comma-separated line each. */
export type DraftFields = { to: string; cc: string; bcc: string; subject: string; body: string };

type Stored = { base: number; fields: DraftFields; at: number };
const key = (id: string, base: number) => `dispand:draft-edits:${id}:${base}`;
const prefix = (id: string) => `dispand:draft-edits:${id}:`;

/** The recipients of one field, as the person wrote them. */
export const parseRecipients = (text: string) =>
  text
    .split(/[,;\n]/)
    .map((a) => a.trim())
    .filter(Boolean);

/** What a version holds, as fields. */
export const fieldsOf = (content: { to: string[]; cc: string[]; bcc: string[]; subject: string; body: string }): DraftFields => ({
  to: content.to.join(", "),
  cc: content.cc.join(", "),
  bcc: content.bcc.join(", "),
  subject: content.subject,
  body: content.body,
});

/** Whether the fields say what `content` does: recipients as lists, so spacing alone is no edit. */
export function sameAs(fields: DraftFields, content: Parameters<typeof fieldsOf>[0]): boolean {
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  return (
    same(parseRecipients(fields.to), content.to) &&
    same(parseRecipients(fields.cc), content.cc) &&
    same(parseRecipients(fields.bcc), content.bcc) &&
    fields.subject === content.subject &&
    fields.body.trimEnd() === content.body.trimEnd()
  );
}

/** What this browser keeps for a draft that wasn't saved: the edits, the version they started from, and when. Nothing reaches the server. */
export function loadEdits(id: string): Stored | null {
  try {
    const found: Stored[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const name = localStorage.key(i);
      if (!name?.startsWith(prefix(id))) continue;
      const stored = JSON.parse(localStorage.getItem(name) ?? "null") as Stored | null;
      if (stored && typeof stored.base === "number" && stored.fields) found.push(stored);
    }
    return found.sort((a, b) => b.base - a.base)[0] ?? null;
  } catch {
    return null;
  }
}

/** Keeps the edits of the version `base`, replacing what was kept for the draft. */
export function keepEdits(id: string, base: number, fields: DraftFields): void {
  dropEdits(id);
  try {
    localStorage.setItem(key(id, base), JSON.stringify({ base, fields, at: Date.now() } satisfies Stored));
  } catch {
    // Storage full or refused: the edits stay on the page only.
  }
}

/** Forgets what was kept for the draft: saved or discarded. */
export function dropEdits(id: string): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const name = localStorage.key(i);
      if (name?.startsWith(prefix(id))) localStorage.removeItem(name);
    }
  } catch {
    // Nothing kept, nothing to forget.
  }
}
