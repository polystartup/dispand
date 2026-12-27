import { createInterface } from "node:readline";
import { Writable, type Readable } from "node:stream";

/**
 * The first line typed on `input` after `prompt`, trimmed, or what came before `input` ended without one. On a terminal
 * nothing typed or pasted is echoed: it is a secret.
 */
export async function typedLine(prompt: string, input: Readable & { isTTY?: boolean } = process.stdin, output: Writable = process.stderr): Promise<string> {
  // Readline echoes what it reads to its own output: this one drops it, and the prompt is all that shows. It takes the
  // terminal first, so nothing typed once the prompt is up is echoed by the terminal itself.
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = createInterface({ input, output: silent, terminal: input.isTTY === true });
  output.write(prompt);
  // `question` would never settle on an input that ends without a newline.
  const typed = await new Promise<string>((done) => rl.once("line", done).once("close", () => done("")));
  rl.close();
  output.write("\n");
  return typed.trim();
}

/** Why `token` can't be signed in with as Claude Code's, or undefined when it is a token from `claude setup-token`. */
export function claudeTokenProblem(token: string): string | undefined {
  // The one-time code its browser page shows (`code#state`) goes back into `claude setup-token`, which then prints the token.
  if (/^[\w-]+#[\w-]+$/.test(token))
    return "that is the one-time code from the browser: paste it into `claude setup-token` where it asks, then paste here the token it prints (it starts with sk-ant-oat)";
  if (!/^sk-ant-oat\d+-\S+$/.test(token)) return "that isn't a token from `claude setup-token`: the token it prints starts with sk-ant-oat";
  return undefined;
}
