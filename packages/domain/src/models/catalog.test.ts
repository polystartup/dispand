import { expect, test } from "vitest";
import { listPrice } from "../spending/prices.ts";
import { CATALOG, classOf, MODEL_CLASSES } from "./catalog.ts";

test("every classed model has its list price", () => {
  for (const e of CATALOG.entries) expect(listPrice(e.provider, e.model).notSet, e.model).toBeUndefined();
});

test("each model is classed once, in a known class", () => {
  const models = CATALOG.entries.map((e) => e.model);
  expect(new Set(models).size).toBe(models.length);
  for (const e of CATALOG.entries) expect(MODEL_CLASSES).toContain(e.class);
});

test("classes match exact versions only", () => {
  expect(classOf("claude-opus-5-6")).toBe("premium");
  expect(classOf("claude-opus-5-5")).toBeNull();
  expect(classOf("claude-opus-5")).toBeNull();
  expect(classOf("gpt-6.2-astra")).toBeNull();
});
