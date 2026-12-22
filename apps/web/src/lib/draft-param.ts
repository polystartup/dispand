import { useRouter } from "@tanstack/react-router";
import { useCallback, useSyncExternalStore } from "react";

/**
 * The mail draft the address asks to show open (`?draft=`, the Inbox's "Open draft"), read from the router's history: it
 * follows each navigation, even to the conversation already shown, renders on the server, and is none without a router.
 */
export function useDraftParam(): string | undefined {
  const router = useRouter({ warn: false });
  const subscribe = useCallback((changed: () => void) => router?.history.subscribe(changed) ?? (() => {}), [router]);
  return useSyncExternalStore(
    subscribe,
    () => new URLSearchParams(router?.history.location.search ?? "").get("draft") ?? undefined,
    () => undefined,
  );
}
