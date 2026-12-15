import { expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { choicesFromLines } = await import("./NewFieldPopover.tsx");

test("each line is a choice with an id of its own, over plain HTTP too, where the browser has no randomUUID", () => {
  vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
    throw new TypeError("crypto.randomUUID is not a function");
  });
  const choices = choicesFromLines("New\n\n Done \nNew");
  expect(choices.map((c) => c.label)).toEqual(["New", "Done"]);
  for (const { id } of choices) expect(id).toMatch(/^c_[0-9a-f]{12}$/);
  expect(choices[0]!.id).not.toBe(choices[1]!.id);
});
