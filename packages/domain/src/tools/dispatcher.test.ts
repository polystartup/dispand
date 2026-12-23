import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { expect, test, vi } from "vitest";

const module = new URL("./dispatcher.ts", import.meta.url);
const undici = pathToFileURL(createRequire(module).resolve("undici")).href;

/** The dispatcher Node's fetch uses in a fresh process whose fetch set up Node's bundled undici before this module loaded. */
function dispatcherAfterLoad(env: NodeJS.ProcessEnv): string {
  const script = `
    await fetch("data:,first");
    await import(${JSON.stringify(module.href)});
    const { Agent, EnvHttpProxyAgent, getGlobalDispatcher } = await import(${JSON.stringify(undici)});
    const used = getGlobalDispatcher();
    process.stdout.write(used instanceof EnvHttpProxyAgent ? "proxy" : used instanceof Agent ? "agent" : "bundled");
  `;
  return execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env });
}

test("fetch runs on the package's undici, the one that handles an idle HTTP/2 connection closing", () => {
  const { NODE_USE_ENV_PROXY: _, NODE_OPTIONS: __, ...env } = process.env;
  expect(dispatcherAfterLoad(env)).toBe("agent");
});

test("this process's fetch runs on it too, through the proxy when Node's proxy support is on", async () => {
  const { Agent, EnvHttpProxyAgent, getGlobalDispatcher } = await import("undici");
  try {
    for (const [proxy, kind] of [
      ["", Agent],
      ["1", EnvHttpProxyAgent],
    ] as const) {
      vi.stubEnv("NODE_USE_ENV_PROXY", proxy);
      vi.stubEnv("NODE_OPTIONS", "");
      vi.resetModules();
      await import("./dispatcher.ts");
      expect(getGlobalDispatcher().constructor).toBe(kind);
    }
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
    await import("./dispatcher.ts");
  }
});

test("Node's proxy support, when on, stays on", () => {
  expect(dispatcherAfterLoad({ ...process.env, NODE_USE_ENV_PROXY: "1" })).toBe("proxy");
});
