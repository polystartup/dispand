import { Agent, EnvHttpProxyAgent, getGlobalDispatcher } from "undici";
import { expect, test } from "vitest";

test("the runner's fetch runs on its own undici, the one that handles an idle HTTP/2 connection closing", async () => {
  await import("./dispatcher.ts");
  // The proxy agent when the tests run with Node's proxy support on.
  expect([Agent, EnvHttpProxyAgent].some((kind) => getGlobalDispatcher() instanceof kind)).toBe(true);
});
