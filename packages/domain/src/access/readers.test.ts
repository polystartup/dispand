import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

// Who may open an agent, a trigger or a skill is `accessible`'s to say (`check.ts`), and `openAgent` and `openTrigger` ask it;
// whether everyone may see one is `everyone`'s, or `restricted`'s. Every other file that reads their `access` column is
// listed here with what it asks, until each asks the check instead: a new one is a choice to make here, not a copy of
// what its neighbour does.

const src = join(import.meta.dirname, "..");
const sources = readdirSync(src, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.ts$/.test(file) && !/(\.test|\.eval|test-support|upgrade-fixture)[^/]*\.ts$/.test(file) && !file.startsWith("evals/"))
  .sort();

/** The files that name the column, as the schema's tables are imported everywhere (under their own names). */
const readers = () =>
  sources.filter((file) => file !== "db/schema.ts" && /\b(agents|triggers|workflows|skillPackages)\.access\b/.test(readFileSync(join(src, file), "utf8")));

const OWN = "a person's own private one, as its owner reads or makes it";
const CARRIED = "carries the column to what decides, in the code that reads it";

const EXCUSED: Record<string, string> = {
  "access/procedures.ts": "a Private workflow's schedule, moved to its owner as the save that makes it Private",
  "agents/access.ts": OWN,
  "agents/chat-trigger.ts": OWN,
  "agents/consults.ts": CARRIED,
  "engine/check-decider.ts": "a decider is a workspace agent of a workspace trigger: a private one never decides, nor on a private trigger",
  "engine/discovery.ts": "a run of a Private workflow whose own person left, which stops as their conversations do",
  "engine/engine.ts": CARRIED,
  "engine/helpers.ts": CARRIED,
  "engine/poll-retry.ts": CARRIED,
  "engine/scheduler.ts": CARRIED,
  "engine/session-harness.ts": "whether a run's workflow is Private still, the one run whose step runs its person's own private agent",
  "engine/source-waits.ts": CARRIED,
  "engine/step-lifecycle.ts": CARRIED,
  "jobs/procedures.ts": CARRIED,
  "pages/reads.ts": CARRIED,
  "pages/timeline-read.ts": CARRIED,
  "platform/tools.ts": CARRIED,
  "runners/grants.ts": CARRIED,
  "runners/serves.ts": "whose own work a Job not made yet will be, as `ownWork` reads a private trigger's",
  "skills/proposed.ts": OWN,
  "spending/kept.ts": CARRIED,
  "spending/rows.ts": OWN,
  "triggers/procedures.ts": "a trigger's decider, saved only as a workspace agent, never a private one",
  "triggers/access-wait.ts":
    "the trigger an access item is about, named only as `recordedName` reads its access; a Private workflow whose owner left, whose schedule waits for nobody",
  "triggers/access.ts": "whether a trigger is open to everyone, so that its Jobs stand as the workspace's (`standing`)",
  "workflows/names.ts": "what a workflow is called to whoever can't open it: Private, or restricted for one on a list",
  "workspace/hand-over.ts": "a removed person's own private ones, which their removal deletes when it is chosen",
};

test("access readers › every file that reads an agent's, a trigger's or a skill's access is listed with what it asks", () => {
  expect(readers()).toEqual(Object.keys(EXCUSED).sort());
});

test("access readers › only the check knows a Custom item", () => {
  const custom = sources.filter((file) => /access\}? = 'custom'|access, "custom"\)/.test(readFileSync(join(src, file), "utf8")));
  expect(custom).toEqual(["access/check.ts", "access/kinds.ts"]);
});
