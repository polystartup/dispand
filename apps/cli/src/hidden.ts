import { emitKeypressEvents } from "node:readline";
import { Stop } from "./runner.ts";

type Tty = NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };
type Key = { name?: string; ctrl?: boolean; meta?: boolean };

/**
 * What is typed after `question` on a terminal, never echoed (raw mode): Enter ends it, Backspace erases,
 * Ctrl-U clears, Ctrl-C stops. Other keys (arrows, Option-arrows, Escape, Tab) add nothing; a paste adds its text.
 * Node's readline parses the terminal's key sequences.
 */
export function hiddenInput(stdin: Tty, stdout: NodeJS.WritableStream, question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY || !stdin.setRawMode) return reject(new Stop("The key is typed in a terminal: run this in one."));
    stdin.setRawMode(true);
    stdout.write(question);
    emitKeypressEvents(stdin);
    stdin.resume();
    let typed = "";
    const done = (then: () => void) => {
      stdin.off("keypress", onKey);
      stdin.off("end", onEnd);
      stdin.off("error", onEnd);
      stdin.setRawMode!(false);
      stdin.pause();
      stdout.write("\n");
      then();
    };
    const onKey = (text: string | undefined, key: Key = {}) => {
      if (key.ctrl && key.name === "c") return done(() => reject(new Stop("Stopped.")));
      if (key.name === "return" || key.name === "enter") return done(() => resolve(typed.trim()));
      if (key.ctrl && key.name === "u") typed = "";
      else if (key.name === "backspace") typed = typed.slice(0, -1);
      else if (!key.ctrl && !key.meta && text?.length === 1 && text >= " " && text !== "\u007f") typed += text;
    };
    // The terminal closed before Enter: stop, the terminal restored.
    const onEnd = () => done(() => reject(new Stop("The key wasn't typed.")));
    stdin.on("keypress", onKey);
    stdin.once("end", onEnd);
    stdin.once("error", onEnd);
  });
}
