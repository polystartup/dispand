// What the commands do to the machine and the person: `io` is the real one, tests pass fakes.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { platform } from "node:os";
import { dirname } from "node:path";
import { createInterface } from "node:readline/promises";
import { styleText } from "node:util";
import type { Out, Status } from "./check.ts";
import { hiddenInput } from "./hidden.ts";

export type Io = Out & {
  /**
   * Runs a command; `input` goes to its stdin; `onLine` sees its output as it comes (else it is shown);
   * past `timeout` milliseconds it is killed and fails.
   */
  run(file: string, args: string[], options?: { input?: string; onLine?: (line: string) => void; timeout?: number }): Promise<number>;
  /** Starts a command that outlives this one (the VM). */
  start(file: string, args: string[]): void;
  has(file: string): Promise<boolean>;
  /** A text file of this machine, or undefined when it can't be read. */
  read(path: string): string | undefined;
  ask(question: string): Promise<string>;
  askHidden(question: string): Promise<string>;
  /** Opens `url` in the browser; false when no browser could be started (SSH, no display). */
  open(url: string): Promise<boolean>;
  /** The status and body of a GET, redirects not followed; it rejects when nothing answers within 10 s. */
  get(url: string): Promise<{ status: number; body: string }>;
  /** Bytes free where `path` (or its closest existing parent) lives; undefined when unknown. */
  freeBytes(path: string): number | undefined;
};

/** A command of `npx dispand`, in its own file: `main.ts` lists them. */
export type Run = (args: string[], io: Io) => Promise<void>;

/** The command that says whether a program is on PATH, on this system: Windows has no `sh`. */
export function lookupCommand(system: string, file: string): [string, string[]] {
  return system === "win32" ? ["where", ["/q", file]] : ["sh", ["-c", 'command -v "$1" >/dev/null', "sh", file]];
}

/** The command that opens a URL in the default browser, on this system. */
export function opener(system: string, url: string): [string, string[]] {
  if (system === "darwin") return ["open", [url]];
  // `start`'s first quoted argument is the window title; `cmd` parses `&`, so the URL is quoted.
  if (system === "win32") return ["cmd", ["/d", "/s", "/c", `start "" "${url}"`]];
  return ["xdg-open", [url]];
}

/** The list's labels in colour, which `styleText` leaves out when stdout isn't a terminal or NO_COLOR is set. */
const COLOURS: Record<Status, Parameters<typeof styleText>[0]> = {
  ok: "green",
  install: "cyan",
  warning: ["bold", "yellow"],
  problem: ["bold", "red"],
};

export function freeBytes(path: string) {
  let at = path;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  try {
    const stats = statfsSync(at);
    return stats.bavail * stats.bsize;
  } catch {
    return undefined;
  }
}

export const io: Io = {
  run: (file, args, options = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(file, args, {
        stdio: [options.input === undefined ? "inherit" : "pipe", options.onLine ? "pipe" : "inherit", "inherit"],
        timeout: options.timeout,
      });
      if (options.input !== undefined) child.stdin!.end(options.input);
      if (options.onLine) {
        const onLine = options.onLine;
        createInterface({ input: child.stdout! }).on("line", (line) => onLine(line));
      }
      child.on("error", reject).on("close", (code) => resolve(code ?? 1));
    }),
  start: (file, args) => spawn(file, args, { detached: true, stdio: "ignore" }).unref(),
  has: (file) =>
    new Promise((resolve) => {
      const [lookup, args] = lookupCommand(platform(), file);
      spawn(lookup, args, { stdio: "ignore" }).on("close", (code) => resolve(code === 0));
    }),
  read: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
  ask: async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(question);
    } finally {
      rl.close();
    }
  },
  askHidden: (question) => hiddenInput(process.stdin, process.stdout, question),
  open: (url) =>
    new Promise((resolve) => {
      const [file, args] = opener(platform(), url);
      // xdg-open exits non-zero when it finds no browser (no display); a missing opener fails to spawn.
      spawn(file, args, { stdio: "ignore", windowsVerbatimArguments: true })
        .on("error", () => resolve(false))
        .on("close", (code) => resolve(code === 0));
    }),
  say: (text) => console.log(text),
  get width() {
    return process.stdout.columns;
  },
  paint: (status, text) => styleText(COLOURS[status], text, { stream: process.stdout }),
  get: async (url) => {
    // A redirect is answered as is, never followed: nothing goes to a host the person didn't type.
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    // Only a 200 may be the build manifest: no other body is read.
    if (response.status === 200) return { status: 200, body: await response.text() };
    await response.body?.cancel();
    return { status: response.status, body: "" };
  },
  freeBytes,
};
