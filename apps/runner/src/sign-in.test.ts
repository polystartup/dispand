import { PassThrough, Readable } from "node:stream";
import { expect, test } from "vitest";
import { claudeTokenProblem, tokenFromScreen, typedLine } from "./sign-in.ts";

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
  const screen = (...lines: string[]) => [at("Paste code here if prompted"), link, ...lines, "", at("Store this token securely.")].join("\r\r\n");
  expect(tokenFromScreen(screen(at("Your OAuth token (valid for 1 year):"), "", `\x1b[2G\x1b[1m${TOKEN}\x1b[22m`))).toBe(TOKEN);
  expect(tokenFromScreen(screen(`\x1b[2G${TOKEN.slice(0, 78)}`, `\x1b[2G${TOKEN.slice(78)}`))).toBe(TOKEN);
  expect(tokenFromScreen(screen(`Your OAuth token (valid for 1 year): ${TOKEN.slice(0, 40)}`, TOKEN.slice(40, 118), ""))).toBe(TOKEN);
  // The screen before the token, the one-time code typed in, a cancelled sign-in: no token.
  expect(tokenFromScreen(screen(at("> Xy12-ab_C#state-9Zq")))).toBeUndefined();
  expect(tokenFromScreen("")).toBeUndefined();
});
