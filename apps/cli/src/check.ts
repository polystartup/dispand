// What a command checks before it changes anything: one list, each line printed as its check ends, every
// problem found at once. Plain words lead each line (ok, install, warning, problem), so the list reads
// without colour and to a screen reader; colour, where the terminal has it, only repeats them. Bundled
// into `bin.ts` too, which runs on any Node: it uses nothing newer than Node 12.
import { Stop } from "./stop.ts";

/** `install`: missing, and the command installs it once the person agrees; `warning` never stops. */
export type Status = "ok" | "install" | "warning" | "problem";
/** One line: what was found (and, when it falls short, what is needed); `fix`: the exact thing to do. */
export type Result = { status: Status; found: string; fix?: string };
/** Nothing when there is nothing to say (a leftover that isn't there); several lines when it checks several things. */
export type Check = () => Promise<Result | Result[] | undefined>;
/** Where the list goes: the terminal's width and colours, when it has them. */
export type Out = { say(text: string): void; width?: number | undefined; paint?: ((status: Status, text: string) => string) | undefined };

const LABEL = 9; // "problem" and two spaces

/** A command as a line shows it: never cut at its spaces, so it copies whole. */
export const command = (text: string) => text.split(" ").join("\u00a0");

/** `text` cut into lines of at most `width` characters, at spaces; a longer word (a URL, a command) keeps its line whole. */
export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  return [...lines, line];
}

/** A result as the list shows it: the label, then what was found and what to do, under it. */
export function format(result: Result, width = 80, paint = (_status: Status, text: string) => text): string {
  // Narrower than this, a terminal wraps the lines itself.
  const room = Math.max(width, 40) - 2 - LABEL;
  const lines = [...wrap(result.found, room), ...(result.fix ? wrap(result.fix, room) : [])];
  const label = `  ${paint(result.status, result.status)}${" ".repeat(LABEL - result.status.length)}`;
  return lines.map((line, i) => (i ? " ".repeat(2 + LABEL) : label) + line.split("\u00a0").join(" ")).join("\n");
}

/** The closing line when something stops the command. */
export function stopped(problems: number) {
  return `Nothing was changed: fix ${problems === 1 ? "the problem" : `the ${problems} problems`} above, then run this again.`;
}

/** Runs `checks` in order under `title`, each line said as it comes; stops (exit 1) after the last if any found a problem. */
export async function preflight(out: Out, title: string, checks: Check[], closing = stopped): Promise<void> {
  out.say(title);
  let problems = 0;
  for (const check of checks) {
    for (const result of [(await check()) ?? []].flat()) {
      // A terminal that doesn't say its width (0, as expect's) counts as 80 columns.
      out.say(format(result, Math.min(out.width || 80, 80), out.paint));
      if (result.status === "problem") problems++;
    }
  }
  if (problems) throw new Stop(closing(problems));
}
