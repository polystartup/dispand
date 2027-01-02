import { spawn } from "node:child_process";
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

// oxlint-disable-next-line no-control-regex -- escape codes are what these read past: links and queries,
const LINKS = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g; // NOSONAR: escape codes are what it reads past
// oxlint-disable-next-line no-control-regex -- a cursor move forward, which stands for spaces,
const CURSOR_FORWARD = /\x1b\[[\d;]*[CG]/g; // NOSONAR: as above
// oxlint-disable-next-line no-control-regex -- and every other code and control character but the newline.
const OTHER_CODES = /\x1b\[[\d;?>=<]*[A-Za-z~]|\x1b[()][\dA-Z]|\x1b[78=>]|[\x00-\x09\x0b-\x1f]/g; // NOSONAR: as above

/**
 * The token a `claude setup-token` screen shows, or undefined: read only between the line that introduces it and the one
 * that follows it, the last time they were drawn. Claude Code draws with escape codes, moving the cursor between words,
 * and breaks a line too long for the terminal's width: the token goes on through the next lines made of token
 * characters alone. A screen drawn otherwise gives no token, and the person pastes it instead.
 */
export function tokenFromScreen(screen: string): string | undefined {
  const text = screen.replaceAll(LINKS, "").replaceAll(CURSOR_FORWARD, " ").replaceAll(OTHER_CODES, "").replaceAll(/ +/g, " ");
  const start = text.lastIndexOf("Your OAuth token (valid for");
  const end = text.indexOf("Store this token securely", start);
  if (start < 0 || end < 0) return undefined;
  const lines = text
    .slice(start, end)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const at = lines.findIndex((line) => TOKEN_END.test(line));
  if (at < 0) return undefined;
  let token = TOKEN_END.exec(lines[at]!)![0];
  for (const line of lines.slice(at + 1)) {
    if (!/^[\w-]+$/.test(line)) break;
    token += line;
  }
  return token;
}

const TOKEN_END = /sk-ant-oat\d+-[\w-]+$/;

/**
 * Runs `command` on this terminal through util-linux `script` (at the path `script`), which gives it a pseudo-terminal of the terminal's
 * size: what it shows goes to `output` as it comes, and is kept in memory only (the typescript goes to /dev/null).
 * Its exit code and what it showed.
 */
export function onTerminal(
  script: string,
  command: string[],
  env: NodeJS.ProcessEnv,
  output: Writable = process.stdout,
): Promise<{ code: number; screen: string }> {
  const quoted = command.map((arg) => `'${arg.replaceAll("'", String.raw`'\''`)}'`).join(" ");
  const child = spawn(script, ["-q", "-e", "-c", quoted, "/dev/null"], { env, stdio: ["inherit", "pipe", "inherit"] });
  const shown: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => {
    output.write(chunk);
    shown.push(chunk);
  });
  const screen = () => Buffer.concat(shown).toString("utf8");
  return new Promise((done) =>
    child.once("error", () => done({ code: 1, screen: screen() })).once("close", (code) => done({ code: code ?? 1, screen: screen() })),
  );
}
