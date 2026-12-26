import { PassThrough, Readable } from "node:stream";
import { expect, test } from "vitest";
import { claudeTokenProblem, typedLine } from "./sign-in.ts";

const typed = (chunks: string[]) => typedLine("Token: ", Readable.from(chunks), new PassThrough());

test("what is typed is read up to its first line, or whole when the input ends without a newline", async () => {
  expect(await typed(["  sk-ant-oat01-abc  \n", "next\n"])).toBe("sk-ant-oat01-abc");
  expect(await typed(["sk-ant-oat01-", "abc"])).toBe("sk-ant-oat01-abc");
  expect(await typed([])).toBe("");
});

test("only a token from `claude setup-token` signs in; the browser's one-time code says where it goes", () => {
  expect(claudeTokenProblem("sk-ant-oat01-AbC_d-9")).toBeUndefined();
  expect(claudeTokenProblem("Ab3dE_f-g#h1J-kL")).toMatch(/one-time code from the browser: paste it into `claude setup-token`/);
  for (const other of ["", "sk-ant-api03-abc", "sk-ant-oat01-a b", "hello"])
    expect(claudeTokenProblem(other)).toMatch(/isn't a token from `claude setup-token`/);
});
