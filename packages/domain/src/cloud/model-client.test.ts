import { isDeepStrictEqual } from "node:util";
import { expect, test } from "vitest";
import { z } from "zod";
import { PLATFORM_TOOLS } from "../platform/tools.ts";
import { budgetContext, OMITTED_TEXT, strictCompatible, type ChatItem } from "./model-client.ts";

const strict = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });

test("a schema is sent as strict only when providers take it: closed objects, and no string format", () => {
  expect(strictCompatible(strict({ message: { type: "string" } }))).toBe(true);
  expect(strictCompatible({ type: "object", properties: { a: { type: "string" } }, required: [] })).toBe(false);
  // OpenAI refuses the whole request for a strict tool whose string has a format it doesn't know (`uri`).
  expect(strictCompatible(strict({ url: { type: "string", format: "uri" } }))).toBe(false);
  expect(strictCompatible(strict({ nested: strict({ url: { type: "string", format: "uri" } }) }))).toBe(false);
  // An object that says it only through `additionalProperties`, or in a type list, is an object as well.
  expect(strictCompatible({ additionalProperties: { type: "string" } })).toBe(false);
  expect(strictCompatible(strict({ either: { type: ["object", "null"], properties: {}, additionalProperties: { type: "string", minLength: 1 } } }))).toBe(
    false,
  );
  expect(strictCompatible(strict({ either: { type: ["object", "null"], additionalProperties: false, properties: {}, required: [] } }))).toBe(true);
});

test.each([
  { type: "string", minLength: 1 },
  { type: "string", maxLength: 500 },
  { type: "string", pattern: "^a" },
  { type: "integer", minimum: 0 },
  { type: "integer", maximum: 9 },
  { type: "number", exclusiveMinimum: 0 },
  { type: "number", exclusiveMaximum: 9 },
  { type: "number", multipleOf: 2 },
  { type: "array", items: { type: "string" }, minItems: 2 },
  { type: "array", items: { type: "string" }, maxItems: 9 },
  { type: "array", items: { type: "string" }, uniqueItems: true },
  { oneOf: [{ type: "string" }, { type: "null" }] },
  { type: "string", "x-order": 1 },
])("a schema with a keyword a provider may refuse isn't sent as strict, at any depth: %j", (field) => {
  expect(strictCompatible(strict({ field }))).toBe(false);
  expect(strictCompatible(strict({ list: { type: "array", items: strict({ field }) } }))).toBe(false);
  expect(strictCompatible(strict({ either: { anyOf: [field, { type: "null" }] } }))).toBe(false);
});

test("a field named like a keyword, and the words of an enum, don't keep a schema from strict mode", () => {
  const schema = strict({
    pattern: { type: "string" },
    maxItems: { type: ["integer", "null"] },
    kind: { type: "string", enum: ["a", "b"], description: "Its kind" },
  });
  expect(strictCompatible(schema)).toBe(true);
});

test("no tool of Dispand's with a URL in its input is sent as strict", () => {
  const add = PLATFORM_TOOLS.find((t) => t.name === "tools_add")!;
  expect(strictCompatible(z.toJSONSchema(add.input))).toBe(false);
});

const call = (...ids: string[]): ChatItem => ({
  role: "assistant",
  text: "",
  toolCalls: ids.map((id) => ({ id, name: "t", args: {} })),
  raw: ids.map((id) => ({ type: "tool_use", id })),
});
const result = (id: string, tokens: number): ChatItem => ({ role: "tool", callId: id, name: "t", result: "x".repeat(tokens * 3), isError: false });
const said = (text: string): ChatItem => ({ role: "user", text });
const pairs = (from: number, to: number, tokens = 1_000) =>
  Array.from({ length: to - from }, (_, i) => [call(`c${from + i}`), result(`c${from + i}`, tokens)]).flat();
const fit = (items: ChatItem[], budget: number) => budgetContext(items, { budget, system: "Be brief.", tools: [], pdf: true });
const omission: ChatItem = { role: "user", text: OMITTED_TEXT, omission: true };

/** Every tool result right after its call (or another result of the same call), and every call answered. */
function paired(items: ChatItem[]) {
  items.forEach((item, i) => {
    if (item.role === "tool") expect(["assistant", "tool"]).toContain(items[i - 1]?.role);
    if (item.role !== "assistant") return;
    const next = items.findIndex((x, j) => j > i && x.role !== "tool");
    const results = items.slice(i + 1, next === -1 ? undefined : next);
    expect(results.map((r) => r.role === "tool" && r.callId)).toEqual(item.toolCalls.map((c) => c.id));
  });
}

test("a history within the budget is sent whole", () => {
  const items = [said("task"), ...pairs(0, 3)];
  const sent = fit(items, 10_000);
  expect(sent.items).toBe(items);
  expect(sent.omitted).toBe(0);
});

test("a long history is cut from the oldest to within the budget: the task, the newest turns and tool pairs kept", () => {
  const items = [said("task"), ...pairs(0, 40)];
  const sent = fit(items, 10_000);
  expect(sent.tokens).toBeLessThanOrEqual(10_000);
  // The estimate is the one the whole history would get once cut.
  expect(fit(sent.items, Infinity).tokens).toBe(sent.tokens);
  expect(sent.items.slice(0, 2)).toEqual([said("task"), omission]);
  expect(sent.items.slice(-6)).toEqual(items.slice(-6));
  expect(sent.omitted).toBe(items.length - sent.items.length + 1);
  paired(sent.items);
});

test("the latest user message stays, with what came just before it left out too", () => {
  const items = [said("task"), ...pairs(0, 20), said("now this"), ...pairs(20, 40)];
  const sent = fit(items, 10_000);
  expect(sent.tokens).toBeLessThanOrEqual(10_000);
  expect(sent.items.slice(0, 4)).toEqual([said("task"), omission, said("now this"), omission]);
  expect(sent.items.at(-1)).toEqual(items.at(-1));
  paired(sent.items);
});

test("after Go on at the bound of model calls, a full context keeps the request being worked on, and the Go on", () => {
  const goOn: ChatItem = { role: "user", text: "Go on.", goOn: true };
  const items = [said("task"), ...pairs(0, 10), said("now this"), ...pairs(10, 60), goOn, ...pairs(60, 70)];
  const sent = fit(items, 10_000);
  expect(sent.tokens).toBeLessThanOrEqual(10_000);
  expect(sent.items.slice(0, 4)).toEqual([said("task"), omission, said("now this"), omission]);
  expect(sent.items).toContainEqual(goOn);
  paired(sent.items);
});

test("parallel tool calls stay with all their results", () => {
  const parallel = Array.from({ length: 10 }, (_, i) => [call(`a${i}`, `b${i}`), result(`a${i}`, 800), result(`b${i}`, 800)]).flat();
  const sent = fit([said("task"), ...parallel], 5_000);
  expect(sent.omitted).toBeGreaterThan(0);
  paired(sent.items);
});

test("what is always kept is sent as it is when even it passes the budget", () => {
  const items = [said("x".repeat(30_000)), call("c0"), result("c0", 20_000)];
  expect(fit(items, 1_000)).toMatchObject({ items, omitted: 0 });
});

test("the cut stays where it is from one call to the next until the history grows by a quarter of the budget", () => {
  let moves = 0;
  let previous: ChatItem[] = [];
  for (let n = 15; n <= 40; n++) {
    const sent = fit([said("task"), ...pairs(0, n)], 10_000);
    expect(sent.tokens).toBeLessThanOrEqual(10_000);
    if (previous.length && !isDeepStrictEqual(sent.items.slice(0, previous.length), previous)) moves++;
    previous = sent.items;
  }
  // 26 calls, each a turn of about a tenth of the budget: the cut moves about every third.
  expect(moves).toBeGreaterThan(0);
  expect(moves).toBeLessThanOrEqual(10);
});

test("a file counts as what is sent of it, not its bytes", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Uint8Array(3_000_000)]);
  const sent = fit([{ role: "user", text: "look", files: [{ id: "f", name: "a.png", bytes: png }] }], 20_000);
  expect(sent.omitted).toBe(0);
  expect(sent.tokens).toBeLessThan(10_000);
});
