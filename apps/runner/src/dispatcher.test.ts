import { Agent, getGlobalDispatcher } from "undici";
import { expect, test } from "vitest";

test("the runner's fetch runs on its own undici, the one that handles an idle HTTP/2 connection closing", async () => {
  await import("./dispatcher.ts");
  expect(getGlobalDispatcher()).toBeInstanceOf(Agent);
});
