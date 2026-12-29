// @module-tag long-running
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import { expect, onTestFinished, test } from "vitest";
import { AUDIT_ACTIONS } from "../audit/model.ts";
import { SETUP } from "./setup.ts";
import { type EntryReader, type EntryWriter, type MemoryArchive, memoryArchive } from "./entries.ts";
import { fileEntry, HISTORY_KINDS, type HistoryKind, marksOf, MAX_RECORD_CHARACTERS, recordsEntry } from "./format.ts";
import { HISTORY, type HistoryRecord } from "./history.ts";
import { inCode } from "./ids.ts";
import { readArchive } from "./read.ts";
import type { Repair } from "./repairs.ts";
import { DATA, FILES, forged, handmade, type History, history, put, readHistory, readModel, refusal, ROWS, setup, withHistory } from "./test-fixture.ts";
import { all, decode, each, forge, manifestOf, problems } from "./test-support.ts";
import { writeArchive } from "./write.ts";

test("a workspace's history reads back as written, private and shared, every kind and form of it", async () => {
  const archive = await withHistory();
  for (const kind of HISTORY_KINDS) expect(manifestOf(archive).counts[kind], kind).toBe(history()[kind].length);
  const read = await readHistory(archive);
  expect(read).toEqual(history());
  // Whose each private one is, as the product tells it: a conversation not shared, what it consulted, a memory, a page.
  const jobs = new Map(read.jobs.map((j) => [j.id, j]));
  const readers = (id: string) => {
    const { conversationId } = jobs.get(id)!;
    const conversation = conversationId && jobs.get(conversationId)!;
    return conversation && conversation.sharedAt === null ? conversation.ownerId : "everyone";
  };
  expect(["j1", "j2", "j3", "j7", "j11"].map(readers)).toEqual(["p2", "everyone", "p2", "everyone", "p2"]);
  expect([read.privateMemories[0]!.personId, read.ownPages[0]!.ownerId, read.pins[1]!.personId]).toEqual(["p2", "p2", "p2"]);
  // Again, from the same archive: each is a stream.
  expect(await readHistory(archive)).toEqual(read);
  // The file a message carries, as its Job's.
  const files = await all((await readModel(archive)).files);
  expect(files.find((f) => f.id === "a3")).toMatchObject({ jobId: "j1", ownerId: "p2", mediaType: "image/png" });
});

test("a text the writer is given already named as an archive's own is refused, as no row of the product holds one", async () => {
  const messages = history().messages.map((m, i) => (i === 0 ? { ...m, text: { textId: "tx1" } } : m));
  await expect(withHistory({ messages })).rejects.toMatchObject({ say: { key: "archive.record", values: { record: history().messages[0]!.id, at: "text" } } });
});

test("a page that names a Job the archive holds keeps its mark as it is", async () => {
  const { pages } = setup();
  const code = `{{dispand:${history().jobs[0]!.id}}}`;
  const marked = pages.with(0, { ...pages[0]!, approvals: pages[0]!.approvals.with(1, { ...pages[0]!.approvals[1]!, code }) });
  const repairs: Repair[] = [];
  const read = await readModel(await withHistory({ pages: marked }, memoryArchive(), repairs));
  expect((await all(read.pages)).find((p) => p.id === pages[0]!.id)!.approvals[1]!.code).toBe(code);
  expect(repairs.filter((r) => r.kind === "pages")).toEqual([]);
});

test("a picture of a conversation is checked as any other: its bytes must be that image", async () => {
  const archive = await withHistory();
  forge(archive, fileEntry("a3"), () => "<script></script>");
  forge(archive, recordsEntry("files"), (text) => text.replace(/("name":"photo.png".*?"size":)\d+/, "$117"));
  expect(await problems(archive)).toEqual([{ key: "archive.notImage", values: { entry: "files/a3" } }]);
});

/** For each kind: a record, a place whose id then names nothing, and a value over a limit, where the kind has one. */
const HOSTILE: Record<HistoryKind, { id: string; named: [at: string, id: string, inMap?: string]; over?: [at: string, value: unknown, max: number] }> = {
  deletedWorkflows: { id: "dw1", named: ["ownerId", "p9"], over: ["name", "x".repeat(101), 100] },
  versions: { id: "v3", named: ["workflowId", "w9"], over: ["def.edges", Array(201).fill({}), 200] },
  roots: { id: "ro1", named: ["jobId", "j99"], over: ["jobs", 2 ** 31, 2 ** 31 - 1] },
  jobs: { id: "j1", named: ["ownerId", "p9"], over: ["agentName", "x".repeat(201), 200] },
  cases: { id: "sc2", named: ["input.eventId", "ev99"], over: ["note", "x".repeat(1001), 1000] },
  steps: { id: "sr2", named: ["resumeAfter.sessionId", "cs9"], over: ["nodeId", "x".repeat(201), 200] },
  messages: { id: "m1", named: ["authorId", "p9"], over: ["files", Array(21).fill({}), 20] },
  artifacts: { id: "ar1", named: ["messageId", "m99"], over: ["title", "x".repeat(121), 120] },
  reads: { id: "rd1", named: ["source.jobId", "j99"] },
  limits: { id: "lm1", named: ["item.id", "ag9"] },
  queued: { id: "q1", named: ["skillId", "sk9"], over: ["text", "x".repeat(100_001), 100_000] },
  sessions: { id: "cs1", named: ["stepId", "sr9"], over: ["turnId", "x".repeat(201), 200] },
  transcript: { id: "ti1", named: ["sessionId", "cs9"], over: ["files", Array(21).fill({}), 20] },
  spending: { id: "sp2", named: ["agentId", "ag9"], over: ["settledMicros", 2 ** 53, Number.MAX_SAFE_INTEGER] },
  calls: { id: "ca1", named: ["harnessId", "h9"], over: ["model", "x".repeat(201), 200] },
  toolEffects: { id: "te1", named: ["toolId", "tl9"], over: ["action", "x".repeat(201), 200] },
  helpers: { id: "hl1", named: ["stepId", "sr9"], over: ["description", "x".repeat(1001), 1000] },
  endedBudgets: { id: "eb1", named: ["setById", "p9"], over: ["cents", 100_000_001, 100_000_000] },
  questions: { id: "qu1", named: ["proposalId", "pp9"], over: ["about.tool", "x".repeat(4001), 4000] },
  proposals: { id: "pp1", named: ["questionId", "qu99"], over: ["plugin", "x".repeat(101), 100] },
  setupSteps: { id: "ss2", named: ["manager.toId", "p9"], over: ["note", "x".repeat(201), 200] },
  conflicts: { id: "cf1", named: ["toolId", "tl9"], over: ["field", "x".repeat(4001), 4000] },
  releaseNotes: { id: "rl1", named: ["jobId", "j99"], over: ["version", "x".repeat(201), 200] },
  fires: { id: "fi1", named: ["jobId", "j99"], over: ["message", "x".repeat(200_001), 200_000] },
  events: { id: "ev3", named: ["about.jobId", "j99"], over: ["about.cause", "x".repeat(201), 200] },
  eventFires: { id: "ef2", named: ["eventId", "ev9"], over: ["message", "x".repeat(200_001), 200_000] },
  notes: { id: "no1", named: ["addresseeId", "p9"], over: ["text", "x".repeat(2001), 2000] },
  polls: { id: "po1", named: ["triggerId", "tr9"], over: ["found", 2 ** 31, 2 ** 31 - 1] },
  audit: { id: "au1", named: ["details.rowId", "r9"], over: ["details.agentName", "x".repeat(200_001), 200_000] },
  privateMemories: { id: "pm1", named: ["personId", "p9"], over: ["body", "x".repeat(8001), 8000] },
  revisions: { id: "rv2", named: ["memoryId", "pm9"], over: ["body", "x".repeat(8001), 8000] },
  ownPages: { id: "op1", named: ["ownerId", "p9"], over: ["title", "x".repeat(101), 100] },
  widgets: { id: "wi2", named: ["triggerId", "tr99"], over: ["layout.lg.h", 101, 100] },
  pins: { id: "pi2", named: ["personId", "p9"] },
};

test("in each kind, an id that names nothing, a value over its limit and a key the format doesn't have are each their own problem", async () => {
  for (const kind of HISTORY_KINDS) {
    const { id, named, over } = HOSTILE[kind];
    expect(await forged(kind, id, (r) => put(r, named[0], named[1])), kind).toEqual([
      { key: "archive.noRecord", values: { record: id, at: named[2] ?? named[0], id: named[1] } },
    ]);
    if (over)
      expect(await forged(kind, id, (r) => put(r, over[0], over[1])), kind).toEqual([
        { key: "archive.limit", values: { record: id, at: over[0], max: over[2] } },
      ]);
    expect(await forged(kind, id, (r) => (r.somethingElse = 1)), kind).toEqual([{ key: "archive.unknownKey", values: { record: id, key: "somethingElse" } }]);
  }
});

test("a widget points at a record of its own kind only, down to its fields", async () => {
  // The writer leaves out a field that isn't one.
  for (const [id, at, other] of [
    ["wi1", "workflowId", "tr1"],
    ["wi2", "triggerId", "w1"],
    ["wi3", "tableId", "f1"],
    ["wi3", "coverFieldId", "t1"],
    ["wi4", "sort.fieldId", "r1"],
    ["wi4", "fieldIds.0", "t1"],
    ["wi1", "pageId", "pg1"],
  ] as const)
    expect(await forged("widgets", id, (r) => put(r, at, other), at.includes("ield")), `${id} ${at}`).toEqual([
      { key: "archive.record", values: { record: id, at } },
    ]);
  // A thing that is gone has no widget: none is left pointing at nothing.
  expect(await forged("widgets", "wi2", (r) => (r.triggerId = "x1"))).toEqual([{ key: "archive.record", values: { record: "wi2", at: "triggerId" } }]);
});

test("a widget whose fields were deleted keeps those left", async () => {
  const widgets = structuredClone(history().widgets);
  Object.assign(widgets[2]!, { fieldIds: ["f9", "f1"], coverFieldId: "f9" });
  Object.assign(widgets[3]!, { fieldIds: ["f9"], sort: { fieldId: "f9", dir: "asc" } });
  Object.assign(widgets[4]!, { filters: [{ fieldId: "f9", op: "not-empty", value: null }] });
  Object.assign(widgets[5]!, { measure: { op: "sum", fieldId: "f9" }, groupBy: { fieldId: "f9", step: "day" } });
  const read = await readHistory(await withHistory({ widgets }));
  expect(read.widgets.slice(2)).toMatchObject([
    { fieldIds: ["f1"], coverFieldId: null },
    { fieldIds: [], sort: null },
    { filters: [{ fieldId: null }] },
    { measure: { fieldId: null }, groupBy: { fieldId: null } },
  ]);
});

test("a row of the Audit is never refused for its action: one this install doesn't know is an earlier one, by its name", async () => {
  const archive = await withHistory();
  forge(archive, recordsEntry("audit"), (text) =>
    text.replace('"action":"job.created"', '"action":"job.teleported"').replace('{"earlier":"job.retired"}', '{"earlier":"job.failed"}'),
  );
  const { audit } = await readHistory(archive);
  expect(audit.map((row) => row.action)).toEqual([{ earlier: "job.teleported" }, "memory.written", "event.recorded", "job.failed"]);
  // The product's own list says which are known: nothing here is said per action.
  const [row] = history().audit;
  const audited = [...AUDIT_ACTIONS, "tool.renamed"].map((action, i) => ({ ...row!, id: `au${i + 1}`, action: action as (typeof AUDIT_ACTIONS)[number] }));
  const kept = await readHistory(await withHistory({ audit: audited }));
  expect(kept.audit.map((r) => r.action)).toEqual([...AUDIT_ACTIONS, { earlier: "tool.renamed" }]);
  // What a row kept that has no place any more goes, never the row.
  const old = { ...row!, details: { ...row!.details, retired: "x", causeKind: "Not A Kind", agentName: "x".repeat(300) } as never };
  const repairs: Repair[] = [];
  const { audit: mended } = await readHistory(await withHistory({ audit: [old, ...history().audit.slice(1)] }, memoryArchive(), repairs));
  const { causeKind: _, ...details } = row!.details;
  expect(mended[0]!.details).toEqual({ ...details, agentName: "x".repeat(300) });
  // What went is said.
  expect(repairs.map((r) => [r.kind, r.id, r.at, r.change]).toSorted()).toEqual([
    ["audit", "au1", "details.causeKind", "removed"],
    ["audit", "au1", "details.retired", "removed"],
  ]);
});

test("a conversation can't pass for the workspace's, nor a step for another Job's", async () => {
  expect(await forged("jobs", "j11", (r) => (r.conversationId = null))).toEqual([{ key: "archive.record", values: { record: "j11", at: "conversationId" } }]);
  // An agent's chat and a workflow's are each their own conversation; any other Job is in one that is.
  for (const [id, conversationId] of [
    ["j11", "j1"],
    ["j5", "j1"],
    ["j5", null],
    ["j3", "j4"],
    ["j3", "j6"],
  ] as const)
    expect(await forged("jobs", id, (r) => (r.conversationId = conversationId)), `${id} in ${conversationId}`).toEqual([
      { key: "archive.record", values: { record: id, at: "conversationId" } },
    ]);
  expect(await forged("messages", "m11", (r) => (r.stepId = "sr1"))).toEqual([{ key: "archive.record", values: { record: "m11", at: "stepId" } }]);
  // A Job runs a version that is there.
  expect(await forged("jobs", "j5", (r) => (r.version = 9))).toEqual([{ key: "archive.record", values: { record: "j5", at: "version" } }]);
  // The engine reads a Job's own definition before its version's: only an agent's has one, always.
  const def = history().jobs.find((j) => j.id === "j1")!.def;
  for (const conversationId of ["j5", "j1", null])
    expect(await forged("jobs", "j5", (r) => Object.assign(r, { def, conversationId })), `j5 in ${conversationId}`).toContainEqual({
      key: "archive.record",
      values: { record: "j5", at: "def" },
    });
  expect(await forged("jobs", "j2", (r) => (r.def = null))).toEqual([{ key: "archive.record", values: { record: "j2", at: "def" } }]);
  // What waits on a change of a row is said by the change alone.
  expect(await forged("eventFires", "ef3", (r) => (r.status = "deferred"))).toEqual([{ key: "archive.record", values: { record: "ef3", at: "eventId" } }]);
});

test("what the product finds by its id alone is of one Job: a session and its folder, a question, a message, a proposal and a file", async () => {
  const file = [{ fileId: "a3", name: "photo.png", image: true }];
  const { start } = history().steps[0]!;
  const cli = { cliSession: "0f6b", sessionId: null };
  const cases: [HistoryKind, string, Record<string, unknown>, [id: string, at: string]][] = [
    // What is sent to a step's session goes into its transcript, whoever that is of.
    ["steps", "sr2", { sessionId: "cs2" }, ["cs2", "stepId"]],
    ["steps", "sr5", { resumeAfter: { sessionId: "cs2", ended: false } }, ["cs2", "stepId"]],
    ["steps", "sr3", { resumeAfter: { sessionId: "x2", ended: false } }, ["sr3", "resumeAfter.sessionId"]],
    ["steps", "sr1", { start: { ...history().steps[0]!.start, sessionId: "cs2" } }, ["sr1", "start.sessionId"]],
    // A runner goes on with the CLI's session it finds in the folder of another person's step, whose name for it goes with it.
    ["steps", "sr2", { start: { ...start, sessionId: "x2", resume: cli, files: [] }, resume: cli }, ["sr2", "start.runKey"]],
    // An answer goes to the session its question names, a runner's too.
    ["questions", "qu3", { sessionId: "cs1" }, ["qu3", "sessionId"]],
    ["questions", "qu2", { sessionId: "x2" }, ["qu2", "sessionId"]],
    ["steps", "sr2", { codexInputId: "m1" }, ["m1", "jobId"]],
    ["steps", "sr2", { codexInputId: "qu1" }, ["qu1", "jobId"]],
    ["queued", "q2", { messageId: "m11" }, ["q2", "messageId"]],
    ["questions", "qu3", { proposalId: "pp1" }, ["qu3", "proposalId"]],
    ["proposals", "pp1", { questionId: "qu3" }, ["pp1", "questionId"]],
    ["setupSteps", "ss2", { jobId: "j11" }, ["ss2", "manager.fromId"]],
    // A file's bytes are given to the model of whatever chat names it.
    ["messages", "m11", { files: file }, ["m11", "files"]],
    ["queued", "q1", { files: [{ ...file[0]!, fileId: "a1" }] }, ["q1", "files"]],
    ["sessions", "cs2", { queued: [{ text: "", files: file, messageId: null }] }, ["cs2", "queued.files"]],
    ["sessions", "cs2", { queued: [{ text: "", files: [], messageId: "m1" }] }, ["cs2", "queued.messageId"]],
    ["transcript", "ti1", { sessionId: "cs2", files: [] }, ["ti1", "messageId"]],
    ["transcript", "ti1", { sessionId: "cs2" }, ["ti1", "files"]],
    // The end of a consulted Job answers the question it names, while that waits.
    ["questions", "qu2", { status: "pending", consultJobId: "j7" }, ["qu2", "consultJobId"]],
    ["questions", "qu2", { status: "pending", consultJobId: null }, ["qu2", "consultJobId"]],
  ];
  for (const [kind, id, over, [record, at]] of cases)
    expect(await forged(kind, id, (r) => Object.assign(r, over)), `${id} ${JSON.stringify(over)}`).toEqual([{ key: "archive.record", values: { record, at } }]);

  // A consulted Job is in the conversation that asked, or its answer would leave its own.
  const past = history();
  const questions = past.questions.map((q) => (q.id === "qu2" ? { ...q, status: "pending" as const } : q));
  expect((await readHistory(await withHistory({ questions }))).questions).toEqual(questions);
  const jobs = past.jobs.map((j) => (j.id === "j3" ? { ...j, conversationId: "j11" } : j));
  const say = { key: "archive.record", values: { record: "qu2", at: "consultJobId" } };
  expect(await handmade({ jobs, questions })).toEqual([say]);
  expect(await refusal({ jobs, questions }, true)).toEqual(say);
});

test("a text names what is there by its mark, in JSON too; the writer leaves one that names nothing as text", async () => {
  expect(await forged("messages", "m2", (r) => (r.text = `See ${inCode("t9")}`), true)).toEqual([
    { key: "archive.noRecord", values: { record: "m2", at: "texts", id: "t9" } },
  ]);
  expect(await forged("transcript", "ti2", (r) => put(r, "toolCalls.0.args", `{"row":"${inCode("r9")}"}`), true)).toEqual([
    { key: "archive.noRecord", values: { record: "ti2", at: "texts", id: "r9" } },
  ]);
  const messages = history().messages.map((m) => (m.id === "m2" ? { ...m, text: `See ${inCode("t9")} and ${inCode("t1")}` } : m));
  expect((await readHistory(await withHistory({ messages }))).messages[1]!.text).toBe(`See dispand:t9 and ${inCode("t1")}`);
  // JSON of a model's or a tool's must be some.
  expect(await forged("transcript", "ti2", (r) => (r.raw = "{"))).toEqual([{ key: "archive.record", values: { record: "ti2", at: "raw" } }]);
});

test("what a provider signed is read as it is written, a mark in it that names nothing too, in its record or in a text of its own", async () => {
  const [, turn] = history().transcript;
  for (const length of [10, 1_100_000]) {
    const raw = JSON.stringify([{ type: "thinking", thinking: `${"x".repeat(length)} ${inCode("t999")}`, signature: "c2ln" }]);
    const repairs: Repair[] = [];
    const over = { transcript: history().transcript.with(1, { ...turn!, text: inCode("t999"), raw } as typeof turn & object) };
    const archive = await withHistory(over, memoryArchive(), repairs);
    const read = (await readHistory(archive)).transcript[1] as { text: string; raw: unknown };
    expect((typeof read.raw === "string" ? read.raw : await textOf(archive, read.raw)) === raw, `${length}`).toBe(true);
    // Its words are a text as any other.
    expect(read.text).toBe("dispand:t999");
    expect(repairs.map((r) => `${r.id} ${r.at}`)).toEqual(["ti2 text"]);
  }
});

test("what the database has one of is refused twice", async () => {
  const past = history();
  const cases: [HistoryKind, { id: string }, string][] = [
    ["versions", { ...past.versions[0]!, id: "v9" }, "version"],
    // The version a workflow is at is with it.
    ["versions", { ...past.versions[0]!, id: "v9", version: 3 }, "version"],
    ["jobs", { ...past.jobs.find((j) => j.rerunOfId !== null)!, id: "j99" }, "rerunOfId"],
    ["steps", { ...past.steps[3]!, id: "sr9" }, "nodeId"],
    ["steps", { ...past.steps[3]!, id: "sr9", nodeId: "other", sessionId: "x2" } as { id: string }, "sessionId"],
    ["reads", { ...past.reads[0]!, id: "rd9" }, "source"],
    ["spending", { ...past.spending[0]!, id: "sp9", periodStart: "2026-03-01T00:00:00Z" } as { id: string }, "period"],
    ["endedBudgets", { ...past.endedBudgets[0]!, id: "eb9" }, "kind"],
    ["questions", { ...past.questions[4]!, id: "qu99" }, "rootId"],
    ["conflicts", { ...past.conflicts[0]!, id: "cf9" }, "field"],
    ["releaseNotes", { ...past.releaseNotes[0]!, id: "rl9" }, "sha"],
    ["fires", { ...past.fires[0]!, id: "fi9" }, "scheduledFor"],
    ["eventFires", { ...past.eventFires[0]!, id: "ef9" }, "eventId"],
    ["privateMemories", { ...past.privateMemories[0]!, id: "pm9" }, "path"],
    ["revisions", { ...past.revisions[0]!, id: "rv9" }, "revision"],
    ["pins", { ...past.pins[0]!, id: "pi9" }, "pageId"],
  ];
  for (const [kind, record, at] of cases) {
    const archive = await withHistory();
    forge(archive, recordsEntry(kind), (text) => `${text}${JSON.stringify(record)}\n`);
    const say = { key: "archive.oneOnly", values: { record: record.id, at } };
    expect(await problems(archive), `${kind} ${at}`).toEqual([say]);
    expect(await refusal({ [kind]: [...past[kind], record] }, true), `${kind} ${at}`).toEqual(say);
  }
  for (const kind of HISTORY_KINDS) {
    const archive = await withHistory();
    forge(archive, recordsEntry(kind), (text) => `${text}${JSON.stringify(past[kind][0])}\n`);
    expect(await problems(archive), kind).toContainEqual({ key: "archive.twice", values: { record: past[kind][0]!.id } });
  }
});

test("what passes a line is written in parts, and reads back whole", async () => {
  const wide = "\u0001";
  const past = history();
  const over: Partial<History> = {
    messages: past.messages.with(1, { ...past.messages[1]!, text: wide.repeat(1_000_000) }),
    transcript: past.transcript.with(1, { ...(past.transcript[1] as never as object), raw: JSON.stringify(["漢".repeat(999_000)]) } as never),
    steps: past.steps.with(2, {
      ...past.steps[2]!,
      outputs: [1, 2, 3].map((n) => ({ name: `o${n}`, value: wide.repeat(200_000) })),
      error: wide.repeat(200_000),
    }),
    events: past.events.with(0, {
      ...past.events[0]!,
      about: {
        ...(past.events[0]!.about as object),
        before: ["f1", "f2", "f3"].map((fieldId) => ({ fieldId, value: wide.repeat(100_000) })),
      } as never,
    }),
  };
  const archive = await withHistory(over);
  for (const kind of Object.keys(over) as HistoryKind[]) expect(manifestOf(archive).counts[kind], kind).toBeGreaterThan(past[kind].length);
  const read = await readHistory(archive);
  // Never compared by `toEqual`, which would print them.
  for (const kind of Object.keys(over) as HistoryKind[]) expect(isDeepStrictEqual(read[kind], over[kind]), kind).toBe(true);
});

/** The bytes of a long text a record names. */
async function textOf(archive: MemoryArchive, named: unknown): Promise<string> {
  for await (const { id, bytes } of (await readModel(archive)).texts)
    if (id === (named as { textId: string }).textId) return Buffer.concat(await all(bytes)).toString();
  throw new Error(`${JSON.stringify(named)} is no text`);
}

test("whatever the product stores travels whole, however long: a row twice, a model's turn, a tool's answer, a conflict", async () => {
  const past = history();
  const wide = (n: number, word = "漢") => `${word.repeat(n / word.length)} \u{1F600} ${inCode("t1")}`;
  const long = {
    // A row's cells before and after, as its Job was given them, past what any prompt takes.
    before: JSON.stringify({ f1: wide(3_000_000) }),
    after: wide(1_500_000, "\u0001"),
    raw: JSON.stringify([{ type: "text", text: wide(9_000_000) }]),
    result: wide(17_000_000, "x"),
    lastEvent: JSON.stringify(wide(9_000_000, "x")),
    merged: JSON.stringify({ body: wide(9_000_000, "y") }),
    text: wide(2_000_000),
  };
  const repairs: Repair[] = [];
  const archive = await withHistory(
    {
      jobs: past.jobs.map((j) =>
        j.id === "j6" ? { ...j, trigger: { ...j.trigger, outputs: [{ name: "before", value: long.before }] } as typeof j.trigger } : j,
      ),
      steps: past.steps.with(2, { ...past.steps[2]!, outputs: [{ name: "after", value: long.after }] }),
      messages: past.messages.with(1, { ...past.messages[1]!, text: long.text }),
      transcript: past.transcript
        .with(1, { ...past.transcript[1]!, raw: long.raw } as (typeof past.transcript)[number])
        .with(2, { ...past.transcript[2]!, result: long.result } as (typeof past.transcript)[number]),
      sessions: past.sessions.with(0, { ...past.sessions[0]!, lastEvent: long.lastEvent }),
      conflicts: past.conflicts.with(0, { ...past.conflicts[0]!, merged: long.merged }),
    },
    memoryArchive(),
    repairs,
  );
  expect(repairs).toEqual([]);
  const read = await readHistory(archive);
  for (const [name, at] of Object.entries({
    before: (read.jobs.find((j) => j.id === "j6")!.trigger as { outputs: { value: unknown }[] }).outputs[0]!.value,
    after: read.steps[2]!.outputs![0]!.value,
    text: read.messages[1]!.text,
    raw: (read.transcript[1] as { raw: unknown }).raw,
    result: (read.transcript[2] as { result: unknown }).result,
    lastEvent: read.sessions[0]!.lastEvent,
    merged: read.conflicts[0]!.merged,
  }))
    expect((await textOf(archive, at)) === long[name as keyof typeof long], name).toBe(true);

  // Each is held to what its place takes, and to what it names, wherever its pieces are cut.
  const raw = (read.transcript[1] as { raw: { textId: string } }).raw.textId;
  const forgedText = async (id: string, text: string) => {
    const copy = { ...archive, bytes: new Map(archive.bytes) };
    const other = memoryArchive();
    for (const [name, bytes] of copy.bytes) other.bytes.set(name, bytes);
    forge(other, `texts/${id}`, () => text);
    return problems(other);
  };
  expect(await forgedText(raw, '{"a":1,}')).toEqual([{ key: "archive.record", values: { record: "ti2", at: "raw" } }]);
  const { textId: result } = (read.transcript[2] as { result: unknown }).result as { textId: string };
  for (const shift of [0, 5, 20])
    expect(await forgedText(result, "x".repeat(65_520 + shift) + inCode("t99"))).toEqual([
      { key: "archive.noRecord", values: { record: "ti3", at: "texts", id: "t99" } },
    ]);
});

test("a record of many long texts gives its own entries to as many as it takes to be held", async () => {
  const past = history();
  const outputs = Array.from({ length: 60 }, (_, i) => ({ name: `o${i}`, value: String.fromCharCode(97 + (i % 26)).repeat(900_000) }));
  const archive = await withHistory({ steps: past.steps.with(2, { ...past.steps[2]!, outputs }) });
  const [first] = (await readHistory(archive)).steps[2]!.outputs!;
  expect(first!.value).toHaveProperty("textId");
  expect((await textOf(archive, first!.value)) === outputs[0]!.value).toBe(true);
  // One longer than any other, which has an entry first: they are still named in their order.
  const longer = outputs.with(59, { name: "o59", value: "z".repeat(1_500_000) });
  const mixed = (await readHistory(await withHistory({ steps: past.steps.with(2, { ...past.steps[2]!, outputs: longer }) }))).steps[2]!.outputs!;
  expect(mixed.map((o) => (o.value as { textId?: string }).textId)).toEqual(longer.map((_, i) => `tx${i + 1}`));
});

test("a record as large as one may be, less what its parts repeat, is one the reader takes", async () => {
  const past = history();
  const outputs = Array.from({ length: 46 }, (_, i) => ({ name: `o${i}`, value: "x".repeat(890_000) }));
  const step = { ...past.steps[2]!, outputs };
  // The keys and texts of the record alone are a hundred under the ceiling: each of its parts has the id and some keys again.
  const { characters } = marksOf(Buffer.from(JSON.stringify(step)));
  outputs[45] = { name: "o45", value: "x".repeat(890_000 + MAX_RECORD_CHARACTERS - 100 - characters) };
  const archive = await withHistory({ steps: past.steps.with(2, step) });
  const read = (await readHistory(archive)).steps[2]!.outputs!;
  for (const [i, { value }] of read.entries())
    expect((typeof value === "string" ? value : await textOf(archive, value)) === outputs[i]!.value, `o${i}`).toBe(true);
});

test("a case, which everyone reads, is of no Job of a conversation", async () => {
  // Bob's private chat, and one that is shared.
  for (const jobId of ["j1", "j2"])
    expect(await forged("cases", "sc1", (r) => (r.jobId = jobId))).toEqual([{ key: "archive.record", values: { record: "sc1", at: "jobId" } }]);
});

test("no secret, token or trace of the install is in a history, whatever its records carry", async () => {
  const extra = { workspaceId: "ws_1", tokenHash: "h", tokenSealed: "s", traceId: "t", spanId: "s", startConnection: "c", jobToken: "extra" };
  const over = Object.fromEntries(HISTORY_KINDS.map((kind) => [kind, history()[kind].map((r) => ({ ...r, ...extra }))])) as unknown as History;
  over.sessions = over.sessions.map((s) => ({ ...s, start: { ...s.start, ...extra } }));
  const archive = await withHistory(over);
  for (const [name, bytes] of archive.bytes)
    if (name !== "README.txt") expect(decode(bytes), name).not.toMatch(/workspaceId":"ws|tokenHash|tokenSealed|traceId|spanId|startConnection|jobToken/);
  expect(await readHistory(archive)).toEqual(history());
});

/** An archive on disk, which holds nothing of it in memory. */
async function onDisk(): Promise<EntryWriter & EntryReader> {
  const dir = await mkdtemp(join(tmpdir(), "archive-history-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const names: string[] = [];
  const at = (name: string) => join(dir, String(names.indexOf(name)));
  return {
    async add(name, bytes) {
      names.push(name);
      await pipeline(bytes instanceof Uint8Array ? Readable.from([bytes]) : bytes, createWriteStream(at(name)));
    },
    async *entries() {
      for (const name of names) yield { name, size: (await stat(at(name))).size };
    },
    open: (name) => createReadStream(at(name)),
  };
}

test("the reader's memory doesn't grow with what the history says, only by its ids", async () => {
  const collect = globalThis.gc!;
  const now = () => (collect(), process.memoryUsage().heapUsed);
  /** The most memory held while an archive of `n` messages of 10,000 characters is read, over what was before. */
  async function held(n: number) {
    const { items, changes, takes, ...rest } = setup();
    const past = history();
    const [first] = past.messages;
    const message = (i: number): HistoryRecord<"messages"> => ({ ...first!, id: `m${i + 1}`, stepId: "sr5", files: [], text: `${i} ${"x".repeat(10_000)}` });
    const messages = {
      async *[Symbol.asyncIterator]() {
        for (let i = 0; i < n; i++) yield message(i);
      },
    };
    const model = { ...DATA, rows: each(ROWS), files: FILES, ...rest, items: each(items), changes: each(changes), takes: each(takes) };
    const archive = await onDisk();
    await writeArchive(
      archive,
      {
        ...model,
        messages,
        roots: each(past.roots.slice(0, 1)),
        jobs: each(past.jobs.slice(0, 1)),
        steps: each(past.steps.slice(-1)),
      },
      "dispand 0.1.0",
    );
    const before = now();
    let most = 0;
    let seen = 0;
    const read = await readArchive({
      ...archive,
      async *open(name) {
        for await (const chunk of archive.open(name)) {
          if (name === recordsEntry("messages") && ++seen % 200 === 0) most = Math.max(most, now() - before);
          yield chunk;
        }
      },
    });
    if (!read.ok) throw new Error(JSON.stringify(read.problems));
    // Read again by whoever loads it, a record at a time too.
    let given = 0;
    for await (const _ of read.model.messages) given++;
    expect(given).toBe(n);
    return most;
  }
  const small = await held(2_000);
  const large = await held(12_000);
  // 100 MB more of text; ten thousand more ids take under a megabyte.
  expect((large - small) / 1024 / 1024).toBeLessThan(8);
});

test("a Done when written before its command reads as one with none, on a trigger and on a Job", () => {
  const before = { wroteInId: null, rowMeets: [{ fieldId: null, op: "empty", value: null }] };
  expect(HISTORY.jobs.out.shape.doneWhen.parse(before)).toEqual({ ...before, passes: null });
  expect(SETUP.triggers.out.shape.doneWhen.parse({ wroteIn: null, rowMeets: before.rowMeets })).toMatchObject({ passes: null });
});

test("a Job written before its proof reads as one with none", () => {
  expect(HISTORY.jobs.out.shape.proof.parse(undefined)).toBeNull();
});
