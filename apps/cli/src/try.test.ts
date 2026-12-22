import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { proxied, scrub, sweep } from "./try.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function demo(root: string, name: string, pid?: string) {
  mkdirSync(join(root, name));
  if (pid !== undefined) writeFileSync(join(root, name, "pid"), pid);
  return join(root, name);
}

test("sweep removes only the demos whose process is gone", () => {
  const root = mkdtempSync(join(tmpdir(), "sweep-"));
  roots.push(root);
  const gone = demo(root, "dispand-try-gone", "111");
  const live = demo(root, "dispand-try-live", "222");
  const unowned = demo(root, "dispand-try-nopid");
  const other = demo(root, "something-else", "111");
  expect(sweep(root, (pid) => pid === 222)).toEqual([gone]);
  expect([existsSync(gone), existsSync(live), existsSync(unowned), existsSync(other)]).toEqual([false, true, true, true]);
});

test("scrub drops the person's Dispand settings, telemetry and provider keys, nothing else", () => {
  const env = {
    DISPAND_SERVER: "x",
    dispand_token: "x",
    DATABASE_URL: "x",
    PORT: "1",
    HOST: "x",
    BETTER_AUTH_SECRET: "x",
    OTEL_EXPORTER_OTLP_ENDPOINT: "x",
    ANTHROPIC_API_KEY: "x",
    OPENAI_BASE_URL: "x",
    CLAUDE_CODE_OAUTH_TOKEN: "x",
    CODEX_HOME: "x",
    MISTRAL_API_KEY: "x",
    PATH: "/bin",
    HOME: "/Users/sam",
    TMPDIR: "/tmp",
  };
  scrub(env);
  expect(env).toEqual({ PATH: "/bin", HOME: "/Users/sam", TMPDIR: "/tmp" });
});

test("proxied sees Node's proxy support however it is turned on", () => {
  expect(proxied({}, [])).toBe(false);
  expect(proxied({ HTTP_PROXY: "http://proxy.example.com" }, [])).toBe(false);
  expect(proxied({ NODE_USE_ENV_PROXY: "1" }, [])).toBe(true);
  expect(proxied({ NODE_OPTIONS: "--max-old-space-size=4096 --use-env-proxy" }, [])).toBe(true);
  expect(proxied({ NODE_OPTIONS: '--require ./a.js "--use-env-proxy"' }, [])).toBe(true);
  expect(proxied({}, ["--use-env-proxy"])).toBe(true);
});
