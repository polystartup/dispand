import { STARTERS } from "@dispand/domain/assistant/starters";
import { expect, test } from "vitest";
import en from "../locales/en/chat.json";
import fr from "../locales/fr/chat.json";

test("every ready-made setup has its title in English and French", () => {
  for (const words of [en, fr]) {
    const titles: Record<string, string> = words.readyMade;
    expect(Object.keys(titles).sort()).toEqual(STARTERS.map((s) => s.id).sort());
  }
});
