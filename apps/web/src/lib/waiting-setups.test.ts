import { expect, test, vi } from "vitest";

vi.mock("./api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { rereadAfter } = await import("./waiting-setups.ts");

test("a setup is read again only while it waits for a model or a runner, which may connect elsewhere", () => {
  const setup = (...kinds: string[]) => ({ steps: kinds.map((kind) => ({ kind })) });
  expect(rereadAfter([])).toBe(false);
  expect(rereadAfter([setup("tool-sign-in"), setup()])).toBe(false);
  for (const kind of ["harness", "runner", "set-up"]) expect(rereadAfter([setup("tool-sign-in"), setup("tool-settings", kind)]), kind).toBe(10_000);
});
