import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

/** The first line typed on `input` after `prompt`, trimmed, or what came before `input` ended without one. */
export async function typedLine(prompt: string, input: Readable = process.stdin, output: Writable = process.stderr): Promise<string> {
  const rl = createInterface({ input, output });
  rl.setPrompt(prompt);
  rl.prompt();
  // `question` would never settle on an input that ends without a newline.
  const typed = await new Promise<string>((done) => rl.once("line", done).once("close", () => done("")));
  rl.close();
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
