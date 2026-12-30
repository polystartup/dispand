import { readdirSync, readFileSync } from "node:fs";
import { onTestFinished } from "vitest";

// What the tests of the file readers' children (`readerChild`) share: their limits lowered, and a child found to stop it.

/** A reader's limits lowered for one test. */
export const lowered = <T extends object>(limits: T, values: Partial<T>) => {
  const was = { ...limits };
  Object.assign(limits, values);
  onTestFinished(() => void Object.assign(limits, was));
};

/** A file of `/proc`, empty for a thread or process that ended since it was listed. */
const proc = (path: string) => {
  try {
    return readFileSync(`/proc/${path}`, "utf8");
  } catch {
    return "";
  }
};

/**
 * The first reader child of this process, once it runs (Linux's `/proc`), by its heap's flag (`--max-old-space-size=<heapMb>`): its
 * shell, then node in its place, under one pid.
 */
export async function reader(heapMb: number): Promise<number> {
  for (;;) {
    for (const task of readdirSync("/proc/self/task"))
      for (const pid of proc(`self/task/${task}/children`).split(" ").filter(Boolean))
        if (proc(`${pid}/cmdline`).includes(`--max-old-space-size=${heapMb}`)) return Number(pid);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Stops the first reader child with this heap for `ms`, then lets it go on. */
export async function starve(heapMb: number, ms: number): Promise<void> {
  const pid = await reader(heapMb);
  process.kill(pid, "SIGSTOP");
  await new Promise((resolve) => setTimeout(resolve, ms));
  process.kill(pid, "SIGCONT");
}
