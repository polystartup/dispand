import { useSyncExternalStore } from "react";

// Who the person made owner and so lost every workspace to: the page they handed it over on is gone by
// the time the no-workspace screen shows, so the screen reads it here. Written by the people page, never while rendering.
let heir: string | undefined;
const listeners = new Set<() => void>();
const set = (next: string | undefined) => {
  if (next === heir) return;
  heir = next;
  for (const listener of listeners) listener();
};

/** Records the new owner's name for the no-workspace screen. */
export const noteHandover = (name: string): void => set(name);

/** Forgets it: the person has a workspace again, or signed out. */
export const forgetHandover = (): void => set(undefined);

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The new owner's name, while the person has no workspace because they handed ownership over; none on the server, so hydration matches. */
export const useHandover = (): string | undefined =>
  useSyncExternalStore(
    subscribe,
    () => heir,
    () => undefined,
  );
