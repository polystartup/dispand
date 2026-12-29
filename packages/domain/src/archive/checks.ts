import { parse } from "yaml";
import { type Cell, parseCellText, databaseLower } from "../data/fields.ts";
import { withoutCredentials } from "../harnesses/model.ts";
import { inputRefusal } from "../rpc/context.ts";
import { PackageError, readSkill, splitSkillMd } from "../skills/package.ts";
import { oneLine } from "../text.ts";
import { originOf, splitSecretUrl } from "../tools/store.ts";
import {
  type ArchiveField,
  type Attempt,
  cellIssue,
  type ArchiveRow,
  checkCells,
  checkFiles,
  checkParent,
  ENTRY_BYTES,
  type Held,
  type HistoryKind,
  ID_BYTES,
  isHistory,
  type Kind,
  kindOf,
  KINDS,
  LATER_KINDS,
  type LaterKind,
  MAX_HELD_BYTES,
  refuse,
  type RowCells,
  type Schema,
  type SetupKind,
  type TableOfFile,
  type TableOfRow,
} from "./format.ts";
import { FIELD_BYTES, type Ids, TABLE_BYTES } from "./held.ts";
import { checkIds, checkRepeats, type Has, idsInCode, idsInTexts } from "./ids.ts";
import { type Known, KNOWN_BYTES } from "./known.ts";
import { DIGEST_BYTES, Seen, SEEN_BYTES, Tally } from "./numbers.ts";
import { OWNER_BYTES, ownerChecker } from "./owners.ts";
import { COUNTS, productProblem } from "./product.ts";
import type { HistoryRecord, RecordOf } from "./history.ts";
import type { SetupRecord } from "./setup.ts";

/** The kinds the writer takes as streams, which others name, in any order: their ids are read before any is checked. */
export const NUMBERED = ["items", "changes", "takes", ...LATER_KINDS] as const;
type Numbered = (typeof NUMBERED)[number];

/** What the reader holds of each record besides its id, for as long as it reads: what others are checked by, as `known.ts`, `held.ts` and `read.ts` keep it. */
const KEPT_BYTES: Partial<Record<Kind, number>> = {
  tables: TABLE_BYTES,
  fields: FIELD_BYTES,
  // Its size, the table whose rows name it, its Job, and the folder a `SKILL.md` was read for.
  files: ENTRY_BYTES + 4 + 4 + 4 + DIGEST_BYTES,
  texts: ENTRY_BYTES + 1,
  // The versions of a workflow that are there, and those a chat opens; the conversation of a Job.
  workflows: 2 * SEEN_BYTES,
  versions: 2 * SEEN_BYTES,
  jobs: 4,
  ...OWNER_BYTES,
  // And its Job.
  steps: 4 + OWNER_BYTES.steps,
  ...KNOWN_BYTES,
};
/** What it holds of each record of one kind while it checks that kind, and drops: what there is one of, and what is counted. */
const onceBytes = (kind: Kind) =>
  SEEN_BYTES * (kind === "tables" ? 1 : kind === "fields" ? 2 : Object.keys(ONE[kind as SetupKind] ?? {}).length + (COUNTS[kind as SetupKind] ? 1 : 0));

/** The bytes the reader holds of all the records of an archive, by how many there are: a line is one, or a part of one. */
export function heldBytes(counts: Partial<Record<Kind, number>>, choices: number): number {
  let kept = choices * SEEN_BYTES;
  let once = 0;
  for (const kind of KINDS) {
    const count = counts[kind] ?? 0;
    kept += count * (ID_BYTES + (KEPT_BYTES[kind] ?? 0));
    once = Math.max(once, count * onceBytes(kind));
  }
  return kept + once;
}
/** Refuses an archive of more records than the reader has room for. */
export function checkHeld(counts: Partial<Record<Kind, number>>, choices: number): void {
  const held = heldBytes(counts, choices);
  if (held > MAX_HELD_BYTES) refuse("archive.tooManyHeld", { held: Math.ceil(held / 2 ** 20), max: MAX_HELD_BYTES / 2 ** 20 });
}

/** Checks that each reference cell names a row of the table its field refers to. */
export function checkReferences(row: RowCells, schema: Schema, tableOfRow: TableOfRow): void {
  for (const [fieldId, cell] of Object.entries(row.cells)) {
    if (typeof cell !== "string") continue;
    const field = schema.field(fieldId)!;
    if (field.type !== "reference") continue;
    const table = tableOfRow.get(cell);
    if (table === undefined) refuse("archive.noRow", { record: row.id, field: field.name, id: cell });
    if (table !== field.referencesTableId) refuse("archive.otherTable", { record: row.id, field: field.name, id: cell });
  }
}

/** Checks a row against its table and the others' ids. What its references name waits until every row is known (`checkReferences`). */
export function checkRow(row: ArchiveRow, schema: Schema, has: Has, files: Held, tableOfFile: TableOfFile): void {
  checkIds("rows", row, has);
  checkCells(row, schema);
  checkFiles(row, schema, files, tableOfFile);
  checkParent(row, schema);
}

/** Checks a change's cells, before and after, as its row's. */
export function checkChange(
  { id, tableId, before, after }: SetupRecord<"changes">,
  schema: Schema,
  files: Held,
  tableOfFile: TableOfFile,
  tableOfRow: TableOfRow,
): void {
  for (const cells of [before, after]) {
    checkCells({ id, tableId, cells }, schema);
    checkFiles({ id, tableId, cells }, schema, files, tableOfFile);
    checkReferences({ id, tableId, cells }, schema, tableOfRow);
  }
}

/**
 * A change with its cells as its table's fields are now, which an edit since it was made left as they were: none of a field
 * that is gone, each other converted as the edit converted its row's (`convertCells`), or null when it no longer fits or
 * names a row or files that are gone.
 */
export function fitChange(change: SetupRecord<"changes">, fields: Map<string, ArchiveField>, files: Held, tableOfRow: TableOfRow): SetupRecord<"changes"> {
  const fit = (field: ArchiveField, value: Cell): Cell => {
    const hasChoice = (id: string) => field.choices.some((c) => c.id === id);
    if (field.type === "attachment" && Array.isArray(value)) {
      const kept = value.filter((id) => files.has(id));
      return kept.length === value.length ? value : kept.length > 0 ? kept : null;
    }
    if (field.type === "reference") return typeof value === "string" && tableOfRow.get(value) === field.referencesTableId ? value : null;
    if (!cellIssue({ ...field, hasChoice }, value)) return value;
    // Of what it was, only its text is known: as a retype reads it.
    const parsed = value === null || Array.isArray(value) ? undefined : parseCellText(field, String(value));
    return parsed?.ok ? parsed.value : null;
  };
  const cells = (values: Record<string, Cell>) =>
    Object.fromEntries(
      Object.entries(values).flatMap(([id, value]) => {
        const field = fields.get(id);
        return field?.tableId === change.tableId ? [[id, fit(field, value)]] : [];
      }),
    );
  return { ...change, before: cells(change.before), after: cells(change.after) };
}

/** A time as every other text of the same one. */
const sameTime = (time: string) => time.replace(/(?:\.0*|(\.\d*[1-9])0*)?Z$/, "$1");
/** What a workspace has one of, by what says so in the problem: the database's unique keys, and what an import finds a record by. Null: not held to it. */
const ONE: { [K in SetupKind | LaterKind]?: Record<string, (record: RecordOf<K>) => unknown[] | null> } = {
  people: { email: (p) => [p.email], owner: (p) => (p.organizationRole === "owner" ? [] : null) },
  invitations: { email: (i) => [i.email] },
  teams: { name: (t) => [databaseLower(t.name)], builtin: (t) => (t.builtin === null ? null : [t.builtin]) },
  marketplaces: { url: (m) => [m.url] },
  pluginTables: { tableId: (t) => [t.tableId] },
  plugins: { name: (p) => (p.source === "generated" ? [p.name] : null), entryName: (p) => (p.source === "generated" ? null : [p.marketplaceId, p.entryName]) },
  tools: { name: (t) => [t.plugin?.pluginId, databaseLower(t.name)] },
  skills: { name: (s) => [s.name], builtIn: (s) => (s.builtIn ? [] : null) },
  agents: { builtIn: (a) => (a.builtIn ? [] : null) },
  items: { key: (i) => [i.triggerId, i.key] },
  takes: { rowId: (t) => [t.triggerId, t.rowId] },
  grants: {
    subject: ({ item, subject: s }) => [item.kind, item.id, s.kind, s.kind === "person" ? s.personId : s.kind === "team" ? s.teamId : null],
  },
  memories: { path: (m) => [m.tableId, m.agentId, m.path] },
  budgets: { kind: (b) => [b.kind, b.agentId, b.triggerId] },
  prices: { model: (p) => [p.harnessId, p.model] },
  decisions: { action: (d) => [d.agentId, d.toolId, d.action] },
  secrets: {
    field: (s) => [
      ...[s.field, "harnessId" in s ? s.harnessId : "toolId" in s ? s.toolId : "runnerId" in s ? s.runnerId : s.triggerId],
      s.field === "header" ? s.name : "issuer" in s ? s.issuer : null,
    ],
    webhookUrlHash: (s) => (s.field === "webhookUrlHash" ? [s.value] : null),
    runnerTokenHash: (s) => (s.field === "runnerTokenHash" ? [s.value] : null),
  },
  jobs: { rerunOfId: (j) => (j.rerunOfId ? [j.rerunOfId] : null) },
  cases: { jobId: (c) => (c.jobId ? [c.jobId] : null) },
  steps: { nodeId: (s) => [s.jobId, s.nodeId, s.iteration], sessionId: (s) => (s.sessionId ? [s.sessionId] : null) },
  reads: { source: (r) => [r.conversationId, r.source] },
  limits: { item: (l) => [l.jobId, l.item.kind, l.item.id] },
  queued: { messageId: (q) => (q.messageId ? [q.messageId] : null) },
  spending: {
    period: (s) => [s.scope, s.agentId, s.triggerId, s.jobId, s.period, s.periodStart && sameTime(s.periodStart)],
  },
  endedBudgets: { kind: (b) => [b.kind, b.triggerId] },
  questions: {
    sessionQuestion: (q) => (q.sessionId && q.sessionQuestion !== null ? [q.sessionId, q.sessionQuestion] : null),
    rootId: (q) => (q.rootId && q.status === "pending" ? [q.rootId] : null),
  },
  conflicts: {
    field: (c) => ["agentId" in c ? c.agentId : "toolId" in c ? c.toolId : "triggerId" in c ? c.triggerId : "tableId" in c ? c.tableId : c.skillId, c.field],
  },
  releaseNotes: { sha: (r) => [r.pluginId, r.sha] },
  fires: { scheduledFor: (f) => [f.triggerId, f.workflowId, sameTime(f.scheduledFor)] },
  eventFires: { eventId: (f) => [f.triggerId, f.eventId] },
  privateMemories: { path: (m) => [m.personId, m.agentId, m.path] },
  revisions: { revision: (r) => [r.memoryId, r.revision] },
  pins: { pageId: (p) => [p.pageId, p.personId] },
  enrollments: { harness: (e) => [e.runnerId, e.harness], enrolledAs: (e) => [e.enrolledAs] },
  planCaps: { harness: (c) => [c.personId, c.harness] },
  clients: { identifier: (c) => [c.identifier] },
  resources: { identifier: (r) => [r.identifier] },
  refreshTokens: { hash: (t) => [t.hash] },
  accessTokens: { hash: (t) => (t.hash === null ? null : [t.hash]) },
  assertions: { digest: (a) => [a.digest] },
  pushSubscriptions: { endpoint: (s) => [s.endpoint] },
  pushDeliveries: { aboutId: (d) => [d.aboutId, d.subscriptionId] },
  notificationSettings: { personId: (s) => [s.personId] },
  summaries: { personId: (s) => [s.personId] },
  emailSends: { personId: (s) => [s.personId] },
  emailDeliveries: { aboutId: (d) => [d.aboutId, d.personId] },
};

/** A secret is of a record that has such a one, and of the address it was kept for: it goes to no other. */
function checkSecret(secret: SetupRecord<"secrets">, known: Known) {
  const { id: record, field } = secret;
  const missing = (id: string) => refuse("archive.secretField", { record, id, field });
  if ("harnessId" in secret) {
    const harness = known.harness(secret.harnessId);
    if (harness.kind === "claude-code" || harness.kind === "codex") return missing(secret.harnessId);
    if (secret.field === "baseUrl" && !harness.isAt(withoutCredentials(secret.value))) refuse("archive.secretOrigin", { record, id: secret.harnessId });
  } else if ("triggerId" in secret) {
    const trigger = known.trigger(secret.triggerId);
    if (trigger.kind !== "webhook" || (field === "signingSecret" && !trigger.signed)) missing(secret.triggerId);
  } else if ("toolId" in secret) {
    const tool = known.tool(secret.toolId);
    if (tool.auth === null || (field.startsWith("oauth") && tool.auth !== "oauth") || (field === "pluginUrl" && !tool.hasPluginAddress))
      return missing(secret.toolId);
    // Its plugin's address may be anywhere, and must be the one its record shows.
    if (secret.field === "pluginUrl" && !tool.isPluginAddress(splitSecretUrl(secret.value).url)) refuse("archive.secretOrigin", { record, id: secret.toolId });
    const origin = secret.field === "header" ? secret.origin : secret.field === "url" ? originOf(secret.value.url) : undefined;
    if (origin !== undefined && !tool.isOf(origin)) refuse("archive.secretOrigin", { record, id: secret.toolId });
  }
}

/** Checks a record against what the product takes (`product.ts`), and that it isn't one more than the product has. `counted`: how many there are so far. */
function checkProduct<K extends SetupKind | LaterKind>(kind: K, record: RecordOf<K>, known: Known, counted: Tally): void {
  // What every procedure refuses first: a text the database can't store. How deep it nests is the schemas' to bound.
  const refused = inputRefusal(record);
  if (refused?.key === "validation.unstorable") refuse("archive.record", { record: record.id, at: oneLine(String(refused.values?.field)) });
  const problem = productProblem(kind, record, known);
  if (problem?.max !== undefined) refuse("archive.limit", { record: record.id, at: problem.at, max: problem.max });
  if (problem) refuse("archive.record", { record: record.id, at: problem.at });
  const count = COUNTS[kind];
  const of = count?.of(record, known);
  if (!count || !of) return;
  // Said once, at the first past the limit.
  if (counted.up(of) === count.max + 1) refuse("archive.limit", { record: record.id, at: count.at, max: count.max });
}

/**
 * What a `SKILL.md`'s frontmatter may hold of the marks that part its values, each of which takes a kilobyte once it is read
 * as YAML: a million of them, in a file of the size the product takes, took a gigabyte.
 */
const MAX_FRONTMATTER_MARKS = 50_000;

/** What the `SKILL.md` of each folder of some skills must say, by the file that holds it, whose text is of one folder alone: read as the files' bytes are. */
export class SkillTexts {
  readonly #folders = new Map<string, { record: string; at: string; folder: string }>();
  add({ id: record, files, upstream }: SetupRecord<"skills">): void {
    for (const [at, list] of [
      ["files", files],
      ["upstream", upstream],
    ] as const)
      for (const { path, fileId } of list) {
        const [folder, name, ...deeper] = path.split("/");
        if (name !== "SKILL.md" || deeper.length > 0) continue;
        const other = this.#folders.get(fileId);
        if (other && other.folder !== folder) refuse("archive.record", { record, at });
        if (!other) this.#folders.set(fileId, { record, at, folder: folder! });
      }
  }
  /** The files to read, with the folder each is in. */
  *files(): Generator<{ id: string; folder: string }> {
    for (const [id, { folder }] of this.#folders) yield { id, folder };
  }
  has(fileId: string): boolean {
    return this.#folders.has(fileId);
  }
  /** Checks a file's text for the folder it is in, as the product does when it stores a package. */
  check(fileId: string, content: Uint8Array): void {
    const { record, at, folder } = this.#folders.get(fileId)!;
    const marks = splitSkillMd(Buffer.from(content).toString())?.frontmatter.match(/[-,:?[\]{}#&*!|>\n]/g)?.length ?? 0;
    if (marks > MAX_FRONTMATTER_MARKS) refuse("archive.limit", { record, at, max: MAX_FRONTMATTER_MARKS });
    try {
      // One stored before the product bounded a frontmatter's length is as long as it was.
      readSkill(folder, { path: `${folder}/SKILL.md`, content }, (frontmatter) => parse(frontmatter, { logLevel: "error" }));
    } catch (err) {
      if (!(err instanceof PackageError)) throw err;
      refuse("archive.record", { record, at });
    }
  }
}

/** A Job in no conversation, which everyone in the workspace reads. No place is as high. */
const IN_NONE = 2 ** 32 - 1;

/**
 * Checks parsed records of the setup, the history and the install against the rest of the archive and the product: what each names, what
 * there is one of, and what the product takes. Kind after kind, in the order of `KINDS`: a step is given before what names it,
 * and a workflow's versions before the Jobs that run them. So what one kind alone is checked with is dropped after it. `ids`:
 * those of `NUMBERED`, all read. `jobOfFile`: one more than the place of a file's Job, 0 for none.
 * `room`: how many records of a kind there will be at most, when that is known.
 */
export function recordChecker(known: Known, has: Has, ids: Record<Numbered, Ids>, jobOfFile: (id: string) => number, room: (kind: Kind) => number = () => 0) {
  let current: Kind | undefined;
  /** What the kind has one of, by the place that says so. */
  let taken = new Map<string, Seen>();
  let counted = new Tally();
  /** Each workflow's versions there are: a Job runs one of them. */
  let versions = new Seen(room("workflows") + room("versions"));
  /** Those a chat opens: a run of one is a conversation. */
  let chats = new Seen(room("workflows") + room("versions"));
  /** At each Job's place, one more than that of its conversation, or `IN_NONE`: 0 for a Job that isn't checked. */
  let conversations = new Uint32Array();
  /** One more than the place of each step's Job, at the step's: 0 for a step that isn't checked. */
  let jobOfStep = new Uint32Array();
  const checkOwners = ownerChecker(ids, room, {
    ofFile: jobOfFile,
    ofStep: (place) => jobOfStep[place],
    conversationOf: (place) => conversations[place],
  });
  function begin(kind: Kind): void {
    current = kind;
    // Dropped before others are made.
    taken = new Map();
    counted = new Tally();
    taken = new Map(Object.keys(ONE[kind as SetupKind] ?? {}).map((at) => [at, new Seen(room(kind))]));
    if (kind in COUNTS) counted = new Tally(room(kind));
    if (kind === "jobs") conversations = new Uint32Array(ids.jobs.size);
    if (kind !== "steps") return;
    versions = new Seen();
    chats = new Seen();
    jobOfStep = new Uint32Array(ids.steps.size);
  }
  /** Refuses a record of one Job that names a step of another: who may read it is read of its Job. */
  function checkStep({ id: record, stepId, jobId }: { id: string; stepId?: unknown; jobId?: unknown }): void {
    if (kindOf(stepId) !== "steps" || kindOf(jobId) !== "jobs") return;
    const job = jobOfStep[ids.steps.place(stepId as string)];
    if (job && job !== ids.jobs.place(jobId as string) + 1) refuse("archive.record", { record, at: "stepId" });
  }
  function checkHistory<K extends HistoryKind>(kind: K, record: HistoryRecord<K>): void {
    for (const named of idsInTexts(record))
      if (!named.kind || !has(named.kind, named.id)) refuse("archive.noRecord", { record: record.id, at: "texts", id: named.id });
    checkStep(record);
    if (kind === "steps") jobOfStep[ids.steps.place(record.id)] = ids.jobs.place((record as HistoryRecord<"steps">).jobId) + 1;
    checkOwners(kind, record);
    if (kind === "versions") {
      const { workflowId, version, def } = record as HistoryRecord<"versions">;
      if (def.trigger.field.type === "chat") chats.add([workflowId, version]);
      // The current one of a workflow that isn't deleted is with it.
      if (!versions.add([workflowId, version])) refuse("archive.oneOnly", { record: record.id, at: "version" });
    }
    if (kind === "cases") {
      // Everyone reads a case: of a Job in a conversation, it would tell what that one's person alone may read.
      const { id, jobId } = record as HistoryRecord<"cases">;
      const of = jobId === null ? undefined : conversations[ids.jobs.place(jobId)];
      if (of && of !== IN_NONE) refuse("archive.record", { record: id, at: "jobId" });
    }
    if (kind === "jobs") {
      const { id, workflowId, version, conversationId, def } = record as HistoryRecord<"jobs">;
      conversations[ids.jobs.place(id)] = conversationId === null ? IN_NONE : ids.jobs.place(conversationId) + 1;
      if (workflowId !== null && !versions.has([workflowId, version])) refuse("archive.record", { record: id, at: "version" });
      // A chat, an agent's or a workflow's, is its own conversation (`createJob`, `createRun`): in another, that one's person would read it.
      const isChat = def === null ? chats.has([workflowId, version]) : def.trigger.field.type === "chat";
      if (isChat && conversationId !== id) refuse("archive.record", { record: id, at: "conversationId" });
    }
  }
  /** Refuses each Job in a conversation that isn't one, once all are checked: who may read it is read of that Job, which names itself. */
  function checkConversations(attempt: Attempt): void {
    for (const [place, of] of conversations.entries()) {
      if (of === 0 || of === IN_NONE || conversations[of - 1] === of || conversations[of - 1] === 0) continue;
      attempt(() => refuse("archive.record", { record: ids.jobs.at(place), at: "conversationId" }));
    }
  }
  function check<K extends SetupKind | LaterKind>(kind: K, record: RecordOf<K>): void {
    if (kind !== current) begin(kind);
    checkIds(kind, record, has);
    checkRepeats(kind, record);
    for (const [at, valuesOf] of Object.entries<(record: RecordOf<K>) => unknown[] | null>(ONE[kind] ?? {})) {
      const values = valuesOf(record);
      if (values === null) continue;
      if (!taken.get(at)!.add(values)) refuse("archive.oneOnly", { record: record.id, at });
    }
    if (isHistory(kind)) checkHistory(kind, record as HistoryRecord<HistoryKind>);
    if (kind === "workflows") {
      const { id, version, def } = record as SetupRecord<"workflows">;
      versions.add([id, version]);
      if (def.trigger.field.type === "chat") chats.add([id, version]);
    }
    if (kind === "secrets") checkSecret(record as SetupRecord<"secrets">, known);
    if (kind === "pages") {
      for (const { code } of (record as SetupRecord<"pages">).approvals)
        for (const named of idsInCode(code))
          if (!named.kind || !has(named.kind, named.id)) refuse("archive.noRecord", { record: record.id, at: "approvals[].code", id: named.id });
    }
    checkProduct(kind, record, known, counted);
  }
  return { check, checkConversations };
}
