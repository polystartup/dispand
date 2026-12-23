import type { RecordResult } from "../messages/record-result.ts";

// Only the in-process platform caller mints these capabilities. JSON from MCP/native tools
// cannot impersonate them by returning the same key, name, or result-shaped properties.
const specs = new WeakSet<object>();
const results = new WeakMap<object, RecordResult>();

export function recordToolSpec<T extends object>(spec: T): T {
  specs.add(spec);
  return spec;
}

export function isRecordTool(spec: object | undefined): boolean {
  return spec !== undefined && specs.has(spec);
}

export function withRecordResult<T extends object>(outcome: T, record: RecordResult): T {
  results.set(outcome, record);
  return outcome;
}

export function recordResultOf(outcome: object): RecordResult | undefined {
  return results.get(outcome);
}

// The files `files_read` gave a tool result (`platform/files-read.ts`), carried by its item for the model
// calls that follow. Minted in process only, like a record: no tool's output can claim a file by its shape.
const files = new WeakMap<object, { id: string; name: string }[]>();

export function withToolFiles<T extends object>(outcome: T, read: { id: string; name: string }[]): T {
  files.set(outcome, read);
  return outcome;
}

export function toolFilesOf(outcome: object): { id: string; name: string }[] | undefined {
  return files.get(outcome);
}
