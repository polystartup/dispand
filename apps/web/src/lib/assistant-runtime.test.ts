import type { CompleteAttachment } from "@assistant-ui/react";
import { expect, test } from "vitest";
import type { RunSnapshot } from "./run-state.ts";
import type { RecordResult } from "@dispand/domain/messages/record-result.ts";
import { applyRunEvent } from "./run-state.ts";
import {
  ARTIFACT_TOOL,
  CONSULT_TOOL,
  EVENT_TOOL,
  SWITCH_TOOL,
  JOB_TOOL,
  FILE_TOOL,
  proposalStacks,
  QUESTION_TOOL,
  RECORD_TOOL,
  SETUP_TOOL,
  threadMessages,
  WORK_TOOL,
  type WorkArgs,
} from "./assistant-runtime.ts";

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
const message = (id: string, role: "assistant" | "user" | "tool", text: string, s: number, stepRunId = "s_chat") => ({
  id,
  role,
  text,
  createdAt: at(s),
  stepRunId,
  runId: "run_1",
});
const question = (id: string, s: number, status: "pending" | "answered" | "expired" = "pending", stepRunId = "s_chat") => ({
  id,
  runId: "run_1",
  stepRunId,
  placement: "chat" as const,
  status,
  createdAt: at(s),
  about: null,
  proposalId: null,
  payload: { kind: "choice" as const, questions: [{ question: "Who?", header: "Who", options: [{ label: "Me" }, { label: "You" }], multiSelect: false }] },
  answer: status === "answered" ? { kind: "choice" as const, answers: { "Who?": "Me" } } : null,
});
const snapshot = (messages: unknown[], questions: unknown[]) =>
  ({ run: { id: "run_1", status: "running" }, steps: [], messages, questions }) as unknown as RunSnapshot;

test("a run's chat becomes a thread in the order things came: texts, a tool's trace and a question between them, each once", () => {
  const run = snapshot(
    [
      message("m1", "user", "Plan my day", 1),
      message("m2", "assistant", "Let me look.", 2),
      message("m3", "tool", "Read", 3),
      message("m5", "assistant", "Done.", 5),
      message("x1", "assistant", "Another step's words", 2, "s_other"),
    ],
    [question("q1", 4), question("q2", 6, "expired"), question("q3", 4, "pending", "s_other")],
  );
  const thread = threadMessages(run, "s_chat");
  expect(thread.map((m) => [m.id, m.role])).toEqual([
    ["m1", "user"],
    ["m2", "assistant"],
    ["q:q1", "assistant"],
    ["m5", "assistant"],
  ]);
  expect(thread[0]!.content).toEqual([{ type: "text", text: "Plan my day" }]);
  // The words before a tool and its trace are the turn's work, from the owner's message to the last row.
  expect(thread[1]!.content).toEqual([
    {
      type: "tool-call",
      toolCallId: "work:m2",
      toolName: WORK_TOOL,
      args: {
        from: at(1).getTime(),
        to: at(3).getTime(),
        live: false,
        steps: [{ id: "m3", kind: "trace", text: "Read" }],
      },
      result: "done",
    },
    // The last words stay outside the work, even with a tool call after them.
    { type: "text", text: "Let me look." },
  ]);
  // A pending question is a tool call with no result yet.
  expect(thread[2]!.content).toEqual([{ type: "tool-call", toolCallId: "q1", toolName: QUESTION_TOOL, args: { questionId: "q1" } }]);
  // Words with no work before them stay as they are.
  expect(thread[3]!.content).toEqual([{ type: "text", text: "Done." }]);
});

test("a consult is a line of the chat, not a question: the owner has nothing to answer", () => {
  const consult = { ...question("q1", 1), payload: { kind: "consult" as const, agentId: "agent_1", question: "Which plan?" } };
  const thread = threadMessages(snapshot([message("m1", "user", "Plan my day", 0)], [consult]), "s_chat");
  expect(thread.map((m) => m.id)).toEqual(["m1", "q:q1"]);
  expect(thread[1]!.content).toEqual([{ type: "tool-call", toolCallId: "q1", toolName: CONSULT_TOOL, args: { questionId: "q1" } }]);
  // One that expired with its step is left out, as any question is.
  expect(threadMessages(snapshot([], [{ ...consult, status: "expired" as const }]), "s_chat")).toEqual([]);
});

test("an answered question carries its answer as the result", () => {
  const [q] = threadMessages(snapshot([], [question("q1", 1, "answered")]), "s_chat");
  expect(q!.content).toEqual([
    { type: "tool-call", toolCallId: "q1", toolName: QUESTION_TOOL, args: { questionId: "q1" }, result: { kind: "choice", answers: { "Who?": "Me" } } },
  ]);
});

test("an event adds or changes one message and leaves the others as they were", () => {
  const first = snapshot([message("m1", "user", "Hi", 1), message("m2", "assistant", "Hel", 2)], [question("q1", 3)]);
  const before = threadMessages(first, "s_chat");
  // A streamed delta replaces m2; a new message arrives; q1 is answered.
  let next = applyRunEvent(first, { type: "message", message: message("m2", "assistant", "Hello", 2) } as never)!;
  next = applyRunEvent(next, { type: "message", message: message("m4", "assistant", "More", 4) } as never)!;
  const after = threadMessages(next, "s_chat");
  expect(after.map((m) => m.id)).toEqual(["m1", "m2", "q:q1", "m4"]);
  expect(after[0]).toBe(before[0]);
  expect(after[2]).toBe(before[2]);
  expect(after[1]).not.toBe(before[1]);
  expect(after[1]!.content).toEqual([{ type: "text", text: "Hello" }]);
  // Asked again with the same rows: the same objects.
  expect(threadMessages(next, "s_chat")[3]).toBe(after[3]);
});

test("a finished turn's work is the same object while a later reply streams, and a new one once a row of it changes", () => {
  const run = {
    ...snapshot(
      [
        message("m1", "user", "First", 1),
        message("m2", "tool", "Read", 2),
        message("m3", "assistant", "Done.", 3),
        message("m4", "user", "Second", 4),
        message("m5", "tool", "Bash", 5),
        message("m6", "assistant", "Wor", 6),
      ],
      [],
    ),
    steps: [{ id: "s_chat", turnStatus: "running", startedAt: at(0) }],
  } as unknown as RunSnapshot;
  const before = threadMessages(run, "s_chat");
  const change = (row: unknown) => threadMessages(applyRunEvent(run, { type: "message", message: row } as never), "s_chat");
  const streamed = change(message("m6", "assistant", "Working", 6));
  expect(before.map((m) => m.id)).toEqual(["m1", "m2", "m4", "m5"]);
  expect(streamed[1]).toBe(before[1]);
  expect(streamed[3]).not.toBe(before[3]);
  expect(streamed[3]!.content).toContainEqual({ type: "text", text: "Working" });
  // The turn's end reaches its last row after its words.
  const ended = change({ ...message("m3", "assistant", "Done.", 3), endedAt: at(4) });
  expect(ended[1]).not.toBe(before[1]);
  expect(ended[1]!.metadata).toEqual({ custom: { endedAt: at(4).getTime() } });
  // The running turn, once over, is no longer live though no row changed.
  const over = threadMessages({ ...run, steps: [{ ...run.steps[0]!, turnStatus: "idle" }] }, "s_chat");
  expect(over[3]!.content[0]).toMatchObject({ args: { live: false } });
});

test("two replies in a row stay two messages, the second one arriving live (#475)", () => {
  const first = snapshot([message("a", "user", "Tell a story.", 1), message("b", "user", "Now reply PONG-B.", 2), message("r1", "assistant", "ENDA", 3)], []);
  const next = applyRunEvent(first, { type: "message", message: message("r2", "assistant", "PONG-B", 4) } as never)!;
  expect(threadMessages(next, "s_chat").map((m) => [m.id, m.content])).toEqual([
    ["a", [{ type: "text", text: "Tell a story." }]],
    ["b", [{ type: "text", text: "Now reply PONG-B." }]],
    ["r1", [{ type: "text", text: "ENDA" }]],
    ["r2", [{ type: "text", text: "PONG-B" }]],
  ]);
});

test("no run, or no chat step yet: an empty thread", () => {
  expect(threadMessages(null, undefined)).toEqual([]);
  expect(threadMessages(snapshot([message("m1", "user", "Hi", 1)], []), undefined)).toEqual([]);
});

test("adjacent rows share a message without swallowing questions", () => {
  const thread = threadMessages(
    snapshot(
      [
        message("t1", "tool", "Read", 1),
        message("t2", "tool", "Bash", 2),
        message("a", "assistant", "Done", 3),
        message("t3", "tool", "Read", 4),
        message("t4", "tool", "Bash", 6),
      ],
      [question("q", 5)],
    ),
    "s_chat",
  );
  // The last words are the answer, wherever the tool calls are; the rest is work.
  expect(thread.map((m) => m.id)).toEqual(["t1", "q:q", "t4"]);
  expect(work(thread[0]!).steps.map((step) => step.text)).toEqual(["Read", "Bash", "Read"]);
  expect(thread[0]!.content.slice(1)).toEqual([{ type: "text", text: "Done" }]);
  expect(work(thread[2]!).steps.map((step) => step.text)).toEqual(["Bash"]);
});

const turn = (status: "running" | "idle", startedAt = at(0), messages: unknown[] = []) =>
  ({
    run: { id: "run_1", status: "running" },
    steps: [{ id: "s_chat", turnStatus: status, startedAt }],
    messages,
    questions: [],
  }) as unknown as RunSnapshot;
const work = (m: { content: unknown }) => (m.content as { args: WorkArgs }[])[0]!.args;

test("a running turn shows its work from the owner's message on, counted from the stored time", () => {
  const messages = [message("u", "user", "Go", 10)];
  // Sent, nothing said yet: the line alone, after the owner's message.
  let thread = threadMessages(turn("running", at(0), messages), "s_chat");
  expect(thread.map((m) => m.id)).toEqual(["u", "work:u"]);
  expect(work(thread[1]!)).toEqual({ from: at(10).getTime(), to: at(10).getTime(), live: true, steps: [] });
  // Some words: the same line, now over them; the words that are the last row stay outside it.
  thread = threadMessages(turn("running", at(0), [...messages, message("a", "assistant", "Looking", 12)]), "s_chat");
  expect(thread.map((m) => m.id)).toEqual(["u", "a"]);
  expect(work(thread[1]!)).toEqual({ from: at(10).getTime(), to: at(12).getTime(), live: true, steps: [] });
  expect(thread[1]!.content.at(-1)).toEqual({ type: "text", text: "Looking" });
  // Idle: the turn is over, and a lone reply is just words.
  thread = threadMessages(turn("idle", at(0), [...messages, message("a", "assistant", "Looking", 12)]), "s_chat");
  expect(thread[1]!.content).toEqual([{ type: "text", text: "Looking" }]);
});

test("a chat that starts from the agent's instructions shows the line before any row", () => {
  const thread = threadMessages(turn("running", at(7)), "s_chat");
  expect(thread.map((m) => m.id)).toEqual(["work:start"]);
  expect(work(thread[0]!)).toEqual({ from: at(7).getTime(), to: at(7).getTime(), live: true, steps: [] });
});

test("a card splitting a running turn leaves the words before it in the work", () => {
  const messages = [
    message("u", "user", "Go", 0),
    message("a", "assistant", "Let me check", 1),
    message("t", "tool", "Read", 2),
    message("c", "tool", "artifact_show", 3),
  ];
  const card = { ...messages[3]!, result: { artifactId: "art_1" } };
  const thread = threadMessages(turn("running", at(0), [...messages.slice(0, 3), card]), "s_chat");
  expect(work(thread[1]!).steps.map((step) => step.text)).toEqual(["Let me check", "Read"]);
  expect(thread[1]!.content).toHaveLength(1);
});

test("a finished turn keeps its answer visible while the next one runs", () => {
  const messages = [
    message("u1", "user", "One", 0),
    message("a1", "assistant", "Answer one", 5),
    message("t1", "tool", "submit_outputs", 6),
    message("u2", "user", "Two", 10),
    message("t2", "tool", "Read", 11),
  ];
  const thread = threadMessages(turn("running", at(0), messages), "s_chat");
  expect(thread[1]!.content.slice(1)).toEqual([{ type: "text", text: "Answer one" }]);
});

test("only the turn at the end is live; earlier ones keep their own span", () => {
  const messages = [
    message("u1", "user", "One", 0),
    message("t1", "tool", "Bash", 5),
    message("a1", "assistant", "Done", 70),
    message("u2", "user", "Two", 100),
    message("t2", "tool", "Read", 101),
  ];
  const thread = threadMessages(turn("running", at(0), messages), "s_chat");
  expect(thread.map((m) => m.id)).toEqual(["u1", "t1", "u2", "t2"]);
  expect(work(thread[1]!)).toMatchObject({ from: at(0).getTime(), to: at(70).getTime(), live: false });
  expect(work(thread[3]!)).toMatchObject({ from: at(100).getTime(), to: at(101).getTime(), live: true });
});

test("a turn of tools only is its work, with no words after it", () => {
  const rows = [message("t1", "tool", "Read", 1), message("t2", "tool", "Bash", 4)];
  expect(work(threadMessages(snapshot(rows, []), "s_chat")[0]!)).toMatchObject({ from: at(1).getTime(), to: at(4).getTime(), live: false });
});

test("a saved record replaces its trace with real arguments and result, outside routine groups", () => {
  const started = message("record", "tool", "rows_get", 2);
  const first = snapshot([message("t1", "tool", "Read", 1), started, message("t2", "tool", "Search", 3)], []);
  expect(threadMessages(first, "s_chat")).toHaveLength(1);
  const record: RecordResult = { kind: "record", tableId: "table_1", rowId: "row_1", fields: [{ id: "f1", name: "Name", type: "text", value: "Client" }] };
  const result = { toolCallId: "call_1", turnId: "turn_1", args: { id: "row_1" }, record };
  const updated = applyRunEvent(first, { type: "message", message: { ...started, result } });
  const thread = threadMessages(updated, "s_chat");
  expect(thread.map((item) => item.id)).toEqual(["t1", "record", "t2"]);
  expect(thread[1]!.content).toEqual([{ type: "tool-call", toolCallId: "turn_1:call_1", toolName: RECORD_TOOL, args: { id: "row_1" }, result: record }]);
});

test("an artifact's reference becomes its own finished tool call, never a trace, with no code in it", () => {
  const ref = { kind: "artifact" as const, artifactId: "art_1", title: "Chart", format: "html" as const, size: 42 };
  const thread = threadMessages(
    snapshot([message("t1", "tool", "Read", 1), { ...message("a1", "tool", "artifact_show", 2), result: ref }, message("t2", "tool", "Search", 3)], []),
    "s_chat",
  );
  expect(thread.map((item) => item.id)).toEqual(["t1", "a1", "t2"]);
  expect(thread[1]!.content).toEqual([{ type: "tool-call", toolCallId: "art_1", toolName: ARTIFACT_TOOL, args: {}, result: ref }]);
});

test("a revised artifact shows once: the cards it replaces, directly or down the chain, are left out", () => {
  const card = (id: string, s: number, replaces?: string) => ({
    ...message(id, "tool", "artifact_show", s),
    result: {
      kind: "artifact" as const,
      artifactId: `art_${id}`,
      title: "Chart",
      format: "html" as const,
      size: 42,
      ...(replaces ? { replaces: `art_${replaces}` } : {}),
    },
  });
  const ids = (...rows: ReturnType<typeof card>[]) => threadMessages(snapshot(rows, []), "s_chat").map((item) => item.id);
  expect(ids(card("a1", 1), card("a2", 2, "a1"), card("a3", 3, "a2"))).toEqual(["a3"]);
  // Another artifact keeps its card, and so does a revision whose earlier card is gone.
  expect(ids(card("a1", 1), card("b1", 2), card("a2", 3, "a1"))).toEqual(["b1", "a2"]);
  expect(ids(card("a2", 1, "a1"))).toEqual(["a2"]);
});

test("an artifact call's own trace line is left out of the thread, in the cloud and in a CLI; a call that showed nothing keeps its line", () => {
  const card = (id: string, s: number) => ({
    ...message(id, "tool", "artifact_show", s),
    result: { kind: "artifact" as const, artifactId: `art_${id}`, title: "Chart", format: "html" as const, size: 42 },
  });
  const ids = (...messages: unknown[]) => threadMessages(snapshot(messages, []), "s_chat").map((item) => item.id);
  expect(ids(message("t1", "tool", "artifact_show", 1), card("a1", 2))).toEqual(["a1"]);
  expect(ids(message("t1", "tool", "mcp__job__artifact_show", 1), card("a1", 2))).toEqual(["a1"]);
  // The card stored before the runner's event of the same call arrived.
  expect(ids(card("a1", 1), message("t1", "tool", "mcp__job__artifact_show", 2))).toEqual(["a1"]);
  // A refused call, then one that worked; and another tool's line stays whatever it is next to.
  expect(ids(message("t1", "tool", "artifact_show", 1), message("t2", "tool", "artifact_show", 2), card("a1", 3))).toEqual(["t1", "a1"]);
  expect(ids(message("t1", "tool", "artifact_show", 1))).toEqual(["t1"]);
  expect(ids(message("t1", "tool", "Read", 1), card("a1", 2), message("t2", "tool", "mcp__other__artifact_show", 3))).toEqual(["t1", "a1", "t2"]);
  // Two calls of one turn, their lines first.
  expect(ids(message("t1", "tool", "artifact_show", 1), message("t2", "tool", "artifact_show", 2), card("a1", 3), card("a2", 4))).toEqual(["a1", "a2"]);
});

test("a Job's reference becomes its own finished tool call per message, so one Job shown twice is two cards", () => {
  const job = (id: string, s: number) => ({ ...message(id, "tool", "jobs_show", s), result: { kind: "job" as const, runId: "run_9" } });
  const thread = threadMessages(snapshot([job("j1", 1), message("m2", "assistant", "Still going.", 2), job("j2", 3)], []), "s_chat");
  expect(thread.map((item) => item.id)).toEqual(["j1", "m2", "j2"]);
  expect(thread[0]!.content).toEqual([{ type: "tool-call", toolCallId: "j1", toolName: JOB_TOOL, args: {}, result: { kind: "job", runId: "run_9" } }]);
  expect(thread[2]!.content).toEqual([{ type: "tool-call", toolCallId: "j2", toolName: JOB_TOOL, args: {}, result: { kind: "job", runId: "run_9" } }]);
});

test("a jobs_show call's own trace line is left out like an artifact's, each card taking a line of its own tool", () => {
  const job = (id: string, s: number) => ({ ...message(id, "tool", "jobs_show", s), result: { kind: "job" as const, runId: "run_9" } });
  const artifact = (id: string, s: number) => ({
    ...message(id, "tool", "artifact_show", s),
    result: { kind: "artifact" as const, artifactId: `art_${id}`, title: "Chart", format: "html" as const, size: 42 },
  });
  const ids = (...messages: unknown[]) => threadMessages(snapshot(messages, []), "s_chat").map((item) => item.id);
  expect(ids(message("t1", "tool", "jobs_show", 1), job("j1", 2))).toEqual(["j1"]);
  expect(ids(job("j1", 1), message("t1", "tool", "mcp__job__jobs_show", 2))).toEqual(["j1"]);
  // A Job's card never takes an artifact call's line, nor the reverse.
  expect(ids(message("t1", "tool", "artifact_show", 1), job("j1", 2))).toEqual(["t1", "j1"]);
  expect(ids(message("t1", "tool", "jobs_show", 1), message("t2", "tool", "artifact_show", 2), artifact("a1", 3), job("j1", 4))).toEqual(["a1", "j1"]);
});

test("a handed-over file becomes its own card, and takes its call's trace line, in the cloud or through the Job's server", () => {
  const result = { kind: "file" as const, attachmentId: "att_1", name: "report.csv", size: 8 };
  const file = (id: string, s: number) => ({ ...message(id, "tool", "files_save", s), result });
  const thread = threadMessages(snapshot([file("f1", 1)], []), "s_chat");
  expect(thread[0]!.content).toEqual([{ type: "tool-call", toolCallId: "f1", toolName: FILE_TOOL, args: {}, result }]);
  const ids = (...messages: unknown[]) => threadMessages(snapshot(messages, []), "s_chat").map((item) => item.id);
  expect(ids(message("t1", "tool", "files_save", 1), file("f1", 2))).toEqual(["f1"]);
  expect(ids(file("f1", 1), message("t1", "tool", "mcp__job__files_save", 2))).toEqual(["f1"]);
});

test("provider call ids reused in later turns retain separate record identities", () => {
  const record = { kind: "record", tableId: "table_1", rowId: "row_1", fields: [] };
  const thread = threadMessages(
    snapshot(
      ["turn_1", "turn_2"].map((turnId, i) => ({
        ...message("m" + i, "tool", "rows_get", i),
        result: { toolCallId: "call_1", turnId, args: { id: "row_1" }, record },
      })),
      [],
    ),
    "s_chat",
  );
  expect(
    thread.flatMap((item) => (typeof item.content === "string" ? [] : item.content)).map((part) => (part.type === "tool-call" ? part.toolCallId : null)),
  ).toEqual(["turn_1:call_1", "turn_2:call_1"]);
});

test("held attachments report upload progress before server validation, then are ready to go under the server's id", async () => {
  const { heldAttachments, heldIdOf } = await import("./assistant-runtime.ts");
  const file = new File(["image"], "photo.svg", { type: "image/svg+xml" });
  const adapter = heldAttachments(async () => ({ id: "att_trusted", image: true }));
  const upload = adapter.add({ file });
  expect(Symbol.asyncIterator in upload).toBe(true);
  if (!(Symbol.asyncIterator in upload)) throw new Error("expected streamed upload");
  const first = (await upload.next()).value!;
  const ready = (await upload.next()).value!;
  expect(first.status.type).toBe("running");
  expect(first.type).toBe("file");
  expect(first.content).toEqual([]);
  expect(ready.id).toBe(first.id);
  expect(ready.content).toEqual([{ type: "image", image: "/files/att_trusted" }]);
  expect(ready.status).toEqual({ type: "complete" });
  expect(heldIdOf(ready as unknown as CompleteAttachment)).toBe("att_trusted");
  await expect(adapter.send(first)).rejects.toThrow("not finished uploading");
});

test("an untrusted image MIME never supplies preview content", async () => {
  const { heldAttachments } = await import("./assistant-runtime.ts");
  const adapter = heldAttachments(async () => ({ id: "att_file", image: false }));
  const upload = adapter.add({ file: new File(["<svg/>"], "photo.png", { type: "image/png" }) });
  if (!(Symbol.asyncIterator in upload)) throw new Error("expected streamed upload");
  await upload.next();
  const ready = (await upload.next()).value!;
  expect(ready.type).toBe("file");
  expect(ready.content).toEqual([]);
});

test("sent image previews require the stored server raster flag; legacy files stay downloads", () => {
  const [sent] = threadMessages(
    snapshot(
      [
        {
          ...message("m_files", "user", "", 1),
          files: [
            { id: "att_raster", name: "photo", image: true },
            { id: "att_legacy", name: "photo.png" },
            { id: "att_svg", name: "image.svg", image: false },
          ],
        },
      ],
      [],
    ),
    "s_chat",
  );
  expect(sent!.attachments).toEqual([
    { id: "att_raster", type: "image", name: "photo", status: { type: "complete" }, content: [{ type: "image", image: "/files/att_raster" }] },
    { id: "att_legacy", type: "file", name: "photo.png", status: { type: "complete" }, content: [] },
    { id: "att_svg", type: "file", name: "image.svg", status: { type: "complete" }, content: [] },
  ]);
});

test("a setup card stays whole in the thread, outside the turn's work line, and holds the run's id only", () => {
  const ref = { kind: "setup" as const, runId: "run_1" };
  const thread = threadMessages(
    snapshot(
      [
        message("m1", "user", "Set up a software factory", 0),
        message("m2", "tool", "proposal_apply", 1),
        { ...message("c1", "tool", "setup", 2), result: ref },
        message("m3", "assistant", "Two steps are left: the card above shows them.", 3),
      ],
      [],
    ),
    "s_chat",
  );
  const card = thread.find((m) => m.id === "c1")!;
  expect(card.content).toEqual([{ type: "tool-call", toolCallId: "c1", toolName: SETUP_TOOL, args: {}, result: ref }]);
  // The work line never holds it.
  const work = thread.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => (p as { toolName?: string }).toolName === WORK_TOOL);
  expect(JSON.stringify(work)).not.toContain("c1");
});

test("the end of an idle chat's session is Dispand's line, never a tool's call", () => {
  const ended = { kind: "event" as const, event: "session-ended" as const };
  const thread = threadMessages(turn("idle", at(0), [message("a", "assistant", "Started.", 1), { ...message("e", "tool", "", 5), result: ended }]), "s_chat");
  expect(thread.at(-1)!.content).toEqual([{ type: "tool-call", toolCallId: "e", toolName: EVENT_TOOL, args: {}, result: ended }]);
});

test("a setup's event that woke the agent is Dispand's line, never the owner's message, and its turn's work line runs from it", () => {
  const event = { kind: "event" as const, event: "signed-in" as const, toolId: "tool_1", name: "GitHub" };
  const thread = threadMessages(
    turn("running", at(0), [message("a", "assistant", "One step is left.", 1), { ...message("e", "user", "[Dispand, not the person] …", 5), result: event }]),
    "s_chat",
  );
  expect(thread.map((m) => [m.id, m.role])).toEqual([
    ["a", "assistant"],
    ["e", "assistant"],
    ["work:e", "assistant"],
  ]);
  expect(thread[1]!.content).toEqual([{ type: "tool-call", toolCallId: "e", toolName: EVENT_TOOL, args: {}, result: event }]);
  expect(work(thread[2]!)).toEqual({ from: at(5).getTime(), to: at(5).getTime(), live: true, steps: [] });
});

test("a model switch is Dispand's line in its place, never a tool trace of the turn's work", () => {
  const switched = { kind: "switch" as const, from: { harness: "Claude Code", model: "opus" }, to: { harness: "Codex", model: "gpt-5.2" } };
  const thread = threadMessages(
    turn("idle", at(0), [message("a", "assistant", "Done.", 1), { ...message("w", "tool", "switch", 5), result: switched }, message("u", "user", "Next?", 6)]),
    "s_chat",
  );
  const line = thread.find((m) => m.id === "w");
  expect(line?.content).toEqual([{ type: "tool-call", toolCallId: "w", toolName: SWITCH_TOOL, args: {}, result: switched }]);
  expect(JSON.stringify(thread.filter((m) => m.id?.startsWith("work:")))).not.toContain("switch");
});

test("proposals asked since one request stack under the first of them; a new request starts a new stack", () => {
  const thread = threadMessages(
    snapshot(
      [message("m1", "user", "Route urgent requests", 0), message("m2", "user", "And move my digest", 10)],
      [question("q1", 1, "answered"), question("q2", 2), question("q3", 3), question("q4", 11)],
    ),
    "s_chat",
  );
  // q3 asks a choice, not a proposal: it stays out.
  const stacks = proposalStacks(thread, (id) => id !== "q3");
  expect([...stacks]).toEqual([
    ["q1", ["q1", "q2"]],
    ["q4", ["q4"]],
  ]);
});
