// The cleanup of run folders nobody used for `keepRunsDays` days (docs/security/sessions.md): what the sweep may
// remove, and when. Its lines say counts and bytes only, never a path or a run key.
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { realOf } from "./boundary.ts";
import { writeDurable } from "./durable.ts";
import { unlock } from "./skills.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;
/** What a fresh pairing writes as `keepRunsDays`, and the age an off cleanup counts from. */
export const DEFAULT_KEEP_RUNS_DAYS = 90;

/** A run key as the protocol has it: one path segment, never `.` or `..`. */
const RUN_KEY = /^[A-Za-z0-9_-]+$/;

const Kept = z.object({ runs: z.record(z.string(), z.number()), told: z.string().optional() });

/** When each run key was last used, in the runner's state: a folder's age is counted from here, never from file dates. */
export class LastUse {
  private readonly path: string;
  private readonly runs: Map<string, number>;
  /** The day (UTC) an off cleanup last said what it would remove. */
  private told: string | undefined;

  constructor(path: string) {
    this.path = path;
    let kept: z.infer<typeof Kept> = { runs: {} };
    try {
      kept = Kept.parse(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      // None yet, or unreadable: every folder is then given now, and nothing is removed for a whole period.
    }
    this.runs = new Map(Object.entries(kept.runs));
    this.told = kept.told;
  }

  keys(): string[] {
    return [...this.runs.keys()];
  }

  /** The time of a key's last use, or undefined with none on record. */
  of(runKey: string): number | undefined {
    return this.runs.get(runKey);
  }

  /** Whether the use was saved: a start is refused when it wasn't (`Sessions.start`), as a restart would read the time before it. */
  touch(runKeys: string[], now = Date.now()): boolean {
    if (runKeys.length === 0) return true;
    // The clock may be behind: a time saved is never lowered, and a key first seen gets at least the newest one saved.
    let newest = now;
    for (const at of this.runs.values()) newest = Math.max(newest, at);
    for (const key of runKeys) this.runs.set(key, Math.max(now, this.runs.get(key) ?? newest));
    return this.save();
  }

  forget(runKeys: string[]): void {
    if (runKeys.length === 0) return;
    for (const key of runKeys) this.runs.delete(key);
    this.save();
  }

  /** Whether an off cleanup may say its line at `now`: once a day. */
  tell(now: number): boolean {
    const day = new Date(now).toISOString().slice(0, 10);
    if (this.told === day) return false;
    this.told = day;
    this.save();
    return true;
  }

  /** Whether it could. Never fails a session's end or a sweep: a full disk is what the sweep is there for, and this process keeps the times in memory. */
  private save(): boolean {
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      writeDurable(this.path, JSON.stringify({ runs: Object.fromEntries(this.runs), told: this.told }), 0o600);
      return true;
    } catch (err) {
      console.error(`dispand-runner: can't save when its run folders were last used: ${(err as NodeJS.ErrnoException).code}`);
      return false;
    }
  }
}

/** The bytes of what is at `path`, no link followed. What can't be read counts for nothing. */
async function sizeOf(path: string): Promise<number> {
  try {
    const entry = await lstat(path);
    if (!entry.isDirectory()) return entry.size;
    let bytes = 0;
    for (const name of await readdir(path)) bytes += await sizeOf(join(path, name));
    return bytes;
  } catch {
    return 0;
  }
}

/** `bytes` in decimal units, with one decimal. */
const sized = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${(bytes / 1e6).toFixed(1)} MB`);
const counted = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/**
 * One sweep of `<root>/runs`: each run folder last used more than `keepDays` days before `now` goes, with its transcripts
 * (`<root>/cli/<run key>`). One a live session uses, or with no last use on record, is used now (`LastUse.touch`). With `keepDays` 0, it
 * only says what it would remove. `removing` wraps each removal with that of the key's other records.
 */
export async function sweepRuns(o: {
  root: string;
  keepDays: number;
  lastUse: LastUse;
  inUse: (runKey: string) => boolean;
  removing: (runKey: string, remove: () => Promise<void>) => Promise<void>;
  now: number;
}): Promise<void> {
  const { lastUse, now } = o;
  const days = o.keepDays || DEFAULT_KEEP_RUNS_DAYS;
  const root = realOf(o.root);
  const [runs, transcripts] = [join(root, "runs"), join(root, "cli")];
  // Every entry removed is then directly under one of them: a link in their place would lead the sweep out.
  const checkReal = () => {
    for (const dir of [runs, transcripts]) if (realOf(dir) !== dir) throw new Error("the first root's runs and cli must be real folders");
  };
  checkReal();
  const listed = await readdir(runs).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  /** What is at a run key's place: a file there is nobody's run folder. A link is, and goes as itself. */
  const at = (runKey: string) => {
    const entry = lstatSync(join(runs, runKey), { throwIfNoEntry: false });
    return !entry ? "nothing" : entry.isDirectory() || entry.isSymbolicLink() ? "folder" : "file";
  };
  // The keys on record too: a start that failed left its transcripts' folder, not its run folder.
  const keys = [...new Set([...listed, ...lastUse.keys()])].filter((key) => RUN_KEY.test(key) && at(key) !== "file");
  lastUse.touch(
    keys.filter((key) => o.inUse(key) || lastUse.of(key) === undefined),
    now,
  );
  const old = (key: string) => now - lastUse.of(key)! > days * DAY_MS;

  let folders = 0;
  let bytes = 0;
  let failed = 0;
  const gone: string[] = [];
  for (const key of keys.filter(old)) {
    const there = at(key) === "folder";
    const paths = [join(runs, key), join(transcripts, key)];
    const size = (await sizeOf(paths[0]!)) + (await sizeOf(paths[1]!));
    if (o.keepDays) {
      // A session took it up meanwhile: its start is a use.
      if (!old(key)) continue;
      try {
        await o.removing(key, async () => {
          for (const path of paths) {
            checkReal();
            await unlock(path);
            await rm(path, { recursive: true, force: true });
          }
        });
      } catch {
        failed += 1;
        continue;
      }
      gone.push(key);
    }
    if (!there) continue;
    folders += 1;
    bytes += size;
  }
  lastUse.forget(gone);

  const what = counted(folders, "run folder");
  if (!o.keepDays) {
    if (folders > 0 && lastUse.tell(now))
      console.log(
        `Cleanup is off: ${what} (${sized(bytes)}) ${folders === 1 ? "was" : "were"} last used more than ${days} days ago. Set keepRunsDays in config.json to remove them (0 keeps everything).`,
      );
    return;
  }
  if (folders > 0) console.log(`Cleanup: removed ${what} unused for ${counted(days, "day")} (${sized(bytes)}).`);
  if (failed > 0) console.error(`Cleanup: couldn't remove everything of ${counted(failed, "run folder")}, trying again at the next sweep.`);
}
