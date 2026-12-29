import { and, eq, inArray } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { harnesses, modelPrices } from "../db/schema.ts";
import type { CloudKind } from "../harnesses/cloud.ts";

// What a model call costs: its tokens in four kinds, each times the model's rate. Rates are in
// millionths of a dollar per million tokens, so $4 per million tokens is 4_000_000.

export type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** A 1-hour cache write costs this many times the cache-write rate (Anthropic's list ratio: 2x input against 1.25x). */
export const HOUR_WRITE_FACTOR = 1.6;

type Provider = "anthropic" | "openai";
/** A list price, matched by model id anywhere in it, so a gateway's `anthropic/claude-…` counts too. `long`: the rates of a prompt above `above` tokens. */
type Listed = { provider: Provider; id: RegExp; rates: Rates; long?: { above: number; rates: Rates } };

const $ = (dollars: number) => Math.round(dollars * 1_000_000);
const rates = (input: number, output: number, cacheRead: number, cacheWrite: number): Rates => ({
  input: $(input),
  output: $(output),
  cacheRead: $(cacheRead),
  cacheWrite: $(cacheWrite),
});
/** An Anthropic model, `version` as in its id (`5-5`), and not a later minor version (`5` doesn't match `5-1`). */
const claude = (family: string, version: string) => new RegExp(`claude-${family}-${version}(?!\\d|-\\d(?!\\d))`, "i");
/** An OpenAI model: not a later version (`gpt-5` doesn't match `gpt-5.1`); its variants are listed before it. */
const gpt = (id: string) => new RegExp(`${id.replaceAll(".", "\\.")}(?![.\\d])`, "i");
// A cache write costs the input's rate, but on the models that list one (`writes`).
const openai = (id: string, input: number, cached: number | null, output: number, long?: [number, number | null, number]): Listed => ({
  provider: "openai",
  id: gpt(id),
  rates: rates(input, output, cached ?? input, input),
  ...(long ? { long: { above: 272_000, rates: rates(long[0], long[2], long[1] ?? long[0], long[0]) } } : {}),
});
/** GPT-5.6 and later: a cache write (its default 30-minute lifetime) costs 1.25 times the input, long prompts' too. */
const writes = (l: Listed): Listed => {
  const write = (r: Rates): Rates => ({ ...r, cacheWrite: Math.round(r.input * 1.25) });
  return { ...l, rates: write(l.rates), ...(l.long ? { long: { ...l.long, rates: write(l.long.rates) } } : {}) };
};
const anthropic = (family: string, version: string, r: Rates, long?: Listed["long"]): Listed => ({
  provider: "anthropic",
  id: claude(family, version),
  rates: r,
  ...(long ? { long } : {}),
});

/**
 * The providers' list prices, per million tokens: Anthropic's from platform.claude.com's pricing
 * page, as published on 2026-12-24, OpenAI's standard tier from developers.openai.com's, on 2026-12-19 (cache writes on 2026-12-29). First
 * match wins, so each model's variants come before it. A model missing here counts at its
 * provider's dearest rates: a CLI's new default model needs its row.
 */
export const LIST_PRICES: Listed[] = [
  anthropic("(?:fable|mythos)", "5-2", rates(8, 40, 0.2, 10)),
  anthropic("(?:fable|mythos)", "5-1", rates(10, 50, 0.25, 12.5)),
  anthropic("(?:fable|mythos)", "5", rates(10, 50, 1, 12.5)),
  anthropic("opus", "5-[56]", rates(4, 20, 0.2, 5)),
  anthropic("opus", "5", rates(5, 25, 0.5, 6.25)),
  anthropic("opus", "4-[5-8]", rates(5, 25, 0.5, 6.25)),
  anthropic("opus", "4(?:-1)?", rates(15, 75, 1.5, 18.75)),
  anthropic("sonnet", "5-[56]", rates(2, 10, 0.1, 2.5)),
  anthropic("sonnet", "5", rates(2, 10, 0.2, 2.5)),
  anthropic("sonnet", "4(?:-[56])?", rates(3, 15, 0.3, 3.75)),
  anthropic("haiku", "5-5", rates(0.1, 0.5, 0.01, 0.125), { above: 100_000, rates: rates(0.5, 2.5, 0.05, 0.625) }),
  anthropic("haiku", "4-5", rates(1, 5, 0.1, 1.25)),
  writes(openai("gpt-6.3-astra", 8, 0.4, 40, [16, 0.8, 60])),
  writes(openai("gpt-6.2-astra", 8, 0.4, 40, [16, 0.8, 60])),
  writes(openai("gpt-6.2-sol", 2, 0.1, 10, [4, 0.2, 15])),
  writes(openai("gpt-6.1-sol", 2, 0.1, 10, [4, 0.2, 15])),
  writes(openai("gpt-6.1-terra", 1, 0.05, 5, [2, 0.1, 7.5])),
  writes(openai("gpt-6-astra", 10, 1, 50, [20, 2, 75])),
  writes(openai("gpt-6-sol", 2, 0.2, 10, [4, 0.4, 15])),
  writes(openai("gpt-6-luna", 0.1, 0.01, 0.5, [0.2, 0.02, 0.75])),
  writes(openai("gpt-5.6-sol", 5, 0.5, 30, [10, 1, 45])),
  writes(openai("gpt-5.6-terra", 2, 0.2, 12, [4, 0.4, 18])),
  writes(openai("gpt-5.6-luna", 0.2, 0.02, 1.2, [0.4, 0.04, 1.8])),
  openai("gpt-5.5-pro", 30, null, 180, [60, null, 270]),
  openai("gpt-5.5", 5, 0.5, 30, [10, 1, 45]),
  openai("gpt-5.4-pro", 30, null, 180, [60, null, 270]),
  openai("gpt-5.4-mini", 0.75, 0.075, 4.5),
  openai("gpt-5.4-nano", 0.2, 0.02, 1.25),
  openai("gpt-5.4", 2.5, 0.25, 15, [5, 0.5, 22.5]),
  openai("gpt-5.2-pro", 21, null, 168),
  openai("gpt-5.2", 1.75, 0.175, 14),
  openai("gpt-5.1", 1.25, 0.125, 10),
  openai("gpt-5-mini", 0.25, 0.025, 2),
  openai("gpt-5-nano", 0.05, 0.005, 0.4),
  openai("gpt-5-pro", 15, null, 120),
  openai("gpt-5", 1.25, 0.125, 10),
  openai("gpt-4.1-mini", 0.4, 0.1, 1.6),
  openai("gpt-4.1", 2, 0.5, 8),
  openai("gpt-4o-mini", 0.15, 0.075, 0.6),
  openai("gpt-4o", 2.5, 1.25, 10),
  openai("o3-pro", 20, null, 80),
  { ...openai("o3", 2, 0.5, 8), id: /\bo3\b/i },
];

/** Each rate at its highest among `listed`: what a model with no price counts at. */
function dearest(listed: Listed[]): Rates {
  const max = (k: keyof Rates) => Math.max(...listed.map((l) => l.rates[k]));
  return { input: max("input"), output: max("output"), cacheRead: max("cacheRead"), cacheWrite: max("cacheWrite") };
}
const DEAREST = {
  anthropic: dearest(LIST_PRICES.filter((l) => l.provider === "anthropic")),
  openai: dearest(LIST_PRICES.filter((l) => l.provider === "openai")),
  any: dearest(LIST_PRICES),
};

/**
 * A model's price on a harness: `free` for an endpoint a manager said doesn't charge, `notSet` for a
 * model nobody priced, counted at the dearest rates: its provider's on an Anthropic or OpenAI
 * harness, the whole list's on an OpenAI-compatible one. `long`: the rates above a prompt length.
 */
export type Price = { rates: Rates; long?: Listed["long"]; free?: true; notSet?: true };

/** The list price of `model` on a harness of `kind`, with no manager's price. */
export function listPrice(kind: CloudKind, model: string): Price {
  // Some gateways write a Claude version with a dot (`claude-opus-4.8`), where its own id has a dash.
  const dashed = model.replace(/(\d)\.(?=\d)/g, "$1-");
  const listed = LIST_PRICES.find((l) => l.id.test(l.provider === "anthropic" ? dashed : model));
  if (listed) return { rates: listed.rates, ...(listed.long ? { long: listed.long } : {}) };
  return { rates: kind === "openai-compatible" ? DEAREST.any : DEAREST[kind], notSet: true };
}

/** The price of `model` on harness `harnessId`, read at use: a manager's, else the list's. */
export async function priceOf(db: Db | Tx, harness: { id: string; kind: CloudKind }, model: string): Promise<Price> {
  const [set] = await db
    .select()
    .from(modelPrices)
    .where(and(eq(modelPrices.harnessId, harness.id), eq(modelPrices.model, model)));
  return set ? managersPrice(set) : listPrice(harness.kind, model);
}

function managersPrice(set: typeof modelPrices.$inferSelect): Price {
  if (set.free) return { rates: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, free: true };
  return { rates: { input: set.inputMicros!, output: set.outputMicros!, cacheRead: set.cacheReadMicros!, cacheWrite: set.cacheWriteMicros! } };
}

/** `priceOf` for many models of the harnesses `harnessIds` of `kind`, from one read of their managers' prices. */
export async function pricesOf(db: Db | Tx, kind: CloudKind, harnessIds: string[]): Promise<(harnessId: string, model: string) => Price> {
  const set = harnessIds.length ? await db.select().from(modelPrices).where(inArray(modelPrices.harnessId, harnessIds)) : [];
  const byKey = new Map(set.map((s) => [`${s.harnessId}/${s.model}`, s]));
  return (harnessId, model) => {
    const one = byKey.get(`${harnessId}/${model}`);
    return one ? managersPrice(one) : listPrice(kind, model);
  };
}

/** Whether the endpoint of harness `harnessId` doesn't charge for `model` (none: the harness's own), read at use. */
export async function chargesNothing(db: Db | Tx, harnessId: string, model?: string | null): Promise<boolean> {
  const [free] = await db
    .select({ model: modelPrices.model })
    .from(modelPrices)
    .innerJoin(harnesses, eq(harnesses.id, modelPrices.harnessId))
    .where(
      and(eq(modelPrices.harnessId, harnessId), eq(modelPrices.free, true), model ? eq(modelPrices.model, model) : eq(modelPrices.model, harnesses.model)),
    );
  return !!free;
}

/** A call's tokens in the four kinds a price has: `input` is the uncached input, `cacheWrite1h` part of `cacheWrite`. */
export type Counts = { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number };

/**
 * What a call costs, in millionths of a dollar, rounded up. `calls`: how many calls `c` sums (a CLI's
 * report), all at the long rates when their average prompt is above the threshold, else none of them.
 */
export function costOf(price: Price, c: Counts, calls = 1): number {
  const prompt = c.input + c.cacheRead + c.cacheWrite;
  const r = price.long && prompt > price.long.above * calls ? price.long.rates : price.rates;
  const perMillion =
    c.input * r.input +
    c.output * r.output +
    c.cacheRead * r.cacheRead +
    (c.cacheWrite - c.cacheWrite1h) * r.cacheWrite +
    c.cacheWrite1h * r.cacheWrite * HOUR_WRITE_FACTOR;
  return Math.ceil(perMillion / 1_000_000);
}
