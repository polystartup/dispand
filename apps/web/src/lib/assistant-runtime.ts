import {
  type AppendMessage,
  type AttachmentAdapter,
  type CompleteAttachment,
  type ExternalThreadQueueAdapter,
  type PendingAttachment,
  type QueueItemState,
  type ThreadMessageLike,
  type ThreadSuggestion,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import type { LimitNote } from "@dispand/domain/agents/limits";
import { JOB_SERVER_NAME } from "@dispand/runner-protocol";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { randomId } from "./random-id.ts";
import { readAloudAdapter } from "./read-aloud.ts";
import type { RunSnapshot } from "./run-state.ts";

// The one place Dispand's runs meet assistant-ui. Dispand keeps its own messages, questions and
// streams; here a run's chat is turned into the library's thread messages, and the library's
// runtime is fed from them (`useExternalStoreRuntime`). An upgrade of the library touches this
// module and `components/chat/`.

type Message = RunSnapshot["messages"][number];
type Question = RunSnapshot["questions"][number];
type Queued = RunSnapshot["queue"][number];

/** A tool's trace line ("Read", "Bash"…): the library has no tool role, so it is a finished tool call of the assistant. */
export const TRACE_TOOL = "dispand_trace";
/** A turn's work: the agent's interim words and tool traces in order, and the turn's span (`groupWork`). */
export const WORK_TOOL = "dispand_work";
/** What a call was given, in its order (protocol 48, a cloud call): none on older rows. */
export type CallArg = NonNullable<Message["args"]>[number];
export type WorkStep = {
  id: string;
  kind: "text" | "trace";
  text: string;
  args?: CallArg[];
  /** That a call ran within its limits, or was refused by one: said in its own line. */ limit?: LimitNote;
};
export type WorkArgs = { from: number; to: number; live: boolean; steps: WorkStep[] };
/** A saved, authorized rows_get result; its values already carry display labels. */
export const RECORD_TOOL = "rows_get";
/** A generated artifact (`artifact_show`): its stored reference; the code is fetched when the owner runs or reads it. */
export const ARTIFACT_TOOL = "artifact_show";
/** A Job shown in the chat (`jobs_show`): its id only; each reader reads the Job itself. */
export const JOB_TOOL = "jobs_show";
export const FILE_TOOL = "files_save";
/** A conversation's setup card: its run's id only; its reader reads what the setup still needs. */
export const SETUP_TOOL = "dispand_setup";
/** A step of the setup done, which woke the agent: Dispand's line, never the owner's words. */
export const EVENT_TOOL = "dispand_event";
/** Where the person picked another harness or model: Dispand's line, from what it ran on to what it runs on. */
export const SWITCH_TOOL = "dispand_switch";
/** A question of the chat: a tool call with no result while it waits, its answer as the result after. */
export const QUESTION_TOOL = "dispand_question";
/** A consult of the chat's agent: one line naming the agent it asks, with nothing to answer. */
export const CONSULT_TOOL = "dispand_consult";

/** A question's message id in the thread (its tool call's id is the question's own). */
export const questionMessageId = (questionId: string) => `q:${questionId}`;

// One thread message per row, kept while the row is the same object: an event replaces only the
// row it changes (`applyRunEvent`), so the rest of a long conversation is not built again.
const converted = new WeakMap<object, ThreadMessageLike>();

/** When the turn a row ended ended (`messages.ended_at`), for the line beside Copy and the work's span. */
const endedOf = (m: ThreadMessageLike) => m.metadata?.custom?.endedAt as number | undefined;

function ofMessage(m: Message): ThreadMessageLike {
  const ended = m.endedAt ? { metadata: { custom: { endedAt: new Date(m.endedAt).getTime() } } } : {};
  return { ...converting(m), ...ended };
}

function converting(m: Message): ThreadMessageLike {
  const createdAt = new Date(m.createdAt);
  // A line of Dispand's: an input that woke the agent (a setup's step done), which has no sender, or its idle session's end.
  if (m.result && "kind" in m.result && m.result.kind === "event")
    return { id: m.id, role: "assistant", createdAt, content: [{ type: "tool-call", toolCallId: m.id, toolName: EVENT_TOOL, args: {}, result: m.result }] };
  if (m.role === "tool") {
    if (m.result && "artifactId" in m.result)
      return {
        id: m.id,
        role: "assistant",
        createdAt,
        content: [{ type: "tool-call", toolCallId: m.result.artifactId, toolName: ARTIFACT_TOOL, args: {}, result: m.result }],
      };
    // By the message's id: the same Job may be shown more than once.
    if (m.result && "kind" in m.result && m.result.kind === "job")
      return { id: m.id, role: "assistant", createdAt, content: [{ type: "tool-call", toolCallId: m.id, toolName: JOB_TOOL, args: {}, result: m.result }] };
    if (m.result && "kind" in m.result && m.result.kind === "file")
      return { id: m.id, role: "assistant", createdAt, content: [{ type: "tool-call", toolCallId: m.id, toolName: FILE_TOOL, args: {}, result: m.result }] };
    if (m.result && "kind" in m.result && m.result.kind === "setup")
      return { id: m.id, role: "assistant", createdAt, content: [{ type: "tool-call", toolCallId: m.id, toolName: SETUP_TOOL, args: {}, result: m.result }] };
    if (m.result && "kind" in m.result && m.result.kind === "switch")
      return { id: m.id, role: "assistant", createdAt, content: [{ type: "tool-call", toolCallId: m.id, toolName: SWITCH_TOOL, args: {}, result: m.result }] };
    if (m.result && "record" in m.result)
      return {
        id: m.id,
        role: "assistant",
        createdAt,
        content: [
          { type: "tool-call", toolCallId: `${m.result.turnId}:${m.result.toolCallId}`, toolName: RECORD_TOOL, args: m.result.args, result: m.result.record },
        ],
      };
    return {
      id: m.id,
      role: "assistant",
      createdAt,
      content: [
        {
          type: "tool-call",
          toolCallId: m.id,
          toolName: TRACE_TOOL,
          args: {
            text: m.text,
            ...(m.args?.length ? { args: m.args } : {}),
            ...(m.result && "kind" in m.result && m.result.kind === "limit" ? { limit: m.result } : {}),
          },
          result: "done",
        },
      ],
    };
  }
  // Only the stored server raster flag permits previews; older attachments remain downloads.
  const attachments =
    m.role === "user" && m.files?.length
      ? {
          attachments: m.files.map((f) => ({
            id: f.id,
            type: f.image === true ? "image" : "file",
            name: f.name,
            status: { type: "complete" as const },
            content: f.image === true ? [{ type: "image" as const, image: `/files/${encodeURIComponent(f.id)}` }] : [],
          })),
        }
      : {};
  return { id: m.id, role: m.role, createdAt, content: [{ type: "text", text: m.text }], ...attachments };
}

function ofQuestion(q: Question): ThreadMessageLike {
  return {
    id: questionMessageId(q.id),
    role: "assistant",
    createdAt: new Date(q.createdAt),
    content: [
      {
        type: "tool-call",
        toolCallId: q.id,
        toolName: QUESTION_TOOL,
        args: { questionId: q.id },
        ...(q.status === "answered" && q.answer ? { result: q.answer } : {}),
      },
    ],
  };
}

function ofConsult(q: Question): ThreadMessageLike {
  return {
    id: questionMessageId(q.id),
    role: "assistant",
    createdAt: new Date(q.createdAt),
    content: [
      { type: "tool-call", toolCallId: q.id, toolName: CONSULT_TOOL, args: { questionId: q.id }, ...(q.status === "answered" ? { result: "done" } : {}) },
    ],
  };
}

function kept<T extends object>(row: T, make: (row: T) => ThreadMessageLike): ThreadMessageLike {
  let message = converted.get(row);
  if (!message) converted.set(row, (message = make(row)));
  return message;
}

/** The card each showing tool makes (its result's `kind`), by the session's own trace line of a call: its name in the cloud, through the Job's server in a CLI. */
const SHOW_TRACES = new Map(
  (
    [
      [ARTIFACT_TOOL, "artifact"],
      [JOB_TOOL, "job"],
      [FILE_TOOL, "file"],
    ] as const
  ).flatMap(([tool, kind]) => [
    [tool, kind],
    [`mcp__${JOB_SERVER_NAME}__${tool}`, kind],
  ]),
);

/**
 * A card (an artifact, a Job) says its call happened, so one trace line of its tool is left out for
 * each card: the latest one before it, or the next one when the card was stored first. A call that
 * made no card keeps a line. One pass: a model can make a long run of these calls.
 */
function withoutShownTraces(rows: Message[]): Message[] {
  const shown = new Set<Message>();
  const traces = new Map<string, Message[]>();
  const cards = new Map<string, number>();
  for (const row of rows) {
    if (row.role !== "tool") continue;
    const card = row.result && "kind" in row.result ? row.result.kind : undefined;
    const traced = row.result ? undefined : SHOW_TRACES.get(row.text);
    if (card) {
      const trace = traces.get(card)?.pop();
      if (trace) shown.add(trace);
      else cards.set(card, (cards.get(card) ?? 0) + 1);
    } else if (traced) {
      const waiting = cards.get(traced) ?? 0;
      if (waiting > 0) {
        cards.set(traced, waiting - 1);
        shown.add(row);
      } else if (traces.has(traced)) traces.get(traced)!.push(row);
      else traces.set(traced, [row]);
    }
  }
  return rows.filter((row) => !shown.has(row));
}

/** A revision stands in for the artifact it replaces (`replaces`, down the chain of revisions): the earlier cards are left out. */
function withoutReplacedArtifacts(rows: Message[]): Message[] {
  const replaced = new Set(rows.flatMap((row) => (row.result && "artifactId" in row.result && row.result.replaces ? [row.result.replaces] : [])));
  return rows.filter((row) => !(row.result && "artifactId" in row.result && replaced.has(row.result.artifactId)));
}

/**
 * The chat of a run as a thread: the chat step's messages and its questions (but those that
 * expired), in the order they came. A consult is a line, not a question.
 */
export function threadMessages(run: RunSnapshot | null, chatStepId: string | undefined): ThreadMessageLike[] {
  if (!run || !chatStepId) return [];
  // Its content retention removed: the thread says so in their place (`ChatThreadView`), and
  // keeps only what still waits for an answer (a checkpoint's Approval asked in it).
  const removed = !!run.run.contentRemovedAt;
  const step = run.steps.find((s) => s.id === chatStepId);
  return groupWork(
    [
      ...(removed ? [] : withoutReplacedArtifacts(withoutShownTraces(run.messages.filter((m) => m.stepRunId === chatStepId)))).map((m) => ({
        at: new Date(m.createdAt).getTime(),
        message: kept(m, ofMessage),
      })),
      // A consult asks nothing of the owner: it shows as a line, with nothing to answer.
      ...run.questions
        .filter((q) => q.stepRunId === chatStepId && (removed ? q.status === "pending" : q.status !== "expired") && !q.refusedByLimit)
        .map((q) => ({ at: new Date(q.createdAt).getTime(), message: kept(q, q.payload.kind === "consult" ? ofConsult : ofQuestion) })),
    ]
      .sort((a, b) => a.at - b.at)
      .map((item) => item.message),
    step?.turnStatus === "running",
    step?.startedAt ? new Date(step.startedAt).getTime() : null,
  );
}

type Part = { type: string; toolName?: string; text?: string; args?: { text?: string; questionId?: string; args?: CallArg[]; limit?: LimitNote } };
const partsOf = (m: ThreadMessageLike) => (m.role === "assistant" && Array.isArray(m.content) ? (m.content as Part[]) : []);
const isTrace = (m: ThreadMessageLike) => partsOf(m).length > 0 && partsOf(m).every((p) => p.type === "tool-call" && p.toolName === TRACE_TOOL);
const isText = (m: ThreadMessageLike) => partsOf(m).length === 1 && partsOf(m)[0]!.type === "text";
/** An input the agent answers: the owner's message, or Dispand's event that woke it. */
const isInput = (m: ThreadMessageLike) => m.role === "user" || partsOf(m)[0]?.toolName === EVENT_TOOL;
const timeOf = (m: ThreadMessageLike) => new Date(m.createdAt!).getTime();

/**
 * The proposals asked since each input, in order, keyed by the first of them: several proposals
 * for one request stack under it. `isProposal`: whether a question asks for one.
 */
export function proposalStacks(messages: ThreadMessageLike[], isProposal: (questionId: string) => boolean): Map<string, string[]> {
  const stacks = new Map<string, string[]>();
  let current: string[] = [];
  for (const m of messages) {
    if (isInput(m)) current = [];
    for (const part of partsOf(m)) {
      const id = part.args?.questionId;
      if (part.toolName !== QUESTION_TOOL || !id || !isProposal(id)) continue;
      if (current.length === 0) stacks.set(id, current);
      current.push(id);
    }
  }
  return stacks;
}

// One message per group of rows, by its first row, kept while all it is made of is the same: the
// library renders a message again when its object changes, so a streamed piece renders only its own turn.
type Group = { rows: ThreadMessageLike[]; since: number | null; active: boolean; running: boolean; message: ThreadMessageLike };
const grouped = new WeakMap<ThreadMessageLike, Group>();

/**
 * A turn's agent rows (its words and tool traces, never a card or a question: those stay whole in
 * the thread) become one message: the work (its interim words and traces, one tool part holding
 * the turn's span) and, after it, the answer: the last words. The span is made of
 * the rows' own times, so a reload shows the same one. While the turn runs (`live`) the part is
 * there from the owner's message on, so the line shows before the agent has said anything.
 */
function groupWork(messages: ThreadMessageLike[], live: boolean, startedAt: number | null): ThreadMessageLike[] {
  const out: ThreadMessageLike[] = [];
  let rows: ThreadMessageLike[] = [];
  // What the rows answer: the message before them.
  let since = startedAt;
  const workPart = (id: string, args: WorkArgs) => ({ type: "tool-call" as const, toolCallId: `work:${id}`, toolName: WORK_TOOL, args, result: "done" });
  // The turn running is what follows the owner's last message: a card may split it, never end it.
  const lastUser = messages.findLastIndex(isInput);
  const flush = (tail: boolean, end: number) => {
    if (!rows.length) return;
    const active = live && end - rows.length > lastUser;
    // Words with no tool call among them aren't work: replies to separate messages (#475) stay whole.
    if (!rows.some(isTrace)) {
      out.push(...rows.slice(0, -1));
      rows = rows.slice(-1);
    }
    const first = rows[0]!;
    const last = rows.at(-1)!;
    const running = tail && live;
    const known = grouped.get(first);
    if (
      known?.since === since &&
      known.active === active &&
      known.running === running &&
      known.rows.length === rows.length &&
      known.rows.every((m, i) => m === rows[i])
    ) {
      out.push(known.message);
      rows = [];
      return;
    }
    // The answer is the last words, even when a tool call follows them (submit_outputs): never hidden in the work. While the turn runs, only the last row can be it.
    const answer = active ? (isText(last) ? last : null) : (rows.findLast(isText) ?? null);
    const steps = rows
      .filter((m) => m !== answer)
      .map((m): WorkStep => {
        const part = partsOf(m)[0]!;
        if (!isTrace(m)) return { id: String(m.id), kind: "text", text: part.text ?? "" };
        return {
          id: String(m.id),
          kind: "trace",
          text: part.args?.text ?? "",
          ...(part.args?.args ? { args: part.args.args } : {}),
          ...(part.args?.limit ? { limit: part.args.limit } : {}),
        };
      });
    // The turn's end as Dispand heard of it, once it has ended: the span runs to it.
    const ends = running ? [] : rows.flatMap((m) => endedOf(m) ?? []);
    const ended = ends.length ? Math.max(...ends) : undefined;
    if (!steps.length && !running) out.push(answer ?? last);
    else {
      const content = [
        workPart(String(first.id), { from: since ?? timeOf(first), to: ended ?? timeOf(last), live: running, steps }),
        ...(answer ? partsOf(answer) : []),
      ];
      const message: ThreadMessageLike = {
        id: first.id,
        role: "assistant",
        createdAt: first.createdAt,
        content: content as never,
        ...(ended === undefined ? {} : { metadata: { custom: { endedAt: ended } } }),
      };
      grouped.set(first, { rows, since, active, running, message });
      out.push(message);
    }
    rows = [];
  };
  for (const [i, message] of messages.entries()) {
    if (isText(message) || isTrace(message)) rows.push(message);
    else {
      flush(false, i);
      out.push(message);
      since = timeOf(message);
    }
  }
  flush(true, messages.length);
  const last = out.at(-1);
  // Sent (or begun from the agent's instructions), and nothing said yet.
  if (live && since !== null && (!last || isInput(last))) {
    const id = String(last?.id ?? "start");
    out.push({
      id: `work:${id}`,
      role: "assistant",
      createdAt: new Date(since),
      content: [workPart(id, { from: since, to: since, live: true, steps: [] })] as never,
    });
  }
  return out;
}

const same = (m: ThreadMessageLike) => m;

/** The text of what the owner sent from the composer. */
export const textOf = (message: AppendMessage) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

/**
 * The library's runtime over a run's chat. `canSend`: false while the conversation cannot continue or a question waits; `onSend` sends the
 * owner's words through Dispand's own procedures.
 */
/**
 * The composer's attachments: each file is held by Dispand as it is added (`hold`, `files.hold`),
 * under the id the message sends later (`heldIdOf`); removing it from the composer leaves it to the sweep.
 */
export function heldAttachments(hold: (file: File) => Promise<{ id: string; image: boolean }>): AttachmentAdapter {
  return {
    accept: "*",
    async *add({ file }): AsyncGenerator<PendingAttachment> {
      const pending: PendingAttachment = {
        id: randomId(),
        type: "file",
        name: file.name,
        file,
        content: [],
        status: { type: "running", reason: "uploading", progress: 0 },
      };
      yield pending;
      const held = await hold(file);
      // Only the server's raster sniff permits a preview; never trust the browser's MIME.
      // Complete already: the library shows a message whose files it still has to finish as a row of the thread, and one
      // the queue refuses would stay there as if sent. Its types leave complete to `send`; the composer takes it from here.
      yield {
        ...pending,
        heldId: held.id,
        type: held.image ? "image" : "file",
        content: held.image ? [{ type: "image", image: `/files/${encodeURIComponent(held.id)}` }] : [],
        status: { type: "complete" },
      } as unknown as PendingAttachment;
    },
    async remove() {},
    async send() {
      throw new Error("Attachment has not finished uploading");
    },
  };
}

/** The id Dispand holds a message's file under: the composer keeps the one it gave it while it uploaded. */
export const heldIdOf = (file: CompleteAttachment) => (file as { heldId?: string }).heldId ?? file.id;

/** What the owner does with the chat's queued messages, through Dispand's procedures; `steer`: send it now, into the running turn. */
export type QueueActions = {
  send: (message: AppendMessage) => void;
  steer: (queuedId: string) => void;
  edit: (queuedId: string, text: string) => void;
  remove: (queuedId: string) => void;
};

const queueItems = new WeakMap<object, QueueItemState>();
const ofQueued = (q: Queued): QueueItemState => ({ id: q.id, prompt: q.text, parts: [{ type: "text", text: q.text }] });

/**
 * The chat's queued messages as the library's queue (`ComposerPrimitive.Queue`). The server keeps
 * them and decides what waits, so both lanes send the same way, and no item moves ahead of
 * another here. While a turn runs or items wait, the composer sends through it; otherwise
 * through `onNew`, which gives a failed draft back.
 */
function queueOf(
  run: RunSnapshot | null,
  chatStepId: string | undefined,
  running: boolean,
  actions: QueueActions | undefined,
): ExternalThreadQueueAdapter | undefined {
  // Emptied by retention: its queued messages kept no words, and none goes any more.
  const items = (run?.run.contentRemovedAt ? [] : (run?.queue ?? []))
    .filter((q) => q.stepRunId === chatStepId)
    .map((q) => {
      let item = queueItems.get(q);
      if (!item) queueItems.set(q, (item = ofQueued(q)));
      return item;
    });
  if (!actions || (!running && items.length === 0)) return undefined;
  // `QueueItemPrimitive.Steer` moves an item to the steer lane: the server sends it now. No other move reorders the server's queue.
  return {
    items,
    steerItems: [],
    enqueue: actions.send,
    steer: actions.send,
    move: (id, placement) => {
      if (placement.lane === "steer") actions.steer(id);
    },
    edit: (id, message) => actions.edit(id, textOf(message)),
    remove: actions.remove,
  };
}

export function useRunThread(options: {
  run: RunSnapshot | null;
  chatStepId: string | undefined;
  canSend: boolean;
  onSend: (message: AppendMessage) => Promise<void>;
  onCancel?: () => Promise<void>;
  attachments?: AttachmentAdapter;
  suggestions?: ThreadSuggestion[];
  queue?: QueueActions;
}) {
  // Read-aloud of a message, in the app's language of the moment it is read.
  const { i18n } = useTranslation();
  const [speech] = useState(() => readAloudAdapter(i18n));
  const isRunning = options.run?.steps.find((step) => step.id === options.chatStepId)?.turnStatus === "running";
  return useExternalStoreRuntime({
    messages: threadMessages(options.run, options.chatStepId),
    convertMessage: same,
    suggestions: options.suggestions,
    isRunning,
    onCancel: options.onCancel,
    isSendDisabled: !options.canSend,
    onNew: options.onSend,
    queue: queueOf(options.run, options.chatStepId, isRunning, options.queue),
    adapters: { attachments: options.attachments, speech },
  });
}

/** A step's messages as a thread nobody writes to: the run page's transcript. */
export function useTranscript(messages: readonly Message[]) {
  return useExternalStoreRuntime({
    messages: groupWork(
      messages.map((m) => kept(m, ofMessage)),
      false,
      null,
    ),
    convertMessage: same,
    isDisabled: true,
    onNew: async () => {},
  });
}
