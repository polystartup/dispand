import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ALL_TOOLS } from "../platform/call.ts";

// Every path by which a Job reads an agent, a page, a workflow or a skill, with what decides what it gets: a Job of any agent but Stem reaches a
// restricted one only as `REACH` says (`check.ts`), and `accessible` is where that is asked. A new tool or a new file that reads one for
// a Job fails here until it is listed with what it asks: a choice to make, not a copy of its neighbour.

const src = join(import.meta.dirname, "..");

/** A tool with no code of its own: its procedure, called with the Job as its caller, asks `accessible` of every item it reads. */
const procedures = ALL_TOOLS.filter((t) => !t.run && t.path).map((t) => t.name);

const NONE = "reads no agent, page, workflow or skill";
const RUNS = "a Job's runs, as `readableRun` opens them: what a run used (its limits) is asked of `accessible`";
const SPENDING = "the agent or trigger it names, by its procedure's check; an agent's name as `recordedAgentNameSql` tells it";

/** The tools with code of their own, or that the proposal path runs: what each reads, and what decides it. */
const OWN: Record<string, string> = {
  propose: "the items it lists, each checked as its tool is; the names on its card, as `namedFor` tells each reader",
  setup_propose: "as propose; what the setup names by id, as everyone may open (`everyone`) or its person may (`openAgent`)",
  proposal_apply: "the item it applies, run as its tool with the approver as `approvedBy`",
  questions_list: NONE,
  questions_get: NONE,
  questions_answer: NONE,
  memory_read: "an agent's memory, of an agent it may open (`openAgent`)",
  memory_add: "an agent's memory, of an agent it may open (`openAgent`)",
  memory_update: "an agent's memory, of an agent it may open (`openAgent`)",
  memory_remove: "an agent's memory, of an agent it may open (`openAgent`)",
  plugin_decide: NONE,
  notes_propose: NONE,
  artifact_show: NONE,
  files_read: NONE,
  files_search: NONE,
  files_save: NONE,
  settle_call: "whether an id is what its own item made (`couldHaveMade`): an agent of its person under the item's name, or a page its agent built",
  pages_build: "the page it changes, one it may edit (`accessible`); the workflows its code may start, those everyone may open",
  pages_list: "the pages it may open (`accessible`)",
  pages_get: "a page it may open (`accessible`)",
  jobs_show: RUNS,
  jobs_wait: RUNS,
  setup_readiness: "its own proposals, with the names of what they made as `namedFor` tells it",
  setup_steps: NONE,
  skills_search: NONE,
  skills_read: "a skill it may open (`accessible`), of its own agent unless it configures the workspace",
  skills_write: "a skill it may change (`accessible`), of its own agent unless it configures the workspace; a new one, for its own agent",
  notes_leave: RUNS,
  report_proof: NONE,
  check_now: NONE,
  decide_check: "its own decision on the Job it was opened for (`Consulting.decide`): no agent, page, workflow or skill",
  spending_set_budget: SPENDING,
  spending_set_job_limit: SPENDING,
  spending_set_price: NONE,
  spending_set_time_zone: NONE,
  spending_set_runner_plan_limit: NONE,
  spending_set_plan_limit: NONE,
};

/** Files that read the agents, pages, workflows or skills table for a Job, and what decides what it gets there. */
const FILES: Record<string, string> = {
  "engine/consults.ts": "a consult: an agent its Job may consult, as `consultRights` and `openAgent` tell it",
  "engine/session-harness.ts": "the agent a step of the run runs, and whether the run's own workflow is Private: what the run itself started from",
  "engine/session-starts.ts": "the Job's own agent's consult and escalation modes",
  "pages/build.ts": "pages as `accessible` has them; the workflows a page's code may start, those everyone may open",
  "platform/proposals.ts": "items checked as their tools are; names, skills' too, as each reader may open them (`openAgent`, `accessible`, `everyone`)",
  "platform/readiness.ts": "what its own proposals made, named as `openAgent` and `everyone` tell it",
  "platform/rights.ts": "the Job's own agent, and the agents whose rights it reads as `openAgent` tells it",
  "platform/setup-propose.ts": "the Job's own agent; what a setup names, as everyone may open",
  "platform/spending-proposals.ts": "an agent's recorded name, as `recordedAgentNameSql` tells it",
  "platform/tools.ts": "as each tool is listed above; a workflow's save reads its current version only of one it may open (`accessible`)",
  "plugins/release-notes-job.ts": "Stem's own Job, reading a plugin's agents for the notes it drafts",
  "skills/proposed.ts": "a skill as `accessible` has it, of its own agent unless it configures the workspace; an agent it may open (`openAgent`)",
  "triggers/access.ts": "the check itself, asked for agents and triggers (`openAgent`, `openTrigger`)",
};

test("job paths › every tool a Job may be given asks the check through its procedure, or is listed with what it reads", () => {
  const rest = ALL_TOOLS.map((t) => t.name).filter((name) => !procedures.includes(name));
  expect(rest.sort()).toEqual(Object.keys(OWN).sort());
  expect(procedures.length).toBeGreaterThan(50);
});

test("job paths › every file that reads an agent, a page, a workflow or a skill for a Job is listed with what decides it", () => {
  const files = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.ts$/.test(file) && !/(\.test|\.eval|test-support)[^/]*\.ts$/.test(file) && !file.startsWith("evals/"))
    .filter((file) => {
      const text = readFileSync(join(src, file), "utf8");
      return /\b(JobIdentity|jobReader|runReader)\b/.test(text) && /\.from\((agents|pages|workflows|workflowsTable|skillPackages)\b/.test(text);
    })
    .sort();
  expect(files).toEqual(Object.keys(FILES).sort());
});
