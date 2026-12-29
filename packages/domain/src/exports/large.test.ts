// @module-tag long-running
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { CELL_LIMITS, MAX_FIELDS } from "../data/fields.ts";
import { closeDb, openDb } from "../db/client.ts";

/** Node drops types from a file, but compiles none of what TypeScript adds (`constructor(readonly …)`): each is compiled as it is loaded. */
const COMPILED = `
  import { readFileSync } from "node:fs";
  import { registerHooks } from "node:module";
  import { fileURLToPath } from "node:url";
  import ts from ${JSON.stringify(import.meta.resolve("@typescript/typescript6"))};
  const compilerOptions = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext };
  registerHooks({
    load: (url, context, next) =>
      url.startsWith("file:") && url.endsWith(".ts")
        ? { format: "module", shortCircuit: true, source: ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), { compilerOptions }).outputText }
        : next(url, context),
  });
`;
/** Node's heap in a container of 1 GB, of which the process keeps what the app uses (`test-support-large.ts`). */
const HEAP_MB = 536;

test("a workspace whose rows are as large as the product stores is exported in the heap a container of 1 GB leaves", async () => {
  const server = process.env.DISPAND_TEST_DATABASE_URL;
  let url = "pglite://memory";
  if (server) {
    const name = `dispand_test_large_${process.env.VITEST_POOL_ID ?? "0"}`;
    const db = await openDb(server);
    await db.execute(sql.raw(`drop database if exists ${name} with (force)`));
    await db.execute(sql.raw(`create database ${name}`));
    // Dropping a database this large takes longer than a hook's default 10 s on a busy runner.
    onTestFinished(async () => {
      await db.execute(sql.raw(`drop database if exists ${name} with (force)`));
      await closeDb(db);
    }, 600_000);
    url = Object.assign(new URL(server), { pathname: `/${name}` }).toString();
  }
  // The rows of one page of as many as there may be would be past the heap.
  const [rows, events] = [13, 1];
  const loader = `data:text/javascript,${encodeURIComponent(COMPILED)}`;
  // A process of its own: a worker's heap may pass its limit.
  const run = promisify(execFile)(process.execPath, [
    ...[`--max-old-space-size=${HEAP_MB}`, "--import", loader],
    ...[fileURLToPath(new URL("./test-support-large.ts", import.meta.url)), url, String(rows), String(events)],
  ]);
  onTestFinished(() => void run.child.kill());
  const written = JSON.parse((await run).stdout) as { rows: number; events: number };
  const cells = (MAX_FIELDS - 1) * CELL_LIMITS["long-text"] * 3;
  expect(written.rows).toBeGreaterThan(rows * cells);
  expect(written.events).toBeGreaterThan(2 * events * cells);
});
