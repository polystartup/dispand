// @module-tag long-running
import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { MAX_CONSULTS } from "../agents/consults.ts";
import { MAX_ESCALATIONS } from "../agents/escalations.ts";
import { MAX_REMEMBERED } from "../agents/remember.ts";
import { MAX_FIELD } from "../connector/connect.ts";
import { MAX_SESSION_NATIVE_PLUGINS } from "../engine/tooling.ts";
import { MAX_CASES, MAX_NOTE as MAX_CASE_NOTE, MAX_TITLE } from "../jobs/cases.ts";
import { MAX_MEMORY_BODY, MAX_MEMORY_DESCRIPTION, MAX_MEMORY_ENTRIES, MAX_MEMORY_NAME } from "../memory/model.ts";
import { MAX_WIDGET_FIELDS } from "../pages/config.ts";
import { MAX_NOTE, MAX_NOTES } from "../notes/notes.ts";
import { MAX_CLAIM, MAX_CLAIMS } from "../jobs/proof.ts";
import { KEPT_VERSIONS } from "../pages/versions.ts";
import { MAX_PAGES } from "../pages/procedures.ts";
import { MAX_AGENT_TABLES } from "../platform/bundles.ts";
import { MAX_BYTES, MAX_DIFFERENCE, MAX_GROUP_NAME, MAX_ITEMS, MAX_OUTCOME, MAX_PLUGIN } from "../platform/proposals.ts";
import { MAX_STEPS } from "../platform/setup-steps.ts";
import { MAX_DEFINITIONS } from "../plugins/definitions.ts";
import { MAX_RUNNER_BYTES, MAX_RUNNER_FILES } from "../plugins/fs.ts";
import { MAX_SKILL_FOLDER, MAX_SKILL_FOLDERS } from "../plugins/marketplace.ts";
import { MAX_NOTE as MAX_SETUP_NOTE, MAX_NOTES as MAX_SETUP_NOTES } from "../plugins/setup-draft.ts";
import { MAX_DESCRIPTION, MAX_FILE_BYTES, MAX_FILES, MAX_FRONTMATTER } from "../skills/package.ts";
import { MAX_REQUIRED_TOOLS } from "../skills/procedures.ts";
import { MAX_ACTIONS } from "../tools/inbound.ts";
import { MAX_SCHEMA_BYTES } from "../tools/mcp.ts";
import { MAX_ITEM_BYTES, MAX_ITEM_ID, MAX_TOKEN } from "../tools/poll.ts";
import { MAX_HEADERS } from "../tools/store.ts";
import { MAX_CONDITIONS, MAX_EVENTS, MAX_FILTER_FIELDS, MAX_POLL_ARGUMENTS } from "../triggers/model.ts";
import { MAX_WAITING_DELIVERIES, MAX_WEBHOOK_BODY_BYTES } from "../triggers/webhooks.ts";
import { MAX_ITERATIONS } from "../workflows/loop.ts";
import { memoryArchive } from "./entries.ts";
import { LATER_KINDS, type LaterKind, SETUP_KINDS, type SetupKind } from "./format.ts";
import { Ids } from "./held.ts";
import { KEPT_KINDS, Known } from "./known.ts";
import { engineWritten, PRODUCT, productProblem } from "./product.ts";
import { readArchive } from "./read.ts";
import type { SetupRecord } from "./setup.ts";
import {
  DATA,
  FILES,
  forged,
  handmade,
  type History,
  history,
  put,
  readBack,
  readHistory,
  refusal,
  ROWS,
  type Setup,
  setup,
  T,
  withHistory,
  written,
} from "./test-fixture.ts";
import { each, forge, problems } from "./test-support.ts";
import { writeArchive } from "./write.ts";

// The reader takes what the product takes, and no more: `product.ts`, its one check, against the product's own limits.

/** What the checks know of the fixture. */
function known(sizeOf: (id: string) => number = () => 10) {
  const model = setup();
  const idsOf = (kind: (typeof KEPT_KINDS)[number]) => {
    const ids = new Ids(kind);
    for (const { id } of model[kind]) ids.add(id);
    return [kind, ids];
  };
  const found = new Known(Object.fromEntries(KEPT_KINDS.map(idsOf)) as ConstructorParameters<typeof Known>[0], sizeOf);
  for (const kind of KEPT_KINDS) for (const record of model[kind]) found.add(kind, record);
  return found;
}
const RECORD_KINDS = [...SETUP_KINDS, ...LATER_KINDS] as const;
type RecordKind = (typeof RECORD_KINDS)[number];
const isSetup = (kind: RecordKind): kind is SetupKind => (SETUP_KINDS as readonly string[]).includes(kind);
/** The fixture's records of each kind, its caller's own to change. */
const records = () => ({ ...setup(), ...(JSON.parse(JSON.stringify(history())) as History) }) as unknown as Record<RecordKind, { id: string }[]>;
const unchecked = (checks: object) => RECORD_KINDS.filter((kind) => Object.keys((checks as Record<string, object | undefined>)[kind] ?? {}).length === 0);

/** For each kind, a value no procedure of the product takes, whatever the record's own schema says of it. */
const REFUSED: Partial<Record<RecordKind, [id: string, at: string, value: unknown]>> = {
  people: ["p1", "email", "nobody"],
  invitations: ["in1", "role", "owner"],
  runners: ["rn1", "name", " "],
  harnesses: ["h3", "temperature", 0.5],
  marketplaces: ["mk1", "url", " "],
  plugins: ["pl2", "files", [{ path: "greet/notes.md", fileId: "a2" }]],
  pluginTables: ["pt1", "definition", { name: "T", primitive: true, fields: [{ name: "F", type: "reference" }] }],
  tools: ["tl1", "url", "not an address"],
  skills: ["sk1", "files", [{ path: "greet/notes.md", fileId: "a2" }]],
  agents: ["ag1", "nativePluginIds", ["pl3"]],
  triggers: ["tr2", "config", { kind: "schedule", cron: "0 9 31 2 *", timezone: "Europe/Paris" }],
  teams: ["tm1", "name", "Managers"],
  items: ["it4", "content", "not a delivery"],
  changes: ["ch1", "operation", "finished"],
  workflows: ["w1", "def", { ...setup().workflows[0]!.def, edges: [{ from: "ask", to: "nowhere" }] }],
  pages: ["pg1", "title", " "],
  memories: ["me1", "description", "two\nlines"],
  settings: ["st1", "budgetTimeZone", "Europe/Nowhere"],
  budgets: ["b3", "cents", -1],
  prices: ["pr1", "harnessId", "h1"],
  decisions: ["d1", "action", ""],
  secrets: ["s3", "toolId", "tl3"],
  deletedWorkflows: ["dw1", "name", " "],
  versions: ["v1", "def", { ...setup().workflows[0]!.def, edges: [{ from: "ask", to: "nowhere" }] }],
  jobs: ["j10", "trigger.timezone", "Europe/Nowhere"],
  steps: ["sr1", "chatSelection.model", " "],
  artifacts: ["ar1", "code", ""],
  queued: ["q1", "text", " "],
  sessions: ["cs1", "pending.payload.toolName", "x".repeat(201)],
  endedBudgets: ["eb1", "cents", -1],
  questions: ["qu3", "answer.answers.0.picked", Array(51).fill("A")],
  proposals: ["pp1", "outcome", " "],
  setupSteps: ["ss1", "title", "x".repeat(121)],
  privateMemories: ["pm1", "description", "two\nlines"],
  revisions: ["rv1", "path", "../up.md"],
  notes: ["no1", "text", " "],
  ownPages: ["op1", "title", " "],
  widgets: ["wi1", "layout.sm.w", 2],
  organizations: ["or1", "auditRetentionDays", 3651],
  enrollments: ["en1", "limits.windows.0.usedPercent", 101],
  clients: ["cl1", "identifier", "http://app.example.com/client.json"],
  pushKeys: ["pk1", "privateKey", `${"A".repeat(42)}I`],
  pushSubscriptions: ["pb1", "endpoint", "http://push.example.com"],
};
/** The kinds nothing validates as they are made, whose records are held to their own schemas alone, and why. */
const ENGINE: Partial<Record<LaterKind | "takes" | "grants", string>> = {
  takes: "the decisions of Take next's picker, which alone writes them",
  grants: "an item's list, whose subject and level are the schema's own",
  roots: "counted as each Job is made",
  cases: "a copy of what its Job was given, with a note its schema holds",
  messages: "streamed, or kept as sent: what a person writes is checked as they send it",
  reads: "kept at each read",
  limits: "kept at a run's first use of a restricted item",
  transcript: "what a model and its tools answered",
  spending: "totals the ledger adds up",
  calls: "what a provider or a CLI reported",
  toolEffects: "what each outside call of a Job came to, as its answer said",
  helpers: "what a Job's CLI started inside its session, as its runner reported it",
  conflicts: "values checked where a plugin's element and its update were made",
  releaseNotes: "computed from a plugin's files, with what its Job found",
  fires: "the scheduler's log",
  events: "the engine's log, of cells the grid took",
  eventFires: "the scheduler's log",
  polls: "the scheduler's log",
  audit: "ids, names, counts and kinds, cut to their size as they are recorded",
  pins: "a person's choice of a page",
  accounts: "Better Auth's: a password's hash, or what a provider gave",
  planCaps: "held by its schema to what a person may set",
  personalGrants: "made and renewed at each use",
  resources: "the provider's plugin's",
  clientResources: "the provider's plugin's",
  connections: "of a request the connect page checked, with a label Dispand derives",
  refreshTokens: "the provider's plugin's",
  accessTokens: "the provider's plugin's",
  consents: "the provider's plugin's",
  assertions: "the provider's plugin's",
  pushDeliveries: "the sender's log",
  notificationSettings: "switches, and an hour its schema holds",
  summaries: "the sender's log",
  emailSends: "the sender's log",
  emailDeliveries: "the sender's log",
};

test("every kind of the setup and the history is checked against the product, or says that only the engine writes it", () => {
  expect(unchecked(PRODUCT)).toEqual([]);
  const { items: _items, ...without } = PRODUCT;
  expect(unchecked(without)).toEqual(["items"]);
  expect(Object.keys(PRODUCT).filter((kind) => !(RECORD_KINDS as readonly string[]).includes(kind))).toEqual([]);
  expect(RECORD_KINDS.filter((kind) => PRODUCT[kind] === engineWritten)).toEqual(RECORD_KINDS.filter((kind) => kind in ENGINE));
  expect(RECORD_KINDS.filter((kind) => !(kind in REFUSED) && !(kind in ENGINE))).toEqual([]);
  // Each takes the fixture's records, and refuses what the product does: none is there in name alone.
  for (const kind of RECORD_KINDS) {
    const check = (record: unknown, known: Known) => productProblem(kind, record as never, known);
    for (const record of records()[kind]) expect(check(record, known()), `${kind} ${record.id}`).toBeUndefined();
    if (!REFUSED[kind]) continue;
    const [id, at, value] = REFUSED[kind];
    const record = records()[kind].find((r) => r.id === id)!;
    put(record, at, value);
    // The place it says is the one changed, or what holds it.
    const problem = check(record, known());
    expect(problem && (at.startsWith(problem.at) || problem.at.startsWith(at)), `${kind} ${problem?.at}`).toBe(true);
  }
});

const nth = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
const x = (n: number) => "x".repeat(n);
const ids = (prefix: string, n: number) => nth(n, (i) => `${prefix}${i + 1}`);

type Limit = { max: number; of: (n: number) => Partial<Setup & History> };
/** One record of a kind, changed: `make` gives what is at `path` for `n`, or a change of the whole record. */
const one = (kind: RecordKind, id: string, path: string, make: (n: number) => unknown) => (n: number) => {
  const changed = records()[kind];
  put(
    changed.find((r) => r.id === id)!,
    path,
    make(n),
  );
  return { [kind]: changed };
};
/** `n` of a kind in one place, with one record of another, which doesn't count there. */
const many = (kind: LaterKind, other: object, make: (i: number) => object) => (n: number) => {
  const [first] = records()[kind];
  return { [kind]: [...nth(n, (i) => ({ ...first, ...make(i) })), { ...first, ...other }] };
};
const deliveries = (n: number) => ({
  items: nth(n, (i): SetupRecord<"items"> => ({ ...setup().items[3]!, id: `it${i + 1}`, key: `key:${i}` })),
});
const headers = (n: number) => ({
  secrets: [
    ...setup().secrets.filter((s) => s.id !== "s3"),
    ...nth(n, (i) => ({ id: `s${i + 100}`, toolId: "tl1", field: "header" as const, name: `x-${i}`, origin: "https://mcp.example.com", value: "v" })),
  ],
});
/** `n` live entries of one scope, with as many removed, which don't count, and one of another scope. */
const memories = (scope: 0 | 1 | 2) => (n: number) => {
  const [base, other] = [setup().memories[scope]!, setup().memories[(scope + 1) % 3]!];
  const entry = (i: number, removedAt: string | null) => ({ ...base, id: `me${i + 1}`, path: `m${i}.md`, removedAt });
  return { memories: [...nth(n, (i) => entry(i, null)), ...nth(n, (i) => entry(n + i, T(5))), { ...other, id: "me9999", removedAt: null }] };
};
const pages = (n: number) => ({ pages: nth(n, (i) => ({ ...setup().pages[0]!, id: `pg${i + 1}` })) });
const rules = (n: number) => nth(n, (i) => ({ cli: "codex" as const, rule: `r${i}`, decision: "allow" as const }));

/** Each limit the product holds the setup to at creation, by the name of its constant, with a workspace that has `n` of what it limits. */
const LIMITS: Record<string, Limit | Limit[]> = {
  "pages/procedures.ts MAX_PAGES": [
    { max: MAX_PAGES, of: pages },
    { max: MAX_PAGES, of: many("ownPages", { id: "op99", ownerId: "p1" }, (i) => ({ id: `op${i + 1}` })) },
  ],
  "pages/versions.ts KEPT_VERSIONS": {
    max: KEPT_VERSIONS,
    of: one("pages", "pg1", "approvals", (n) => nth(n, (i) => ({ ...setup().pages[0]!.approvals[1]!, version: i + 1 }))),
  },
  "memory/model.ts MAX_MEMORY_ENTRIES": [
    ...([0, 1, 2] as const).map((scope) => ({ max: MAX_MEMORY_ENTRIES, of: memories(scope) })),
    { max: MAX_MEMORY_ENTRIES, of: many("privateMemories", { id: "pm999", personId: "p1" }, (i) => ({ id: `pm${i + 1}`, path: `m${i}.md` })) },
  ],
  "memory/model.ts MAX_MEMORY_NAME": { max: MAX_MEMORY_NAME, of: one("memories", "me1", "name", x) },
  "memory/model.ts MAX_MEMORY_DESCRIPTION": { max: MAX_MEMORY_DESCRIPTION, of: one("memories", "me1", "description", x) },
  "memory/model.ts MAX_MEMORY_BODY": [
    { max: MAX_MEMORY_BODY, of: one("memories", "me1", "body", x) },
    { max: MAX_MEMORY_BODY, of: one("privateMemories", "pm1", "body", x) },
    { max: MAX_MEMORY_BODY, of: one("revisions", "rv1", "body", x) },
  ],
  "tools/store.ts MAX_HEADERS": { max: MAX_HEADERS, of: headers },
  "tools/inbound.ts MAX_ACTIONS": [
    { max: MAX_ACTIONS, of: one("tools", "tl1", "actions", (n) => nth(n - 1, (i) => ({ name: `a${i}`, description: "", inputSchema: "{}" }))) },
    { max: MAX_ACTIONS, of: one("tools", "tl2", "actionsLeftOut", (n) => ids("a", n - 1)) },
  ],
  "tools/poll.ts MAX_ITEM_BYTES": { max: MAX_ITEM_BYTES, of: one("items", "it2", "content", x) },
  "tools/poll.ts MAX_ITEM_ID": { max: MAX_ITEM_ID, of: one("items", "it2", "key", x) },
  "tools/poll.ts MAX_TOKEN": { max: MAX_TOKEN, of: one("triggers", "tr5", "pollCursor.nextPage", x) },
  "triggers/model.ts MAX_POLL_ARGUMENTS": { max: MAX_POLL_ARGUMENTS, of: one("triggers", "tr5", "config.arguments", (n) => JSON.stringify({ a: x(n - 8) })) },
  "triggers/model.ts MAX_CONDITIONS": ["config.conditions", "doneWhen.rowMeets"].map((path) => ({
    max: MAX_CONDITIONS,
    of: one("triggers", "tr3", path, (n) => nth(n, () => ({ fieldId: "f1", op: "not-empty", value: null }))),
  })),
  "triggers/webhooks.ts MAX_WAITING_DELIVERIES": { max: MAX_WAITING_DELIVERIES, of: deliveries },
  "triggers/webhooks.ts MAX_WEBHOOK_BODY_BYTES": {
    max: MAX_WEBHOOK_BODY_BYTES,
    of: one("items", "it4", "content", (n) => JSON.stringify({ contentType: "text/plain", body: x(n) })),
  },
  "agents/remember.ts MAX_REMEMBERED": [
    { max: MAX_REMEMBERED, of: one("agents", "ag1", "cliRules", rules) },
    { max: MAX_REMEMBERED, of: one("jobs", "j1", "remembered.allow", (n) => rules(n).map(({ cli, rule }) => ({ kind: "cli", agentId: "ag1", cli, rule }))) },
  ],
  "notes/notes.ts MAX_NOTES": { max: MAX_NOTES, of: many("notes", { id: "no99", jobId: "j7" }, (i) => ({ id: `no${i + 1}` })) },
  "notes/notes.ts MAX_NOTE": { max: MAX_NOTE, of: one("notes", "no1", "text", x) },
  "jobs/proof.ts MAX_CLAIMS": { max: MAX_CLAIMS, of: one("jobs", "j7", "proof", (n) => nth(n, () => ({ kind: "claim", text: "Ran it.", at: T(4) }))) },
  "jobs/proof.ts MAX_CLAIM": { max: MAX_CLAIM, of: one("jobs", "j7", "proof.0.text", x) },
  "jobs/cases.ts MAX_CASES": { max: MAX_CASES, of: many("cases", { id: "sc99", agentId: "ag2", jobId: null }, (i) => ({ id: `sc${i + 1}`, jobId: null })) },
  "jobs/cases.ts MAX_NOTE": { max: MAX_CASE_NOTE, of: one("cases", "sc2", "note", x) },
  "jobs/cases.ts MAX_TITLE": { max: MAX_TITLE, of: one("cases", "sc2", "title", x) },
  "plugins/setup-draft.ts MAX_NOTES": [
    { max: MAX_SETUP_NOTES, of: one("proposals", "pp1", "setupNotes", (n) => nth(n, () => "Ask")) },
    { max: MAX_SETUP_NOTES, of: one("setupSteps", "ss2", "manager.notes", (n) => nth(n, () => "Ask")) },
  ],
  "plugins/setup-draft.ts MAX_NOTE": { max: MAX_SETUP_NOTE, of: one("proposals", "pp1", "setupNotes.0", x) },
  "platform/setup-steps.ts MAX_STEPS": { max: MAX_STEPS, of: many("setupSteps", { id: "ss99", jobId: "j2" }, (i) => ({ id: `ss${i + 1}` })) },
  "platform/proposals.ts MAX_PLUGIN": { max: MAX_PLUGIN, of: one("proposals", "pp1", "plugin", x) },
  "platform/proposals.ts MAX_OUTCOME": { max: MAX_OUTCOME, of: one("proposals", "pp1", "outcome", x) },
  "platform/proposals.ts MAX_DIFFERENCE": { max: MAX_DIFFERENCE, of: one("proposals", "pp1", "difference", x) },
  "platform/proposals.ts MAX_GROUP_NAME": { max: MAX_GROUP_NAME, of: one("proposals", "pp1", "groups.0.name", x) },
  "platform/proposals.ts MAX_BYTES": [
    {
      max: MAX_BYTES,
      of: one("proposals", "pp1", "items.0.input", (n) => JSON.stringify({ a: x(n - 8 - String(history().proposals[0]!.items[1]!.input).length) })),
    },
    { max: MAX_BYTES, of: one("setupSteps", "ss2", "manager.items.0.input", (n) => JSON.stringify({ a: x(n - 8) })) },
  ],
  "platform/proposals.ts MAX_ITEMS": { max: MAX_ITEMS, of: one("proposals", "pp1", "items", (n) => nth(n, () => history().proposals[0]!.items[0]!)) },
  "skills/package.ts MAX_DESCRIPTION": { max: MAX_DESCRIPTION, of: one("skills", "sk1", "description", x) },
  "plugins/marketplace.ts MAX_SKILL_FOLDERS": { max: MAX_SKILL_FOLDERS, of: one("plugins", "pl1", "entry.skills", (n) => ids("./s", n)) },
  "plugins/marketplace.ts MAX_SKILL_FOLDER": { max: MAX_SKILL_FOLDER, of: one("plugins", "pl1", "entry.skills", (n) => [x(n)]) },
  "tools/mcp.ts MAX_SCHEMA_BYTES": { max: MAX_SCHEMA_BYTES, of: one("tools", "tl1", "actions.0.inputSchema", (n) => JSON.stringify({ a: x(n - 8) })) },
  "connector/connect.ts MAX_FIELD": { max: MAX_FIELD, of: one("clients", "cl1", "identifier", (n) => `https://app.example.com/${x(n - 24)}`) },
  "workflows/loop.ts MAX_ITERATIONS": { max: MAX_ITERATIONS, of: one("workflows", "w1", "def.steps.2.maxIterations", (n) => n) },
};
/** Limits on a list of ids or files, which the fixture would need as many records for: held by the list's own maximum. */
const LISTS: Record<string, [kind: RecordKind, id: string, path: string, max: number, item: (i: number) => unknown]> = {
  "pages/config.ts MAX_WIDGET_FIELDS": ["widgets", "wi4", "fieldIds", MAX_WIDGET_FIELDS, (i) => `f${i + 1}`],
  "agents/consults.ts MAX_CONSULTS": ["agents", "ag1", "consults", MAX_CONSULTS, (i) => `ag${i + 1}`],
  "agents/escalations.ts MAX_ESCALATIONS": ["agents", "ag1", "escalations", MAX_ESCALATIONS, (i) => `p${i + 1}`],
  "agents/procedures.ts MAX_TOOLS": ["agents", "ag1", "toolIds", 100, (i) => `tl${i + 1}`],
  "engine/tooling.ts MAX_SESSION_NATIVE_PLUGINS": ["agents", "ag1", "nativePluginIds", MAX_SESSION_NATIVE_PLUGINS, (i) => `pl${i + 1}`],
  "platform/bundles.ts MAX_AGENT_TABLES": ["agents", "ag1", "dataTables", MAX_AGENT_TABLES, (i) => `t${i + 1}`],
  "skills/procedures.ts MAX_REQUIRED_TOOLS": ["skills", "sk1", "requiredToolIds", MAX_REQUIRED_TOOLS, (i) => `tl${i + 1}`],
  "skills/package.ts MAX_FILES": ["skills", "sk1", "files", MAX_FILES, (i) => ({ path: `greet/${i}.md`, fileId: "a1" })],
  "plugins/fs.ts MAX_RUNNER_FILES": ["plugins", "pl1", "native.files", MAX_RUNNER_FILES, (i) => ({ path: `${i}.md`, fileId: "a1" })],
  "triggers/model.ts MAX_EVENTS": ["triggers", "tr6", "config.events", MAX_EVENTS, (i) => `e${i}`],
  "triggers/model.ts MAX_FILTER_FIELDS": ["triggers", "tr6", "config.filterFields", MAX_FILTER_FIELDS, (i) => `f${i}`],
  "plugins/definitions.ts MAX_DEFINITIONS": [
    "plugins",
    "pl3",
    "drafts",
    MAX_DEFINITIONS,
    () => (setup().plugins[2] as Extract<SetupRecord<"plugins">, { source: "generated" }>).drafts[0],
  ],
  "plugins/drafts.ts MAX_DRAFTS": [
    "plugins",
    "pl3",
    "drafts",
    100,
    () => (setup().plugins[2] as Extract<SetupRecord<"plugins">, { source: "generated" }>).drafts[0],
  ],
};
/** The other limits of those folders, each with what it bounds instead of a record. */
const ELSEWHERE: Record<string, string> = {
  "workspace/automations.ts MAX_COUNTED": "How much waiting work the automations banner counts, of no record",
  "plugins/fs.ts MAX_RUNNER_BYTES": "The native files' sizes together, below",
  "audit/record.ts MAX_DETAIL": "What a new row is cut to: one from before is kept as it is",
  "audit/record.ts MAX_DETAILS": "What a new row may hold: one from before is kept as it is",
  "engine/message-parts.ts MAX_MESSAGE_TEXT": "A message's text, which travels whole whatever its length",
  "engine/data-step.ts MAX_ROWS_TEXT": "One of a step's outputs, which travel whole",
  "engine/helpers.ts MAX_HELPERS": "How many helpers a Job keeps, its archive's record no more (`history.ts`)",
  "engine/helpers.ts MAX_HELPER_DESCRIPTION": "A helper's description, its archive's record no longer",
  "engine/helpers.ts MAX_HELPER_PROMPT": "What a helper was asked, its archive's record no longer",
  "engine/helpers.ts MAX_HELPER_TEXT": "What a helper wrote, its archive's record no longer",
  "skills/package.ts MAX_FILE_BYTES": "A file's own size, below",
  "skills/package.ts MAX_PACKAGE_BYTES": "The files' sizes together, below",
  "tools/inbound.ts MAX_RESPONSE_BYTES": "What a sign-in's servers sent: `setup.test.ts`",
  "text.ts MAX_PERSON_NAME": "What a person types: a name stored before it is kept as it is",
  "tools/mcp.ts MAX_DESCRIPTION": "The protocol's own schema of an action (`McpAction`)",
  "plugins/marketplace.ts MAX_MARKETPLACE_BYTES": "A file's size, whose numbers a manifest may write longer: `setup.test.ts`",
  "plugins/definitions.ts MAX_NAMES": "In the schema of a definition, which a record takes whole",
  "agents/limits.ts MAX_LIMIT_RULES": "In the schema of an action's limits (`LimitRules`), which a decision takes whole",
  "agents/limits.ts MAX_LIMIT_VALUES": "In the schema of an action's limits (`LimitRules`), which a decision takes whole",
  "skills/package.ts MAX_FRONTMATTER": "A new package's: one stored before it is read as it is (`SkillTexts`), below",
  "skills/package.ts MAX_FRONTMATTERS": "One read's together, as each of a new package's",
  "skills/proposed.ts MAX_AGENT_SKILLS": "What an approved proposal may add to an agent, whose own list is longer (`AgentFields`)",
  "plugins/notes-input.ts MAX_VALUE": "A fix Stem drafts from a plugin's release notes: a proposal's item, not in the setup",
  "plugins/release-notes-job.ts MAX_SHOWN": "What Stem's Job is shown of each text it may fix",
  "runners/grants.ts MAX_FOLLOW": "How far a run is followed back to the Job that started it, as it runs",
  "jobs/context.ts MAX_CONTEXT_BYTES": "The bytes a Job takes from its person in all: its transcript keeps every message, as it keeps any",
  "jobs/context.ts MAX_CONTEXT": "The messages a Job takes from its person: its transcript keeps every one, as it keeps any message",
  "jobs/check-proof.ts MAX_CHECK_RUNS": "The checks the engine starts for one Job: its proof keeps every one as it went, those that couldn't run too",
  "agents/procedures.ts MAX_INSTRUCTIONS":
    "An agent's instructions and additional instructions together: the record checks them as the product does (`tooLong`)",
  "plugins/read-plugin.ts MAX_AGENT_PROMPT": "An agent's prompt has the same (`AgentFields`)",
  "questions/away.ts MAX_AWAY_MS": "What a summary of a person's time away reads, kept nowhere",
  "questions/away.ts MAX_MOVING_ON": "What a summary of a person's time away lists, kept nowhere",
  "triggers/model.ts MAX_EVENT_NAME": "In the pattern of an event's name (`EVENT_NAME`), which a record takes whole",
  "triggers/model.ts MAX_FILTER_FIELD": "A field agents may filter on, which a record takes whole, as the product's own schema does",
  "engine/take-next.ts MAX_PASSED": "The rows of one list a pick passes over before it leaves the list to the next, kept nowhere",
  "engine/waits.ts MAX_OPEN_WAITS": "A workspace's open waits, which stay in their install: the archive holds none",
  "workflows/model.ts MAX_WAIT_DAYS":
    "How far a wait's deadline may be when it is set: a wait step's hours are held as the model takes them (`WaitStep`), and a wait that moves ends where the workspace lands",
  "triggers/webhooks.ts MAX_HELD_POLL_ITEMS": "Where a poll on hold stops reading: the setup holds a poll's items with no limit of their number",
  "workspace/teams.ts KEPT_NAMES": "The names no team takes, refused above: no number",
  ...Object.fromEntries(
    [
      [
        "The read of a repository or a site, kept nowhere",
        "plugins",
        "file-parts.ts MAX_EDITS|well-known.ts MAX_INDEX_BYTES|well-known.ts MAX_SKILLS|well-known.ts MAX_TOTAL_BYTES|well-known.ts MAX_REDIRECTS|read-plugin.ts MAX_SERVERS|read-plugin.ts MAX_AGENTS|fs.ts MAX_JSON_BYTES|fs.ts MAX_ENTRIES|fs.ts MAX_READ_BYTES|fs.ts MAX_SKILLS|fs.ts MAX_NOT_IMPORTED|release-notes.ts MAX_CHANGELOG|release-notes.ts MAX_SECTION|release-notes.ts MAX_SINCE|git.ts MAX_STDOUT|git.ts MAX_CLONES|marketplace.ts MAX_ENTRIES|skills-directory.ts MAX_QUERIES|skills-directory.ts MAX_BYTES|native-code.ts MAX_SHOWN_TEXT|native-code.ts MAX_ENV_VALUE|standard.ts MAX_SERVERS",
      ],
      [
        "A call or a listing under way",
        "tools",
        "mcp.ts MAX_RESULT_TEXT|mcp.ts MAX_SAID|mcp.ts MAX_SAID_SCANNED|mcp.ts MAX_PAGES|mcp.ts MAX_CONFIRMATIONS|mail/imap.ts MAX_ATTACHMENT_BYTES|graph-mail.ts MAX_ATTACHMENT_BYTES|arguments.ts MAX_TOOL_ERROR|inbound.ts MAX_MESSAGE_VALUES",
      ],
      [
        "What a session is told or asks of more",
        "engine",
        "roots.ts MAX_AGENTS|cli-harness.ts MAX_DENIED|scheduler.ts MAX_WALK_PAGES|scheduler.ts MAX_CUT_SHORT|scheduler.ts MAX_QUICK_POLLS|cli-harness.ts MAX_FRAME_BYTES|source-waits.ts MAX_TOLD",
      ],
      [
        "What one call sends or names, kept nowhere",
        "platform",
        "exposed.ts MAX_NAME|proposals.ts MAX_ROW_LABEL|files-search.ts MAX_FILES|files-search.ts MAX_PASSAGES|files-search.ts MAX_PASSAGE_CHARS",
      ],
      [
        "What one call to a model may carry",
        "cloud",
        "model-client.ts MAX_IMAGE_INPUT_BYTES|model-client.ts MAX_PDF_PAGES|model-client.ts MAX_TEXT_INPUT_CHARS|model-client.ts MAX_FILE_INPUT_BYTES|model-client.ts MAX_TEXT_CHARS_PER_CALL|model-client.ts MAX_OFFICES_READ|model-client.ts MAX_OFFICE_CHARS_READ|clients.ts MAX_RETRY_WAIT_MS|runner.ts MAX_CALLS_PER_TURN",
      ],
      ["What a page or a call reads at once", "questions", "own-inbox.ts MAX_LISTED|procedures.ts MAX_DONE|answer.ts MAX_TOGETHER"],
      ["What a page reads at once", "jobs", "procedures.ts MAX_MESSAGES"],
      ["A request of a connected app under way", "connector", "mcp.ts MAX_BODY_BYTES"],
      ["A request or a run under way", "triggers", "webhooks.ts MAX_IN_LINE"],
      ["A run under way", "workflows", "derive.ts MAX_OUTPUTS|loop.ts MAX_RESULTS"],
      ["What a page reads", "spending", "usage.ts MAX_RANGE_DAYS|waits.ts MAX_IDS"],
      ["How late a push is tried again", "push", "sender.ts MAX_RETRY_MS"],
      [
        "A connection or a pairing under way",
        "runners",
        "hub.ts MAX_PAYLOAD_BYTES|hub.ts MAX_PENDING_MESSAGES|hub.ts MAX_PENDING_BYTES|pairing.ts MAX_PENDING_PER_ADDRESS",
      ],
      ["What a session mounts of more", "engine", "tooling.ts MAX_SESSION_SKILLS|tooling.ts MAX_SESSION_RUNNER_TOOLS"],
    ].flatMap(([because, folder, names]) => names!.split("|").map((name) => [`${folder}/${name}`, because!])),
  ),
};

test("every limit of the folders the setup and the history are made in is one the reader holds, or says what else it bounds", () => {
  const src = new URL("../", import.meta.url);
  const folders = [
    "agents",
    "artifacts",
    "assistant",
    "audit",
    "cloud",
    "connector",
    "engine",
    "harnesses",
    "jobs",
    "memory",
    "models",
    "notes",
    "pages",
    "platform",
    "plugins",
    "push",
    "questions",
    "retention",
    "runners",
    "skills",
    "spending",
    "tools",
    "triggers",
    "workflows",
    "workspace",
  ];
  const sources = [
    ...folders.flatMap((folder) => readdirSync(new URL(`${folder}/`, src), { recursive: true, encoding: "utf8" }).map((name) => `${folder}/${name}`)),
    "text.ts",
  ].filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !/(^|\/)test-/.test(name));
  const declared = sources.flatMap((name) =>
    [...readFileSync(new URL(name, src), "utf8").matchAll(/^(?:export )?const ((?:MAX|KEPT)_\w+)\b/gm)].map((m) => `${name} ${m[1]}`),
  );
  expect(declared.length).toBeGreaterThan(50);
  expect(declared.sort()).toEqual([...Object.keys(LIMITS), ...Object.keys(LISTS), ...Object.keys(ELSEWHERE)].sort());
  for (const [name, because] of Object.entries(ELSEWHERE)) expect(because.length, name).toBeGreaterThan(10);
});

test("the reader and the writer take as many as the product does, and not one more", async () => {
  for (const [name, limits] of Object.entries(LIMITS))
    for (const { max, of } of [limits].flat()) {
      const most = of(max);
      const [kind] = Object.keys(most) as [RecordKind];
      const past = !isSetup(kind);
      const read = (past ? await readHistory(await withHistory(most)) : await readBack(await written(most))) as unknown as Record<RecordKind, unknown[]>;
      expect(read[kind].length, name).toBe((most as Record<string, unknown[]>)[kind]!.length);
      // Past it, the writer says what the reader does.
      expect((await refusal(of(max + 1), past)).key, name).toMatch(/^archive\.(limit|record)$/);
    }
  for (const [name, [kind, id, path, max, item]] of Object.entries(LISTS)) {
    // The writer leaves a widget the fields that are there.
    const found = await forged(kind, id, (r) => put(r, path, nth(max + 1, item)), kind === "widgets");
    // "all" or a list: the union says only that it is neither.
    expect(found, name).toEqual([
      path === "dataTables" ? { key: "archive.record", values: { record: id, at: path } } : { key: "archive.limit", values: { record: id, at: path, max } },
    ]);
  }
});

test("the reader refuses each limit alone, in an archive made by hand", async () => {
  const limit = (record: string, at: string, max: number) => [{ key: "archive.limit", values: { record, at, max } }];
  // An address that isn't one, and one of 30,000 characters: as it is, and as a template of no whole address.
  expect(await forged("tools", "tl1", (r) => (r.url = "not an address"))).toContainEqual({ key: "archive.record", values: { record: "tl1", at: "url" } });
  expect(await forged("tools", "tl4", (r) => (r.url = `https://search.example.com/${x(30_000)}`))).toEqual(limit("tl4", "url", 2000));
  expect(
    await forged(
      "tools",
      "tl4",
      (r) =>
        (r.url = `https://search.example.com/mcp?${ids("key", 1500)
          .map((k) => `${k}=\${${k}}`)
          .join("&")}`),
    ),
  ).toEqual(limit("tl4", "url", 2000));
  expect(await handmade(headers(300))).toEqual(limit(`s${100 + MAX_HEADERS}`, "headers", MAX_HEADERS));
  expect(await handmade(pages(66))).toEqual(limit(`pg${MAX_PAGES + 1}`, "pages", MAX_PAGES));
  expect(await handmade({ memories: memories(2)(8159).memories.slice(0, 8159) })).toEqual(limit(`me${MAX_MEMORY_ENTRIES + 1}`, "memories", MAX_MEMORY_ENTRIES));
});

test("a skill's files are a package the product would store: their paths, their sizes and what each SKILL.md says", async () => {
  const at = (path: string) => [{ key: "archive.record", values: { record: "sk1", at: path } }];
  const file = (path: string, fileId = "a1") => ({ path, fileId });
  for (const files of [
    [file("SKILL.md")],
    [file("greet/notes.md")],
    [file("Greet/SKILL.md")],
    [file("greet/SKILL.md"), file("greet/A.md", "a2"), file("greet/a.md", "a2")],
  ])
    expect(await forged("skills", "sk1", (r) => Object.assign(r, { files, upstream: [] })), JSON.stringify(files)).toEqual(at("files"));
  const skill = setup().skills[0]!;
  // Another skill's text, and a file that says nothing of one: read with the bytes, which the writer does as it writes them.
  for (const [path, files] of [
    ["files", [file("other/SKILL.md")]],
    ["files", [file("greet/SKILL.md", "a2")]],
    ["upstream", [file("greet/SKILL.md", "a2")]],
  ] as const) {
    const skills = [{ ...skill, upstream: [], [path]: files }];
    expect(await handmade({ skills })).toEqual(at(path));
    await expect(written({ skills })).rejects.toMatchObject({ say: { key: "archive.record", values: { record: "greet", at: path } } });
  }
  const sized = (sizes: number[]) => {
    const listed = sizes.map((_, i) => file(i === 0 ? "greet/SKILL.md" : `greet/${i}.md`, `a${i + 1}`));
    return productProblem(
      "skills",
      { ...skill, files: listed, upstream: [] },
      known((id) => sizes[Number(id.slice(1)) - 1]!),
    );
  };
  expect([sized([1, MAX_FILE_BYTES]), sized([1, MAX_FILE_BYTES + 1])]).toEqual([undefined, { at: "files" }]);
  expect([sized([0, ...Array<number>(4).fill(MAX_FILE_BYTES)]), sized([1, ...Array<number>(4).fill(MAX_FILE_BYTES)])]).toEqual([undefined, { at: "files" }]);
});

test("a SKILL.md of more values than any has is refused before it is read as YAML, which takes a kilobyte for each", async () => {
  const bytes = new TextEncoder().encode(`---\nname: greet\ndescription: Greets\nmore: [${"0,".repeat(900_000)}0]\n---\n`);
  const archive = await written();
  archive.bytes.set("files/a1", bytes);
  forge(archive, "files/a1", (text) => text);
  const before = process.resourceUsage().maxRSS;
  expect(await problems(archive)).toContainEqual({ key: "archive.limit", values: { record: "sk1", at: "files", max: 50_000 } });
  expect((process.resourceUsage().maxRSS - before) / 1024).toBeLessThan(300);
  // One of a length the product takes no more, which it stored before, is read as it is.
  const long = new TextEncoder().encode(`---\nname: greet\ndescription: Greets\nmore: ${"x".repeat(2 * MAX_FRONTMATTER)}\n---\n`);
  const stored = await written();
  stored.bytes.set("files/a1", long);
  forge(stored, "files/a1", (text) => text);
  expect((await readArchive(stored)).ok).toBe(true);
  // An export names the skill, for its owner to shorten it, before it writes anything.
  const out = memoryArchive();
  const { items: _items, changes: _changes, takes: _takes, ...held } = setup();
  const files = FILES.map((f) => (f.id === "a1" ? { ...f, size: bytes.length, bytes: each([bytes]) } : f));
  await expect(writeArchive(out, { ...DATA, rows: each(ROWS), files, ...held }, "dispand 0.1.0")).rejects.toMatchObject({
    say: { key: "archive.limit", values: { record: "greet", at: "files", max: 50_000 } },
  });
  expect(out.bytes.size).toBe(0);
});

test("a plugin's files are ones the product keeps: a skill site's as packages, and native ones of a session's size together", async () => {
  const at = (record: string, path: string) => ({ key: "archive.record", values: { record, at: path } });
  const file = (path: string, fileId = "a1") => ({ path, fileId });
  for (const files of [
    [file("x/notes.txt")],
    [file("x/SKILL.md"), file("x/notes.txt", "a2"), file("x/NOTES.txt", "a2")],
    [file("greet/SKILL.md"), file("other/notes.txt", "a2")],
  ])
    expect(await forged("plugins", "pl2", (r) => (r.files = files)), JSON.stringify(files)).toEqual([at("pl2", "files")]);
  // Each skill of a site is a package of its own, of as many bytes.
  const [git, site] = setup().plugins;
  const large = known(() => MAX_FILE_BYTES);
  const files = ["a", "b"].flatMap((folder) => ["SKILL.md", "1", "2", "3"].map((name) => file(`${folder}/${name}`)));
  // One installed for none of its skills has none.
  for (const kept of [files, []]) expect(productProblem("plugins", { ...site!, files: kept } as never, large)).toBeUndefined();
  expect(productProblem("plugins", { ...site!, files: [...files, file("b/4")] } as never, large)).toEqual({ at: "files" });
  const native = (count: number, size: number) => {
    const files = Array.from({ length: count }, (_, i) => file(`${i}.bin`));
    return productProblem(
      "plugins",
      { ...git!, native: { ...(git as { native: object }).native, files } } as never,
      known(() => size),
    );
  };
  expect(native(3, 10 * 1024 * 1024)).toEqual({ at: "native.files", max: MAX_RUNNER_BYTES });
  expect([native(11, 1024 * 1024), native(1, MAX_RUNNER_BYTES)]).toEqual([undefined, undefined]);
});

test("what one record allows depends on another: keys, headers and prices go only where the product sends them", async () => {
  const at = (record: string, path: string) => ({ key: "archive.record", values: { record, at: path } });
  // A header to a tool that signs in, one sent in clear, a price on a CLI, a free model of a provider that charges.
  expect(await forged("tools", "tl1", (r) => (r.auth = "none"))).toEqual([at("s3", "toolId")]);
  expect(await forged("tools", "tl1", (r) => (r.url = "http://mcp.example.com/mcp"))).toContainEqual({
    key: "archive.secretOrigin",
    values: { record: "s3", id: "tl1" },
  });
  expect(await forged("prices", "pr2", (r) => (r.harnessId = "h3"))).toEqual([at("pr2", "rates")]);
  // A key to a model's address in clear, and an item of a trigger that takes none.
  expect(await forged("harnesses", "h3", (r) => (r.baseUrl = "http://models.example.com"))).toEqual([at("h3", "baseUrl")]);
  expect(await forged("items", "it1", (r) => (r.triggerId = "tr2"))).toEqual([at("it1", "triggerId")]);
  // Text no database stores, wherever it is.
  expect(await forged("runners", "rn1", (r) => (r.name = "a\0b"))).toEqual([at("rn1", "name")]);
});
