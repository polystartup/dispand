import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";

// A fresh process, where Node's own fetch has already set up its bundled undici, as when the app's
// first outgoing call comes before this module loads: from then on, fetch runs on this package's undici.
test("fetch runs on the package's undici, the one that handles an idle HTTP/2 connection closing", () => {
  const module = new URL("./dispatcher.ts", import.meta.url);
  const undici = pathToFileURL(createRequire(module).resolve("undici")).href;
  const script = `
    await fetch("data:,first");
    await import(${JSON.stringify(module.href)});
    const { Agent, getGlobalDispatcher } = await import(${JSON.stringify(undici)});
    process.stdout.write(String(getGlobalDispatcher() instanceof Agent));
  `;
  expect(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" })).toBe("true");
});
