import { PassThrough, Readable } from "node:stream";
import { expect, test } from "vitest";
import { claudeTokenProblem, typedLine } from "./sign-in.ts";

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
