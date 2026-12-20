import { Stop } from "./runner.ts";

type Tty = NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };

/** What is typed after `question` on a terminal, never echoed (raw mode): Enter ends it, Backspace erases, Ctrl-C stops. */
export function hiddenInput(stdin: Tty, stdout: NodeJS.WritableStream, question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY || !stdin.setRawMode) return reject(new Stop("The key is typed in a terminal: run this in one."));
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.resume();
    let typed = "";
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
        typed = c === "\u007f" || c === "\b" ? typed.slice(0, -1) : typed + c;
      }
    };
    stdin.on("data", onData);
  });
}
