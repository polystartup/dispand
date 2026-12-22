// Model classes: which model versions an agent's "Match tags" rule means by Frontier, Premium and the rest. Each
// entry is one exact version, as the provider's API names it and as Dispand sends it. A model listed nowhere can
// still be chosen by name (a fixed model) or by harness. Every entry has a row in `spending/prices.ts`.

/** The classes, from the most capable down: the order a rule's matches are listed in. */
export const MODEL_CLASSES = ["frontier", "premium", "standard", "economy", "lightweight"] as const;
export type ModelClass = (typeof MODEL_CLASSES)[number];

export type CatalogEntry = { model: string; provider: "anthropic" | "openai"; class: ModelClass };

/** The classes Dispand maintains, shipped with each release: nothing is fetched. */
export const CATALOG = {
  version: "2026-12-22",
  entries: [
    { model: "gpt-6.3-astra", provider: "openai", class: "frontier" },
    { model: "claude-fable-5-2", provider: "anthropic", class: "frontier" },
    { model: "claude-mythos-5-2", provider: "anthropic", class: "frontier" },
    { model: "claude-opus-5-5", provider: "anthropic", class: "premium" },
    { model: "gpt-6.2-sol", provider: "openai", class: "standard" },
    { model: "claude-sonnet-5-5", provider: "anthropic", class: "standard" },
    { model: "gpt-6.1-terra", provider: "openai", class: "economy" },
    { model: "gpt-6-luna", provider: "openai", class: "lightweight" },
    { model: "claude-haiku-5-5", provider: "anthropic", class: "lightweight" },
  ] satisfies CatalogEntry[] as readonly CatalogEntry[],
};

/** A model's class, matched exactly; null when the catalog doesn't class it. */
export const classOf = (model: string): ModelClass | null => CATALOG.entries.find((e) => e.model === model)?.class ?? null;
