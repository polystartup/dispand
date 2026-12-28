import { expect, test } from "vitest";
import { adoptsPushKeys } from "./keys.ts";

test("an install takes an archive's notification keys only when it holds no other workspace, at the address its browsers know", () => {
  expect(adoptsPushKeys({ alone: true, sameAddress: true })).toBe(true);
  expect(adoptsPushKeys({ alone: true, sameAddress: false })).toBe(false);
  expect(adoptsPushKeys({ alone: false, sameAddress: true })).toBe(false);
});
