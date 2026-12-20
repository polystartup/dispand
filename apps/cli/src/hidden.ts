import { Stop } from "./runner.ts";

type Tty = NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };

/**
 * What is typed after `question` on a terminal, never echoed (raw mode): Enter ends it, Backspace erases,
 * Ctrl-U clears, Ctrl-C stops. Other control characters and escape sequences (arrows, paste brackets) are dropped.
 */
export function hiddenInput(stdin: Tty, stdout: NodeJS.WritableStream, question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY || !stdin.setRawMode) return reject(new Stop("The key is typed in a terminal: run this in one."));
    stdin.setRawMode(true);
    stdout.write(question);
    stdin.setEncoding("utf8");
    stdin.resume();
    let typed = "";
    // Inside an escape sequence: after ESC, after `ESC [` (CSI) or after `ESC O` (SS3).
    let escape: "" | "esc" | "csi" | "ss3" = "";
    const done = (then: () => void) => {
      stdin.off("data", onData);
      stdin.setRawMode!(false);
      stdin.pause();
      stdout.write("\n");
      then();
    };
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (c === "\u0003") return done(() => reject(new Stop("Stopped.")));
        if (c === "\r" || c === "\n") return done(() => resolve(typed.trim()));
        if (escape === "csi") {
          if (c >= "@" && c <= "~") escape = "";
          continue;
        }
        if (escape === "ss3") {
          escape = "";
          continue;
        }
        if (escape === "esc") {
          // ESC with any other character is a Meta key (Option-arrows send `ESC b`, `ESC f`): drop both.
          escape = c === "[" ? "csi" : c === "O" ? "ss3" : "";
          continue;
        }
        if (c === "\u001b") escape = "esc";
        else if (c === "\u0015") typed = "";
        else if (c === "\u007f" || c === "\b") typed = typed.slice(0, -1);
        else if (c >= " ") typed += c;
      }
    };
    stdin.on("data", onData);
  });
}
