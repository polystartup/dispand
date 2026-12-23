import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

// What an update's screen shows of what changed: the plugin's own words for its new version, when
// it has a changelog that names it. Plain text: the screen never renders it as markup.

/** A changelog read at most: past this, it isn't read. */
const MAX_CHANGELOG = 256 * 1024;
/** A section shown at most. */
const MAX_SECTION = 10_000;

const bare = (version: string) => version.trim().replace(/^v/i, "");

/** A heading's level (1 to 6) and text, or null for a line that isn't one. */
function heading(line: string): { level: number; text: string } | null {
  // `\S` after the spaces: with `\s+(.*)$`, a long run of spaces before a lone `\r` backtracks quadratically.
  const m = /^(#{1,6})\s+(\S.*)?$/.exec(line);
  return m ? { level: m[1]!.length, text: m[2] ?? "" } : null;
}

/** Whether a heading names this version: as a whole word, a leading v or brackets around it allowed. */
function names(text: string, version: string): boolean {
  const escaped = bare(version).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[\\s\\[(])v?${escaped}($|[\\s\\]),:])`, "i").test(text);
}

/** Each line's heading, or null: a heading inside a fenced code example is the example's, not the changelog's. */
function headingsOf(lines: string[]) {
  let fenced = false;
  return lines.map((line) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    return fenced ? null : heading(line);
  });
}

/** Where a heading's section ends: at the next heading of the same level or above. */
function sectionEnd(headings: ({ level: number } | null)[], start: number): number {
  let end = start + 1;
  while (end < headings.length && (headings[end] === null || headings[end]!.level > headings[start]!.level)) end++;
  return end;
}

/** The changelog's section for `version`: its heading and the lines up to the next heading of the same level or above, cut to what a screen shows. */
export function changelogSection(changelog: string, version: string): string | null {
  const lines = changelog.split(/\r?\n/);
  const headings = headingsOf(lines);
  const start = headings.findIndex((h) => h !== null && names(h.text, version));
  if (start < 0) return null;
  return lines.slice(start, sectionEnd(headings, start)).join("\n").trim().slice(0, MAX_SECTION);
}

/** What a reader of every version's notes since the installed one gets at most. */
const MAX_SINCE = 20_000;

/**
 * Every section after `installed`'s, up to and including `next`'s, newest first, as one text cut
 * to 20,000 characters by leaving out the oldest sections first (the newest alone is cut at its
 * end). The sections between are those of `next`'s level that lie between the two headings, in
 * whichever order the changelog lists them. With no heading for `installed`, `next`'s section
 * alone; with none for `next`, or the same version, null.
 */
export function changelogSince(changelog: string, installed: string | null, next: string): string | null {
  const lines = changelog.split(/\r?\n/);
  const headings = headingsOf(lines);
  const at = (version: string) => headings.findIndex((h) => h !== null && names(h.text, version));
  const to = at(next);
  if (to < 0) return null;
  const from = installed === null ? -1 : at(installed);
  if (from === to) return null;
  const level = headings[to]!.level;
  const starts =
    from < 0 ? [to] : headings.flatMap((h, i) => (h?.level === level && i >= Math.min(from, to) && i <= Math.max(from, to) && i !== from ? [i] : []));
  // Newest first: a changelog lists them newest first, or else oldest first.
  const ordered = from > to ? starts : starts.toReversed();
  const sectionAt = (i: number) => lines.slice(i, sectionEnd(headings, i)).join("\n").trim();
  let text = sectionAt(ordered[0]!).slice(0, MAX_SINCE);
  for (const i of ordered.slice(1)) {
    const section = sectionAt(i);
    if (text.length + 2 + section.length > MAX_SINCE) break;
    text += `\n\n${section}`;
  }
  return text;
}

/** A plugin's `CHANGELOG.md` at its root, as a regular file of a readable size; null otherwise. */
export async function readChangelog(root: string): Promise<string | null> {
  const path = join(root, "CHANGELOG.md");
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > MAX_CHANGELOG) return null;
    return new TextDecoder("utf-8", { fatal: true }).decode(await readFile(path));
  } catch {
    return null;
  }
}
