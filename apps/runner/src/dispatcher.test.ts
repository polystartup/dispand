import { afterEach, expect, test, vi } from "vitest";
import { Agent, EnvHttpProxyAgent, getGlobalDispatcher } from "undici";

/** The dispatcher the runner's fetch uses once `dispatcher.ts` has run with `proxy` as NODE_USE_ENV_PROXY. */
async function dispatcherWith(proxy: string) {
  vi.stubEnv("NODE_USE_ENV_PROXY", proxy);
  vi.stubEnv("NODE_OPTIONS", "");
  vi.resetModules();
  await import("./dispatcher.ts");
  return getGlobalDispatcher();
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  await import("./dispatcher.ts");
});

test("the runner's fetch runs on its own undici, the one that handles an idle HTTP/2 connection closing", async () => {
  const used = await dispatcherWith("");
  expect(used).toBeInstanceOf(Agent);
  expect(used).not.toBeInstanceOf(EnvHttpProxyAgent);
});

test("Node's proxy support, when on, stays on", async () => {
  expect(await dispatcherWith("1")).toBeInstanceOf(EnvHttpProxyAgent);
});
