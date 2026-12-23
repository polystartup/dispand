import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { clientFiles } from "./client-files.ts";

test("only the content-hashed files under /assets/ are cached for a year, compressed ones too, and a missing one is not", async () => {
  const dir = await mkdtemp(join(tmpdir(), "client-"));
  await mkdir(join(dir, "assets"));
  const script = "console.log('x');\n".repeat(200);
  for (const file of ["assets/index-Ab12Cd34.js", "sw.js", "index.html", "manifest.webmanifest"]) await writeFile(join(dir, file), script);
  const stack = clientFiles(dir);
  // The middleware in order, then the app (a 404 here) when none answers.
  const answer = async (path: string, headers: Record<string, string> = {}) => {
    const request = new Request(`http://app.test${path}`, { headers });
    const run = (i: number): Response | Promise<Response> =>
      i === stack.length ? new Response("from the app", { status: 404 }) : stack[i]!(request, () => run(i + 1));
    return run(0);
  };
  const cached = "max-age=31536000, immutable";
  expect((await answer("/assets/index-Ab12Cd34.js")).headers.get("cache-control")).toBe(cached);
  for (const encoding of ["br", "gzip"]) {
    const compressed = await answer("/assets/index-Ab12Cd34.js", { "accept-encoding": encoding });
    expect([compressed.headers.get("content-encoding"), compressed.headers.get("cache-control")]).toEqual([encoding, cached]);
  }
  for (const path of ["/sw.js", "/index.html", "/", "/manifest.webmanifest"]) {
    const plain = await answer(path);
    expect([path, plain.status, plain.headers.get("cache-control")]).toEqual([path, 200, null]);
  }
  const gone = await answer("/assets/index-Zz99.js");
  expect([gone.status, gone.headers.get("cache-control"), await gone.text()]).toEqual([404, null, "from the app"]);
});
