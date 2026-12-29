import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

// Who may open an agent or a trigger is `accessible`'s to say (`check.ts`), and `openAgent` and `openTrigger` ask it. Every
// other file that reads their `access` column is listed here with what it asks, until each asks the check instead: a new
// one is a choice to make here, not a copy of what its neighbour does.

const src = join(import.meta.dirname, "..");
const sources = readdirSync(src, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.ts$/.test(file) && !/(\.test|\.eval|test-support|upgrade-fixture)[^/]*\.ts$/.test(file) && !file.startsWith("evals/"))
  .sort();

/** The files that name the column, as the schema's tables are imported everywhere (under their own names). */
const readers = () => sources.filter((file) => file !== "db/schema.ts" && /\b(agents|triggers)\.access\b/.test(readFileSync(join(src, file), "utf8")));

const EVERYONE = "whether everyone may see it: its name, what it shows, counts or spends, or what a plugin, a page or a proposal may use";
const OWN = "a person's own private one, as its owner reads or makes it";
const CARRIED = "carries the column to what decides, in the code that reads it";

const EXCUSED: Record<string, string> = {
  "agents/access.ts": OWN,
  "agents/chat-trigger.ts": OWN,
  "agents/consults.ts": CARRIED,
  "data/tables.ts": EVERYONE,
  "engine/engine.ts": CARRIED,
  "engine/poll-retry.ts": CARRIED,
  "engine/problems.ts": EVERYONE,
  "engine/source-waits.ts": CARRIED,
  "jobs/procedures.ts": CARRIED,
  "pages/acts.ts": EVERYONE,
  "pages/agent-acts.ts": EVERYONE,
  "pages/budget-acts.ts": EVERYONE,
  "pages/reads.ts": CARRIED,
  "pages/timeline-read.ts": EVERYONE,
  "pages/trigger-events-read.ts": EVERYONE,
  "pages/versions.ts": EVERYONE,
  "pages/work-list-read.ts": EVERYONE,
  "platform/proposals.ts": EVERYONE,
  "platform/readiness.ts": EVERYONE,
  "platform/setup-propose.ts": EVERYONE,
  "platform/tools.ts": EVERYONE,
  "plugins/closure.ts": EVERYONE,
  "plugins/from-template.ts": EVERYONE,
  "plugins/readings.ts": EVERYONE,
  "plugins/release-notes-job.ts": EVERYONE,
  "plugins/setup-give.ts": EVERYONE,
  "plugins/update.ts": EVERYONE,
  "plugins/uses.ts": EVERYONE,
  "runners/grants.ts": CARRIED,
  "spending/items.ts": EVERYONE,
  "spending/kept.ts": CARRIED,
  "spending/procedures.ts": EVERYONE,
  "spending/rows.ts": OWN,
  "spending/waits.ts": EVERYONE,
  "tools/pollable.ts": EVERYONE,
  "triggers/access.ts": EVERYONE,
  "workflows/sharing.ts": EVERYONE,
};

test("access readers › every file that reads an agent's or a trigger's access is listed with what it asks", () => {
  expect(readers()).toEqual(Object.keys(EXCUSED).sort());
});

test("access readers › only the check knows a Custom item", () => {
  const custom = sources.filter((file) => /access\}? = 'custom'|access, "custom"\)/.test(readFileSync(join(src, file), "utf8")));
  expect(custom).toEqual(["access/check.ts"]);
});
