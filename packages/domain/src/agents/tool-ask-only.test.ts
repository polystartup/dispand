import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

// What an agent may do with its tools' actions is read and written by `tool-ask.ts` alone, so one place decides which
// saved choice still holds. `agent_tools`, which any file may read, says only which tools an agent chose. `agent-print.ts` only
// hashes them, with all an agent is made of, and an export copies them into its encrypted file: neither decides anything with them.

const SRC = join(import.meta.dirname, "..");

test("only tool-ask.ts reads or writes what an agent may do with its tools", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => f.endsWith(".ts") && !/\.test\.ts$|test-support/.test(f));
  expect(files.filter((f) => readFileSync(join(SRC, f), "utf8").includes("agentToolDecisions")).sort()).toEqual([
    "agents/tool-ask.ts",
    "db/schema.ts",
    "engine/agent-print.ts",
    "exports/setup.ts",
    // As the archive has it: the owner of the workspace decided it there.
    "imports/write.ts",
  ]);
});
