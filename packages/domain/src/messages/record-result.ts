import type { HarnessEvent } from "@dispand/runner-protocol";
import type { LimitNote } from "../agents/limits.ts";
import type { Cell, FieldType } from "../data/fields.ts";

/** Authorized values and their display labels, captured when rows_get succeeds. */
export type RecordResult = {
  kind: "record";
  tableId: string;
  rowId: string;
  fields: { id: string; name: string; type: FieldType; value: Cell }[];
};

export type RecordToolResult = {
  toolCallId: string;
  turnId: string;
  args: { id: string };
  record: RecordResult;
};

/**
 * A generated artifact shown in the chat (`artifact_show`): a reference only, never its code,
 * which `artifacts.get` returns to its owner. `replaces` names the earlier artifact a revision stands in for. Only that tool writes one.
 */
export type ArtifactRef = { kind: "artifact"; artifactId: string; title: string; format: "html" | "svg"; size: number; replaces?: string };

/**
 * A Job shown in the chat (`jobs_show`): its id only. Each reader reads the Job itself, with their
 * own access, so nothing of it is copied into the message. Only that tool writes one.
 */
export type JobRef = { kind: "job"; runId: string };

/**
 * A conversation's setup card: its run's id only. Each reader reads its readiness
 * (`tools.setupReadiness`) with their own access. Only the engine writes one, once per
 * conversation, when an item of an applied proposal is made (`platform/readiness.ts`).
 */
export type SetupRef = { kind: "setup"; runId: string };

/**
 * A step of a conversation's setup its person just completed (`Engine.wakeChat`), on the input row that
 * wakes the conversation's agent: the event's kind and the tool's id and name. The transcript shows it as
 * Dispand's, never as the person's words; the session gets a fixed sentence. Only the engine writes one.
 */
export type SetupEvent =
  | { kind: "event"; event: "signed-in" | "settings-saved"; toolId: string; name: string }
  /** A model (a cloud harness) or Claude Code or Codex on a connected runner (a CLI harness) added from the card: the harness's id and name. */
  | { kind: "event"; event: "model-connected" | "runner-connected"; harnessId: string; name: string }
  /** A drafted agent a manager set up from the card (`plugins.setUp`): the agent's id and name. */
  | { kind: "event"; event: "agent-set-up"; agentId: string; name: string }
  /** Every step its agent asked of the person ticked, or a step done while its agent was busy (`Engine.wakeOwed`): which one isn't kept. */
  | { kind: "event"; event: "steps-changed"; name?: never }
  /** An answer a lost session was given, which its resume carries again (`noteMayHaveRun`): what it allowed may already have been done. */
  | { kind: "event"; event: "answer-may-have-run"; questionId: string; name?: never }
  /**
   * A wait its agent made (`jobs_wait`) settled: met or timed out (`engine/waits.ts`); or a correction turn after its Done when's
   * check failed (`engine/runner-check.ts`). Its resume carries the words.
   */
  | { kind: "event"; event: "wait-over"; name?: never }
  /** That wait's resume found its transcript gone: a new session went on, told the conversation (`freshAfterWake`). */
  | { kind: "event"; event: "fresh-session"; name?: never };

/**
 * A file a Job handed over in its chat (`files_save`): its attachment id, name and size. The message's `files` carry it,
 * which is what lets the run's readers download it. Only that tool writes one.
 */
export type FileRef = { kind: "file"; attachmentId: string; name: string; size: number };

/** One side of a model switch: its harness's name and the model it calls (null: the CLI's own default), as they were then. */
export type SwitchSide = { harness: string; model: string | null };

/**
 * A conversation's person picked another harness or model (`Chats.setChatSelection`): what it ran on and what it runs
 * on next, by name. Only the engine writes one; never sent to the session.
 */
export type SwitchRef = { kind: "switch"; from: SwitchSide; to: SwitchSide };

/**
 * A chat's session was ended between its turns or while it waited, as its workspace got
 * ready to move (`Engine.endAtRest`), with any turn its CLI had just begun by itself. A line of the transcript for its
 * people, which its agent is never told. Only the engine writes one.
 */
export type SessionEnded = { kind: "event"; event: "session-ended"; name?: never };

/** What a message may show: a record card, an artifact, a Job, a setup, a setup's event, a session's end, a file, a model switch, or that a call ran within its limits or was refused by one. */
export type ToolMessageResult = RecordToolResult | ArtifactRef | JobRef | SetupRef | SetupEvent | SessionEnded | FileRef | SwitchRef | LimitNote;

/** In-process cloud events only; never part of the runner's wire protocol. */
export type CloudRecordEvent =
  | { type: "record-start"; toolCallId: string; turnId: string; args: { id: string } }
  | ({ type: "record-result" } & RecordToolResult)
  /** A call of the tool named `name` ended: its limits let it run, or refused it. */
  | { type: "limit"; name: string; note: LimitNote };
export type CloudEvent = HarnessEvent | CloudRecordEvent;
