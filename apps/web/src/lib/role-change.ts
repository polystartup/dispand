import { ORPCError } from "@orpc/client";
import { useSyncExternalStore } from "react";

// The workspaces where a call was refused as read-only, written by the API link when a call fails, never while rendering.
let refused: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Records a call of `workspaceId` refused with FORBIDDEN and `workspace.readOnly`: the person reads only there now, whatever the page still holds. */
export function noteReadOnly(error: unknown, workspaceId: string | undefined): void {
  if (!workspaceId || refused.has(workspaceId) || !(error instanceof ORPCError) || error.code !== "FORBIDDEN") return;
  if ((error.data as { key?: unknown } | undefined)?.key !== "workspace.readOnly") return;
  refused = new Set(refused).add(workspaceId);
  for (const listener of listeners) listener();
}

/** Forgets every refusal (a reload does it for the page). */
export function forgetReadOnly(): void {
  if (refused.size) refused = new Set();
  for (const listener of listeners) listener();
}

/** Whether a call of this workspace was refused as read-only. */
export const readOnlyRefused = (workspaceId: string | undefined): boolean => !!workspaceId && refused.has(workspaceId);

/** `readOnlyRefused` for a component; never on the server, so hydration matches. */
export const useReadOnlyRefused = (workspaceId: string | undefined): boolean =>
  useSyncExternalStore(
    subscribe,
    () => readOnlyRefused(workspaceId),
    () => false,
  );
