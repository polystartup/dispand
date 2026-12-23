import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { previewDraft } from "../../plugins/setup-draft.ts";
import { router } from "../../rpc/router.ts";
import { ownerContext } from "../../runners/test-support.ts";
import { STARTERS } from "./index.ts";

// A ready-made setup is a promise that it works: each one must stay a draft Stem can propose as
// the product changes, and say what Stem asks and how the answers change it.

test.each(STARTERS.map((s) => [s.id, s] as const))("%s is a draft Stem can propose, its self-starting triggers off", (_, starter) => {
  const preview = previewDraft(starter.draft, () => "harness_1");
  if ("problems" in preview) throw new Error(JSON.stringify(preview.problems));
  expect(preview.drafted).toEqual([]);
  const triggers = preview.items.filter((i) => i.tool === "triggers_create").map((i) => i.input as { config: { kind: string }; enabled?: boolean });
  expect(triggers.length).toBeGreaterThan(0);
  for (const t of triggers) if (t.config.kind !== "manual") expect(t.enabled).not.toBe(true);
});

test.each(STARTERS.map((s) => [s.id, s] as const))("%s asks two or three questions, and its fit names every placeholder of its draft", (_, starter) => {
  expect(starter.id).toMatch(/^[a-z]+(-[a-z]+)*$/);
  expect(starter.questions.length).toBeGreaterThanOrEqual(2);
  expect(starter.questions.length).toBeLessThanOrEqual(3);
  const placeholders = new Set(JSON.stringify(starter.draft).match(/\[[a-z ]+\]/g));
  for (const p of placeholders) expect(starter.fit, p).toContain(p);
});

test("the ids are unique, and starters_get lists them and gives one whole", async () => {
  expect(new Set(STARTERS.map((s) => s.id)).size).toBe(STARTERS.length);
  const context = await ownerContext();
  const listed = await call(router.starters.get, {}, { context });
  expect("starters" in listed && listed.starters.map((s) => s.id)).toEqual(STARTERS.map((s) => s.id));
  expect(await call(router.starters.get, { id: "invoice-chaser" }, { context })).toMatchObject({
    starter: { id: "invoice-chaser", draft: { business: "Invoice chasing" } },
  });
  await expect(call(router.starters.get, { id: "nope" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});
