import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

// What a person may do beyond the floor is `can`'s to say (`permissions.ts`). Every other place that still asks whether
// someone is a manager is listed here, by file, with how many times and why: a new one is a choice to make here, not a
// copy of what its neighbour does.

const src = join(import.meta.dirname, "..");
const sources = readdirSync(src, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.ts$/.test(file) && !/(\.test|\.eval|test-support|upgrade-fixture)[^/]*\.ts$/.test(file) && !file.startsWith("evals/"))
  .sort();

/** A comparison with the manager role, or a helper that makes one. */
const ASKS = /(===|!==) "manager"|"manager" (===|!==)|\bmanages\(|\bisManager\(|eq\([\w.]+\.role, "manager"\)|includes\(.*"manager"/g;

const TABLES = "a managers-only table or run: the manager role until such tables take access lists";
const ROUTING = "who is told or asked (notices, stuck items, the addressee), which follows the permission it is about in a later change";
const PAGES = "a page's or a proposal's manager rights, which take the permission of each power and item in a later change";
const ROLE = "the role itself, as the rules on people read it";

const EXCUSED: Record<string, [number, string]> = {
  "connector/connect.ts": [1, ROUTING],
  "connector/grants.ts": [1, "a grant's end reason, a word of the Audit"],
  "data/table-access.ts": [2, TABLES],
  "data/tables.ts": [1, TABLES],
  "engine/addressee.ts": [2, ROUTING],
  "engine/consults.ts": [1, TABLES],
  "engine/discovery.ts": [1, ROUTING],
  "engine/routing.ts": [1, ROUTING],
  "pages/agent-acts.ts": [1, PAGES],
  "pages/budget-acts.ts": [1, PAGES],
  "pages/build.ts": [1, PAGES],
  "pages/invite-acts.ts": [1, PAGES],
  "pages/people-acts.ts": [1, PAGES],
  "pages/plugin-acts.ts": [1, PAGES],
  "pages/tool-acts.ts": [1, PAGES],
  "pages/use.ts": [1, PAGES],
  "pages/versions.ts": [2, PAGES],
  "platform/manager-steps.ts": [2, PAGES],
  "platform/proposals.ts": [3, PAGES],
  "platform/setup-inbox.ts": [1, ROUTING],
  "plugins/from-template.ts": [1, TABLES],
  "questions/answer.ts": [1, PAGES],
  "questions/procedures.ts": [1, ROUTING],
  "questions/receive.ts": [1, TABLES],
  "questions/stuck.ts": [4, ROUTING],
  "questions/waiting.ts": [1, TABLES],
  "rpc/context.ts": [3, TABLES],
  "spending/items.ts": [2, ROUTING],
  "workspace/access.ts": [1, TABLES],
  "workspace/authorize.ts": [3, ROLE],
  "workspace/people.ts": [3, ROLE],
  "workspace/permissions.ts": [3, ROLE],
};

test("role reads › every place that still asks for the manager role is listed with why", () => {
  const found = Object.fromEntries(
    sources.flatMap((file) => {
      const n = readFileSync(join(src, file), "utf8").match(ASKS)?.length ?? 0;
      return n ? [[file, n]] : [];
    }),
  );
  expect(found).toEqual(Object.fromEntries(Object.entries(EXCUSED).map(([file, [n]]) => [file, n])));
});
