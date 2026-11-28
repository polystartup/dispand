import type { HarnessEvent } from "@dispand/runner-protocol";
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
 * which `artifacts.get` returns to its owner. Only that tool writes one.
 */
export type ArtifactRef = { kind: "artifact"; artifactId: string; title: string; format: "html" | "svg"; size: number };

/**
 * A Job shown in the chat (`jobs_show`): its id only. Each reader reads the Job itself, with their
 * own access, so nothing of it is copied into the message. Only that tool writes one.
 */
export type JobRef = { kind: "job"; runId: string };

/** What a tool message may show: a record card, an artifact or a Job. */
export type ToolMessageResult = RecordToolResult | ArtifactRef | JobRef;

/** In-process cloud events only; never part of the runner's wire protocol. */
export type CloudRecordEvent =
  { type: "record-start"; toolCallId: string; turnId: string; args: { id: string } } | ({ type: "record-result" } & RecordToolResult);
export type CloudEvent = HarnessEvent | CloudRecordEvent;
