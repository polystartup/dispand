import { AsyncLocalStorage } from "node:async_hooks";
import { dirname } from "node:path";

const leftOut = new AsyncLocalStorage<Set<string>>();

/** Runs one read of a plugin that takes these paths, and what is under them, as absent. */
export function leavingOut<T>(paths: string[], read: () => Promise<T>): Promise<T> {
  return leftOut.run(new Set(paths), read);
}

/** Whether the read under way takes `path` as absent (`leavingOut`). */
export function isLeftOut(path: string): boolean {
  const gone = leftOut.getStore();
  if (!gone?.size) return false;
  for (let at = path; at !== dirname(at); at = dirname(at)) if (gone.has(at)) return true;
  return false;
}
