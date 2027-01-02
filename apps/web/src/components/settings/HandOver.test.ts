import { expect, test } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { heldEnds } from "./HandOver.tsx";

test.each([
  [1, 0, "en", "the runner is unpaired"],
  [2, 0, "en", "the runners are unpaired"],
  [0, 1, "en", "the key is deleted"],
  [0, 3, "en", "the keys are deleted"],
  [1, 1, "en", "the runner is unpaired and the key deleted"],
  [2, 2, "en", "the runners are unpaired and the keys deleted"],
  [1, 2, "fr", "le runner est désappairé et les clés supprimées"],
])("a removed person's %i Private runners and %i Private harnesses end as said (%s)", (runners, harnesses, lng, said) => {
  expect(heldEnds({ runners, harnesses }, createI18n(lng as "en" | "fr").getFixedT(lng, "settings"))).toBe(said);
});
