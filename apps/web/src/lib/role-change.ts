import { ORPCError } from "@orpc/client";
import { useSyncExternalStore } from "react";
import { isNotFound } from "./refusal.ts";

/** What was refused as read-only: only reads (a poll, a stream), or a change, which was lost. */
type Refused = "read" | "change";

// By `roleKey`: written when a call fails, never while rendering.
let refused: ReadonlyMap<string, Refused> = new Map();
/** Whose call each refusal answered: the page's mutations hear of the error without knowing it. */
const refusedFor = new WeakMap<ORPCError<string, unknown>, string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const set = (next: ReadonlyMap<string, Refused>) => {
  refused = next;
  for (const listener of listeners) listener();
};

/** A person in a workspace: whose role a refusal, or a read of it, is about. */
export const roleKey = (viewerId: string | undefined, workspaceId: string | undefined) => `${viewerId}/${workspaceId}`;

/** Whether the server refused a call because the person only reads the workspace. */
export const isReadOnlyRefusal = (error: unknown): error is ORPCError<string, unknown> =>
  error instanceof ORPCError && error.code === "FORBIDDEN" && (error.data as { key?: unknown } | undefined)?.key === "workspace.readOnly";

/** Records a call refused as read-only, sent for `key` (`roleKey`): the person reads only there now, whatever the page still holds. */
export function noteReadOnly(error: unknown, key: string): void {
  if (!isReadOnlyRefusal(error)) return;
  refusedFor.set(error, key);
  if (!refused.has(key)) set(new Map(refused).set(key, "read"));
}

/** Records that the refused call was a change, which was not saved; any other error is ignored. */
export function noteChangeRefused(error: unknown): void {
  const key = isReadOnlyRefusal(error) ? refusedFor.get(error) : undefined;
  if (key) set(new Map(refused).set(key, "change"));
}

/** Forgets the refusal of `key`, or every one (a reload does it for the page). */
export function forgetReadOnly(key?: string): void {
  if (key === undefined) return set(new Map());
  if (refused.has(key)) set(new Map([...refused].filter(([k]) => k !== key)));
}

/** What of `key`'s calls was refused as read-only, if any. */
export const readOnlyRefused = (key: string): Refused | undefined => refused.get(key);

/** `readOnlyRefused` for a component; never on the server, so hydration matches. */
export const useReadOnlyRefused = (key: string): Refused | undefined =>
  useSyncExternalStore(
    subscribe,
    () => readOnlyRefused(key),
    () => undefined,
  );

const TABLE_READS = new Set(["tables.get", "rows.list", "rows.get"]);
const tableRefused = new Set<(key: string) => void>();

/** Tells of a table read answered as not there, sent for `key` (`roleKey`): to someone held as a manager, maybe because they no longer are. */
export function noteTableRefused(error: unknown, path: readonly string[], key: string): void {
  if (isNotFound(error) && TABLE_READS.has(path.join("."))) for (const listener of tableRefused) listener(key);
}

/** Calls `listener` with whose read each `noteTableRefused` is about, until the function it returns is called. */
export function onTableRefused(listener: (key: string) => void): () => void {
  tableRefused.add(listener);
  return () => void tableRefused.delete(listener);
}
