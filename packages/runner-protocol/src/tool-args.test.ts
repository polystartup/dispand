import { expect, test } from "vitest";
import { cutToolArgs, MAX_TOOL_ARG, MAX_TOOL_ARGS, ToolArg, toolArgs } from "./tool-args.ts";

test("a call's input becomes its arguments in order, the field saying what it does first", () => {
  expect(toolArgs({ description: "Run the tests", command: "pnpm test", timeout: 120000 })).toEqual([
    { name: "command", value: "pnpm test" },
    { name: "description", value: "Run the tests" },
    { name: "timeout", value: "120000" },
  ]);
  // Grep's pattern before its path; anything that isn't a string as JSON.
  expect(toolArgs({ path: "src", pattern: "TODO", flags: { i: true } })).toEqual([
    { name: "pattern", value: "TODO" },
    { name: "path", value: "src" },
    { name: "flags", value: '{\n  "i": true\n}' },
  ]);
  expect(toolArgs({ a: 1, b: undefined })).toEqual([{ name: "a", value: "1" }]);
  expect(toolArgs(["x"])).toEqual([{ name: "input", value: '[\n  "x"\n]' }]);
  expect(toolArgs(undefined)).toEqual([]);
  expect(toolArgs(null)).toEqual([]);
});

test("only so much of a call's input is ever written out: its first fields, deep or long values unindented", () => {
  const fields = Object.fromEntries(Array.from({ length: MAX_TOOL_ARGS + 5 }, (_, i) => [`a${i}`, i]));
  expect(toolArgs(fields).map((a) => a.name)).toEqual(Array.from({ length: MAX_TOOL_ARGS }, (_, i) => `a${i}`));
  // Indented, a value nested this deep would be several hundred times its size.
  let deep: unknown = [1];
  for (let i = 0; i < 1500; i++) deep = [deep];
  const [value] = toolArgs({ deep });
  expect(value!.value).toBe(JSON.stringify(deep));
});

test("arguments are cut to the protocol's bounds, a cut value marked, and made storable", () => {
  const many = Array.from({ length: MAX_TOOL_ARGS + 5 }, (_, i) => ({ name: `a${i}`, value: "v" }));
  expect(cutToolArgs(many)).toHaveLength(MAX_TOOL_ARGS);
  const [long] = cutToolArgs([{ name: "content", value: "x".repeat(MAX_TOOL_ARG + 1) }]);
  expect(long).toEqual({ name: "content", value: "x".repeat(MAX_TOOL_ARG), cut: true });
  expect(cutToolArgs([{ name: "a\u0000", value: "b\ud800c" }])).toEqual([{ name: "a�", value: "b�c" }]);
  // A cut that splits a surrogate pair leaves U+FFFD, still marked.
  const [split] = cutToolArgs([{ name: "emoji", value: "x".repeat(MAX_TOOL_ARG - 1) + "😀" }]);
  expect(split!.cut).toBe(true);
  expect(split!.value.at(-1)).toBe("�");
  for (const arg of [...cutToolArgs(many), long!, split!]) expect(ToolArg.safeParse(arg).success).toBe(true);
});
