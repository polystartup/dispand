import {
  type Answer,
  asData,
  attachmentPath,
  consultAnswer,
  consultFailure,
  dataBlock,
  dataRule,
  dataTag,
  isAttachmentPath,
  MAX_RESULT_FILES,
  type QuestionPayload,
  REQUEST_APPROVAL,
  type SessionFile,
  TEXT,
} from "@dispand/runner-protocol";
import type { MessageFile } from "../db/schema.ts";
import { oneLine } from "../text.ts";
import type { MessageRow, QuestionRow } from "./views.ts";

/** What the agent is told of an approval its person answered by writing in the conversation (`QuestionFlow.reply`): their message goes to it as itself. */
export const REPLIED =
  "They wrote a message in the conversation instead of approving: nothing was approved. Their message is their answer and comes as a message of its own, maybe not the next one: if you don't have it yet, end your turn and it will. Once you have read it, go on from it, and ask again for whatever still needs an approval: a proposal you asked for is closed, so propose it again and ask with the new id. When it only agrees (a “yes”), first tell them that typing approves nothing and to press Approve on the new card.";

/** Sent as the first message of a session resumed after its runner lost it. */
export const RESUME_PROMPT = "Dispand reconnected after an interruption. Continue where you left off.";

/**
 * A turn its runner paused as it stopped (protocol 63), for an update or a restart: at a safe point, unless its deadline passed with
 * a tool call still running, which a held turn-end doesn't tell apart. So it says that a call may have been cut.
 */
export const DRAINED_PROMPT =
  "Your runner restarted, for an update or a restart. Dispand paused your turn first, between tool calls unless one ran past the deadline: if your last tool call has no result, it may or may not have happened, so check before doing it again. Continue where you left off.";

/** A Word or Excel file by its name: only a hint for the agent, `files_read` tells one by its bytes. */
const OFFICE_NAME = /\.(docx|xlsx|xlsm)$/i;

/**
 * A chat message to a CLI session with its files: each at a path Dispand makes in the run folder
 * (`attachmentPath`), which the text names, the original name only as words beside it. A path
 * that isn't `isAttachmentPath` (one a CLI reads as configuration) is refused here, before any
 * runner is told: the runner refuses it again.
 */
export function chatFiles(text: string, files: MessageFile[]): { text: string; files?: SessionFile[] } {
  if (files.length === 0) return { text };
  const sent = files.map((f) => ({ attachmentId: f.id, path: attachmentPath(f.id, f.name) }));
  if (sent.some((f) => !isAttachmentPath(f.path))) throw new Error("an attachment's path isn't one a session may get");
  // Stem has no `files_read`: the words hold for it too.
  const how = (f: MessageFile) => (OFFICE_NAME.test(f.name) ? `; where you have files_read, use files_read with ${f.id} for its text` : "");
  const lines = sent.map((f, i) => `- ${f.path} (attached as “${oneLine(files[i]!.name)}”${how(files[i]!)})`);
  return { text: `${text}\n\nFiles attached to this message, copied into your working folder (paths relative to it):\n${lines.join("\n")}`, files: sent };
}

/** Who gave an agent's answer (`inbox`), as the asking Job is told it. */
const answeredByAgent = (name: string) => `Answered by the agent ${name}`;

/**
 * An agent's choice answer as a CLI session gets it: a CLI shows any answer as the owner's, so
 * each question's answer says, in its own words, which agent gave it (a label so changed reaches
 * the CLI as free text, whole). It goes with the answer: the session resumes on it.
 */
export function attributed(answer: Answer, name: string): Answer {
  if (answer.kind !== "choice") return answer;
  const note = ` (${answeredByAgent(name)}, not by the owner)`;
  const answers = Object.fromEntries(
    Object.entries(answer.answers).map(([question, given]) => [
      question,
      Array.isArray(given) ? given.map((g, i) => (i === given.length - 1 ? g + note : g)) : given + note,
    ]),
  );
  return { kind: "choice", answers };
}

/** The words of an approval asked with `request_approval`; null for any other question. */
function approvalWords(payload: QuestionPayload): string | null {
  if (payload.kind !== "permission" || payload.toolName !== REQUEST_APPROVAL) return null;
  const message = (payload.input as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : null;
}

/**
 * Follows, in the same text, an answer written to a session found lost since (`noteMayHaveRun`): fixed words, never the
 * question's, so nothing an agent wrote reads as Dispand's.
 */
export const MAY_HAVE_RUN =
  "[Dispand, not the person] Your previous session was lost after it was given this answer: what it allowed or asked for may already have been done. Check before doing it again.";

/** An answer in words, with `MAY_HAVE_RUN` after it when its lost session may have acted on it (`warned`). */
/** After an owner's message a lost session received and none of its finished turns answered (`doubtful`). */
export const MAY_HAVE_GOT =
  "[Dispand, not the person] Your previous session was lost after it received this message, before it finished answering it: it may already be in your history, and what it asks may already be done. Check before doing it again.";

export function answerWords(q: Pick<QuestionRow, "payload" | "answer"> & Partial<Pick<QuestionRow, "answeredBy">>, warned: boolean): string {
  return warned ? `${answerText(q)}\n\n${MAY_HAVE_RUN}` : answerText(q);
}

/** An answer in words, for a session that can only get it as a message. */
export function answerText(q: Pick<QuestionRow, "payload" | "answer"> & Partial<Pick<QuestionRow, "answeredBy">>): string {
  const a = q.answer!;
  if (a.kind === "consult") {
    // The answer of the agent consulted, which the asker is told it is from; or why there is none.
    if (a.outcome === "failed") return consultFailure(a.text);
    return consultAnswer(q.answeredBy?.type === "agent" ? q.answeredBy.name : "consulted", a.text);
  }
  if (a.kind === "choice") {
    const parts = Object.entries(a.answers).map(([question, answer]) => `“${question}”: ${Array.isArray(answer) ? answer.join(", ") : answer}`);
    // An agent's answer is its words, not the owner's: data to the asker.
    if (q.answeredBy?.type === "agent") return `${answeredByAgent(q.answeredBy.name)}:\n\n${asData(parts.join("; "))}`;
    // Answered by nobody: Dispand's own text, never said to be a person's.
    const by = q.answeredBy?.type === "nobody" ? "No person answered" : "The owner answered";
    return `${by}: ${parts.join("; ")}.`;
  }
  if (a.kind === "permission") {
    const asked = approvalWords(q.payload);
    // An approval the agent asked for in its own words: told back with those words.
    if (asked !== null)
      return `The owner ${a.decision === "deny" ? "denied" : "approved"} your request (“${asked.slice(0, 500).toWellFormed()}”)${a.message ? `: ${a.message}` : "."}`;
    const tool = q.payload.kind === "permission" ? q.payload.toolName : "the tool";
    const verdict = a.decision === "deny" ? "denied" : "allowed";
    const scope = a.remember === "run" ? " for this run" : a.remember === "always" ? " for this and future runs" : "";
    // Answered by nobody: a limit on the action decided (`Engine.answeredByLimit`).
    const by = q.answeredBy?.type === "nobody" ? "A limit on this action" : "The owner";
    return `${by} ${verdict} ${tool}${scope}${a.message ? `: ${a.message}` : "."}`;
  }
  return a.confirmed
    ? "The owner confirmed your values: call submit_outputs again with them."
    : `The owner did not confirm your values${a.feedback ? `: ${a.feedback}` : "."}`;
}

/** A resume's words for the requests its lost session left unanswered: the new session asks again (`resumePrompt`). */
export const UNASKED = "[Dispand, not the person] Your previous session was lost before the owner answered:";
export const ASK_AGAIN =
  "Your new session doesn't hold that request, so don't wait for it: if you still need it, do the same again, and the owner is asked anew.";

/** The requests themselves (a Question's words are the agent's, maybe quoted from data) go in a block, Dispand's words outside it. */
function unaskedLine(asked: QuestionRow[]): string {
  const tag = dataTag();
  return `${UNASKED}\n${dataBlock(tag, asked.map(questionText).join("\n"))}\n${ASK_AGAIN}\n\n${dataRule(tag)}`;
}

function questionText(q: QuestionRow): string {
  const p = q.payload;
  if (p.kind === "choice") return p.questions.map((x) => `“${x.question}”`).join(", ");
  if (approvalWords(p) !== null) return "your approval request";
  if (p.kind === "consult") return "the answer of the agent you consulted";
  if (p.kind === "permission") return `permission to use ${p.toolName}`;
  return "confirmation of your values";
}
/**
 * The conversation so far, for a chat's fresh session that doesn't have it (its transcript is
 * gone, or its harness changed), in at most `room` characters: the newest kept when it doesn't all
 * fit. Empty when there is nothing earlier.
 */
export function earlierConversation(rows: (Pick<MessageRow, "role" | "text"> & Partial<Pick<MessageRow, "result">>)[], room: number): string {
  const head = "Earlier in this conversation, in a session that has ended (context: don't redo what it already did):";
  const tag = dataTag();
  const rule = dataRule(tag);
  const kept: string[] = [];
  let length = head.length;
  let hasAssistant = false;
  for (const { role, text, result } of rows.toReversed()) {
    // A setup's event that woke the agent isn't the owner's words, and nothing to carry on from.
    if (!text || (role !== "assistant" && role !== "user") || (result && "kind" in result && result.kind === "event")) continue;
    const assistant = role === "assistant";
    const line = assistant ? dataBlock(tag, `You answered: ${text}`) : `The owner wrote: ${text}`;
    const added = 2 + line.length + (assistant && !hasAssistant ? 2 + rule.length : 0);
    if (length + added > room) break;
    kept.unshift(line);
    length += added;
    hasAssistant ||= assistant;
  }
  if (hasAssistant) kept.push(rule);
  return kept.length ? [head, ...kept].join("\n\n") : "";
}

/** What ends a conversation told again to a fresh CLI session, which answers every prompt: what to answer in this one. */
const RECAP_ENDS = {
  /** Messages it carries follow in the same prompt. */
  asked: "New since then, to answer now:",
  /** A slash command follows as its own input: after other text it wouldn't run, and the conversation is no argument of it. */
  command: "The owner's next message, a command, follows this one. Nothing is to be answered here: reply with only “Ready.”",
  /** Nothing is owed: the last session was lost in the middle of a turn. */
  nothing: RESUME_PROMPT,
};
/** The most room a recap's end takes, with the blank line before it. */
export const RECAP_END = 2 + Math.max(...Object.values(RECAP_ENDS).map((end) => end.length));

/** A recap's prompt (`earlierConversation`), ended for what goes with it (`carried`) or comes after it (`next`, the first message owed). */
export function recapPrompt(recap: string, carried: boolean, next: Pick<MessageRow, "text"> | undefined): string {
  return `${recap}\n\n${RECAP_ENDS[carried ? "asked" : next?.text.startsWith("/") ? "command" : "nothing"]}`;
}

/** Of the messages owed, oldest first, those a recap's start carries, in one turn: up to a slash command. */
export function withRecap(owed: MessageRow[]): MessageRow[] {
  const command = owed.findIndex((m) => m.text.startsWith("/"));
  return command < 0 ? owed : owed.slice(0, command);
}

/**
 * The first message of a resumed session: what it missed while it was gone, as much as fits the
 * protocol's prompt limit (oldest first). What doesn't fit is returned, to follow as messages.
 * `withFiles` (a runner's start, protocol 44): a message's files go in the start, as a send carries
 * them, and its words name their paths; otherwise a message with files follows, with those after it.
 */
export function resumePrompt(
  original: string | null,
  // `warned`: its words carry `MAY_HAVE_RUN` (`warnedAnswers`).
  answered: (QuestionRow & { warned?: boolean })[],
  // `doubtful`: its words carry `MAY_HAVE_GOT`.
  unsent: (MessageRow & { doubtful?: boolean })[],
  waiting: QuestionRow[],
  withFiles = false,
): { prompt: string; files: SessionFile[]; answers: QuestionRow[]; messages: MessageRow[]; laterAnswers: QuestionRow[]; laterMessages: MessageRow[] } {
  // A native command must be the first text the harness sees, not quoted transcript prose: its file lines follow it, as a send's do.
  // Only while it fits a start (the protocol's text and its files): otherwise it follows the start as itself, as a send carries it.
  const first = unsent[0];
  const command =
    original === null && !answered.length && !waiting.length && first?.text.startsWith("/") && (withFiles || !first.files?.length)
      ? chatFiles(first.text, first.files ?? [])
      : undefined;
  if (command && command.text.length <= TEXT && (command.files?.length ?? 0) <= MAX_RESULT_FILES)
    return { prompt: command.text, files: command.files ?? [], answers: [], messages: [first!], laterAnswers: [], laterMessages: unsent.slice(1) };
  // A consulted agent's answer still comes; a person's request went with the lost session, which held its call.
  const consulted = waiting.filter((q) => q.payload.kind === "consult");
  const asked = waiting.filter((q) => q.payload.kind !== "consult");
  // An empty original (a chat whose trigger has no instructions) adds nothing.
  const parts = original === "" ? [] : [original ?? RESUME_PROMPT];
  let length = parts[0]?.length ?? 0;
  const waitingLine = [
    consulted.length ? `Still waiting for ${consulted.map(questionText).join("; ")}. It will come as a message.` : "",
    asked.length ? unaskedLine(asked) : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const room = TEXT - (waitingLine ? waitingLine.length + 2 : 0);
  let full = false;
  const fits = (text: string) => {
    if (!full && length + 2 + text.length <= room) {
      parts.push(text);
      length += 2 + text.length;
      return true;
    }
    // Once something doesn't fit, the rest follows it, so the order holds.
    full = true;
    return false;
  };
  // An answer and its warning are one text: never one without the other (`answerWords`).
  const answers = answered.filter((q) => fits(answerWords(q, !!q.warned)));
  const files: SessionFile[] = [];
  const messages = unsent.filter((m) => {
    // A setup's event that woke the agent carries its own words ("[Dispand, not the person] …"): never the owner's.
    // shortcut: a doubtful message that doesn't fit follows as itself, unmarked; mark it there too if long ones get lost.
    const doubt = m.doubtful ? `\n\n${MAY_HAVE_GOT}` : "";
    if (!m.files?.length) return fits(m.result && "kind" in m.result && m.result.kind === "event" ? m.text : `The owner wrote: ${m.text}${doubt}`);
    // Without `withFiles`, or past the files a start holds, a message with files goes as itself, which carries them: it and the rest follow.
    if (!withFiles || full || files.length + m.files.length > MAX_RESULT_FILES) return ((full = true), false);
    const sent = chatFiles(m.text, m.files);
    if (!fits(`The owner wrote: ${sent.text}${doubt}`)) return false;
    files.push(...sent.files!);
    return true;
  });
  if (waitingLine && length + 2 + waitingLine.length <= TEXT) parts.push(waitingLine);
  return {
    prompt: parts.join("\n\n"),
    files,
    answers,
    messages,
    laterAnswers: answered.slice(answers.length),
    laterMessages: unsent.slice(messages.length),
  };
}
