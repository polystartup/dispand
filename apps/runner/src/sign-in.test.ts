import { PassThrough, Readable } from "node:stream";
import { expect, test } from "vitest";
import { claudeTokenProblem, onTerminal, tokenFromScreen, typedLine } from "./sign-in.ts";

const typed = (chunks: string[]) => typedLine("Token: ", Readable.from(chunks), new PassThrough());

test("what is typed is read up to its first line, or whole when the input ends without a newline", async () => {
  expect(await typed(["  sk-ant-oat01-abc  \n", "next\n"])).toBe("sk-ant-oat01-abc");
  expect(await typed(["sk-ant-oat01-", "abc"])).toBe("sk-ant-oat01-abc");
  expect(await typed([])).toBe("");
});

test("on a terminal what is typed or pasted is never echoed: only the prompt shows", async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const output = Object.assign(new PassThrough(), { isTTY: true });
  const shown: string[] = [];
  output.on("data", (chunk) => shown.push(String(chunk)));
  const line = typedLine("Token: ", input, output);
  input.write("sk-ant-oat01-secret");
  input.write("\r");
  expect(await line).toBe("sk-ant-oat01-secret");
  expect(shown.join("")).toBe("Token: \n");
});

test("only a token from `claude setup-token` signs in; the browser's one-time code says where it goes", () => {
  expect(claudeTokenProblem("sk-ant-oat01-AbC_d-9")).toBeUndefined();
  expect(claudeTokenProblem("Ab3dE_f-g#h1J-kL")).toMatch(/one-time code from the browser: paste it into `claude setup-token`/);
  for (const other of ["", "sk-ant-api03-abc", "sk-ant-oat01-a b", "hello"])
    expect(claudeTokenProblem(other)).toMatch(/isn't a token from `claude setup-token`/);
});

const TOKEN = `sk-ant-oat01-${"Ab1_-".repeat(18)}xyzAA`;

test("the token is read off Claude's screen: escape codes dropped, cursor moves as spaces, a line the terminal's width broke joined", () => {
  const link = "\x1b]8;id=a;https://claude.ai/oauth/authorize?x\x07https://claude.ai/oauth/authorize?x\x1b]8;;\x07";
  const at = (text: string) =>
    text
      .split(" ")
      .map((word, i) => `\x1b[${2 + i * 6}G${word}`)
      .join("");
  const intro = at("Your OAuth token (valid for 1 year):");
  const screen = (...lines: string[]) =>
    [at("Paste code here if prompted"), link, ...lines, "", at("Store this token securely. You won't be able to see it again.")].join("\r\r\n");
  expect(tokenFromScreen(screen(intro, "", `\x1b[2G\x1b[1m${TOKEN}\x1b[22m`))).toBe(TOKEN);
  expect(tokenFromScreen(screen(intro, `\x1b[2G${TOKEN.slice(0, 78)}`, `\x1b[2G${TOKEN.slice(78)}`))).toBe(TOKEN);
  // Indented, with a blank line between its parts, on the introducing line, or with a line of words after it.
  expect(tokenFromScreen(screen(intro, `    ${TOKEN.slice(0, 60)}`, "", `    ${TOKEN.slice(60)}`))).toBe(TOKEN);
  expect(tokenFromScreen(screen(`Your OAuth token (valid for 1 year): ${TOKEN.slice(0, 40)}`, TOKEN.slice(40)))).toBe(TOKEN);
  expect(tokenFromScreen(screen(intro, TOKEN, "", at("You can revoke it later at https://claude.ai/settings")))).toBe(TOKEN);
  // Drawn twice: the last drawing counts.
  expect(tokenFromScreen(screen(intro, "sk-ant-oat01-first", "", at("Store this token securely."), intro, TOKEN))).toBe(TOKEN);
  // The screen before the token, the one-time code typed in, a cancelled sign-in, a token outside its lines: no token.
  expect(tokenFromScreen(screen(at("> Xy12-ab_C#state-9Zq")))).toBeUndefined();
  expect(tokenFromScreen(`${TOKEN}\r\n`)).toBeUndefined();
  expect(tokenFromScreen(screen(intro).replace("Store this token", "Keep it"))).toBeUndefined();
  expect(tokenFromScreen("")).toBeUndefined();
});

test.skipIf(process.platform !== "linux")("a command on the terminal shows as it comes, and its screen and exit code come back", async () => {
  const output = new PassThrough();
  const passed: string[] = [];
  output.on("data", (chunk) => passed.push(String(chunk)));
  const ran = await onTerminal("script", ["sh", "-c", 'printf "it\'s shown"; exit 3'], process.env, output);
  expect(ran.code).toBe(3);
  expect(ran.screen).toContain("it's shown");
  expect(passed.join("")).toBe(ran.screen);
});
