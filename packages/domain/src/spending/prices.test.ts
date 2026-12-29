import { expect, test } from "vitest";
import { call } from "@orpc/server";
import { modelPrices } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { countsOf } from "./ledger.ts";
import { costOf, listPrice, priceOf } from "./prices.ts";

test("Anthropic's cache reads and writes are priced once, not inside input", () => {
  // As the client reports it: 1,000 input tokens of which 600 read from the cache and 300 written, 100 of those for an hour.
  const c = countsOf({ input: 1000, output: 50, cacheRead: 600, cacheWrite: 300, cacheWrite1h: 100 });
  expect(c).toEqual({ input: 100, output: 50, cacheRead: 600, cacheWrite: 300, cacheWrite1h: 100 });
  // Opus 5.5: $4 in, $20 out, $0.20 cache read, $5 cache write, an hour's write at 1.6 times that.
  // In millionths of a dollar: 100 × 4 + 50 × 20 + 600 × 0.2 + 200 × 5 + 100 × 8.
  expect(costOf(listPrice("anthropic", "claude-opus-5-5"), c)).toBe(3320);
});

test("OpenAI's cached input is priced as a cache read", () => {
  const c = countsOf({ input: 1000, output: 100, cacheRead: 800 });
  // GPT-5.4: $2.50 in, $0.25 cached, $15 out.
  // 200 × 2.5 + 800 × 0.25 + 100 × 15.
  expect(costOf(listPrice("openai", "gpt-5.4"), c)).toBe(2200);
});

test("GPT-6.3 Astra, Codex's default model, is priced at OpenAI's list, its long prompts too", () => {
  const astra = listPrice("openai", "gpt-6.3-astra");
  // $8 in, $0.40 cached, $40 out: 4,000 × 8 + 36,000 × 0.4 + 800 × 40.
  expect(costOf(astra, countsOf({ input: 40_000, output: 800, cacheRead: 36_000 }))).toBe(78_400);
  // Above 272,000 tokens, $16, $0.80 and $60: 20,000 × 16 + 280,000 × 0.8 + 1000 × 60.
  expect(costOf(astra, countsOf({ input: 300_000, output: 1000, cacheRead: 280_000 }))).toBe(604_000);
  // A cache write at its 30-minute rate, $10, and $20 above 272,000 tokens.
  expect([astra.rates.cacheWrite, astra.long?.rates.cacheWrite]).toEqual([10e6, 20e6]);
});

test("the models Claude Code and Codex offer have a list price, so none counts at the dearest rates", () => {
  // As of 2026-12-29: Claude Code's current models, and those Codex lists but gpt-reserve and codex-auto-review, which OpenAI doesn't price.
  const offered = [
    ...["claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"].map(
      (m) => ["anthropic", m] as const,
    ),
    ...[
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
    ].map((m) => ["openai", m] as const),
  ];
  expect(offered.filter(([kind, model]) => listPrice(kind, model).notSet)).toEqual([]);
  expect(listPrice("openai", "gpt-5.6-sol").rates).toMatchObject({ input: 5e6, cacheRead: 0.5e6, output: 30e6 });
  // From GPT-5.6 on, a cache write is listed at 1.25 times the input (its 30-minute write), not at the input.
  for (const [kind, model] of offered.filter(([kind]) => kind === "openai")) {
    const { rates, long } = listPrice(kind, model);
    expect([rates.cacheWrite, long?.rates.cacheWrite], model).toEqual([rates.input * 1.25, long!.rates.input * 1.25]);
  }
});

test("a long prompt is priced at the model's long-context rates", () => {
  const short = countsOf({ input: 100_000, output: 0 });
  const long = countsOf({ input: 100_001, output: 0 });
  expect(costOf(listPrice("anthropic", "claude-haiku-5-5"), short)).toBe(10_000);
  // Above 100,000 tokens, $0.50 instead of $0.10, rounded up to a millionth.
  expect(costOf(listPrice("anthropic", "claude-haiku-5-5"), long)).toBe(50_001);
});

test("a report that sums several calls takes the long-context rates only when its prompt per call is above the threshold (#785)", () => {
  const haiku = listPrice("anthropic", "claude-haiku-5-5");
  // 8 calls of 30,000 tokens each: 240,000 in all, though none of them was long.
  const eight = countsOf({ input: 240_000, output: 800 });
  // $0.10 in, $0.50 out; as one call (an older runner's report): $0.50 in, $2.50 out.
  expect(costOf(haiku, eight, 8)).toBe(24_000 + 400);
  expect(costOf(haiku, eight)).toBe(120_000 + 2000);
  // 2 calls of 120,000: each long, as is all of it.
  expect(costOf(haiku, eight, 2)).toBe(120_000 + 2000);
  // At the threshold on average, not above it: 3 calls of 100,000, then a token more.
  expect(costOf(haiku, countsOf({ input: 300_000, output: 0 }), 3)).toBe(30_000);
  expect(costOf(haiku, countsOf({ input: 300_001, output: 0 }), 3)).toBe(150_001);
});

test("model ids match their own version, dated or behind a gateway", () => {
  const input = (kind: "anthropic" | "openai", model: string) => listPrice(kind, model).rates.input / 1_000_000;
  expect(input("anthropic", "claude-opus-4-1-20250805")).toBe(15);
  expect(input("anthropic", "claude-opus-4-5-20251101")).toBe(5);
  expect(input("anthropic", "claude-haiku-4-5-20251001")).toBe(1);
  expect(input("anthropic", "anthropic/claude-sonnet-5-5")).toBe(2);
  expect(input("anthropic", "claude-fable-5")).toBe(10);
  expect(input("anthropic", "claude-fable-5-2")).toBe(8);
  expect(input("openai", "gpt-5-mini")).toBe(0.25);
  expect(input("openai", "gpt-5.1")).toBe(1.25);
  expect(input("openai", "gpt-5")).toBe(1.25);
  expect(input("openai", "gpt-4o-mini-2024-07-18")).toBe(0.15);
  expect(input("openai", "o3-pro")).toBe(20);
});

test("a gateway that writes a Claude version with a dot gets that version's own row", () => {
  const usd = (model: string) => {
    const { rates, notSet } = listPrice("openai-compatible", model);
    return notSet ? "not set" : `${rates.input / 1e6}/${rates.output / 1e6}`;
  };
  expect(usd("anthropic/claude-opus-4.8")).toBe("5/25");
  expect(usd("anthropic/claude-opus-4.5")).toBe("5/25");
  expect(usd("anthropic/claude-opus-4.1")).toBe("15/75");
  expect(usd("anthropic/claude-opus-4")).toBe("15/75");
  expect(usd("anthropic/claude-fable-5.2")).toBe("8/40");
  expect(usd("anthropic/claude-opus-5.5")).toBe("4/20");
  expect(usd("anthropic/claude-haiku-4.5")).toBe("1/5");
  // A version the list doesn't have takes no other version's price.
  expect(usd("anthropic/claude-opus-5.9")).toBe("not set");
  expect(usd("openai/gpt-5.1")).toBe("1.25/10");
});

test("Opus 5.6 and Sonnet 5.6 have their own rows", () => {
  expect(listPrice("anthropic", "claude-opus-5-6")).toEqual({ rates: { input: 4e6, output: 20e6, cacheRead: 2e5, cacheWrite: 5e6 } });
  expect(listPrice("anthropic", "claude-sonnet-5-6")).toEqual({ rates: { input: 2e6, output: 10e6, cacheRead: 1e5, cacheWrite: 2.5e6 } });
});

test("an unpriced id counts at its provider's dearest rates, or the list's on an OpenAI-compatible harness, flagged", () => {
  expect(listPrice("anthropic", "claude-custom")).toEqual({ notSet: true, rates: { input: 15e6, output: 75e6, cacheRead: 1.5e6, cacheWrite: 18.75e6 } });
  expect(listPrice("openai", "my-tuned-model")).toEqual({ notSet: true, rates: { input: 30e6, output: 180e6, cacheRead: 30e6, cacheWrite: 30e6 } });
  expect(listPrice("openai-compatible", "llama-4")).toEqual({ notSet: true, rates: { input: 30e6, output: 180e6, cacheRead: 30e6, cacheWrite: 30e6 } });
  expect(listPrice("anthropic", "claude-opus-5-5").notSet).toBeUndefined();
});

test("a manager's price replaces the list's, and an endpoint that doesn't charge prices at $0", async () => {
  const context = await ownerContext();
  const local = await call(
    router.harnesses.create,
    { type: "cloud", name: "Local", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "llama-4", systemPrompt: "" } as never,
    { context },
  );
  const harness = { id: local.id, kind: "openai-compatible" as const };
  const c = countsOf({ input: 1000, output: 1000 });
  expect(await priceOf(context.db, harness, "llama-4")).toMatchObject({ notSet: true });

  await context.db.insert(modelPrices).values({ harnessId: local.id, model: "llama-4", free: true });
  const free = await priceOf(context.db, harness, "llama-4");
  expect(free).toMatchObject({ free: true });
  expect(costOf(free, c)).toBe(0);

  // A paid price has its four rates.
  await expect(context.db.insert(modelPrices).values({ harnessId: local.id, model: "llama-4-half", inputMicros: 1e6 })).rejects.toThrow();
  await context.db
    .insert(modelPrices)
    .values({ harnessId: local.id, model: "llama-4-big", inputMicros: 1e6, outputMicros: 2e6, cacheReadMicros: 1e5, cacheWriteMicros: 1e6 });
  expect(costOf(await priceOf(context.db, harness, "llama-4-big"), c)).toBe(1000 + 2000);
});
