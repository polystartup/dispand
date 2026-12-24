// The cleanup of run folders nobody used for `keepRunsDays` days (docs/security/sessions.md): what the sweep may
// remove, and when. Its lines say counts and bytes only, never a path or a run key.
import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { realOf } from "./boundary.ts";
import { writeDurable } from "./durable.ts";
import { unlock } from "./skills.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;
/** The age an off cleanup counts from. */
const DEFAULT_KEEP_RUNS_DAYS = 90;

/** A run key as the protocol has it: one path segment, never `.` or `..`. */
const RUN_KEY = /^[A-Za-z0-9_-]+$/;

const Kept = z.object({
  runs: z.record(z.string(), z.number()),
  /** Run keys in use, or whose last use isn't known. */
  open: z.array(z.string()).optional(),
  /** The newest time this runner's clock showed. */
  newest: z.number().optional(),
  told: z.string().optional(),
});

/** When the newest of the runner's own files in `dir`, which no agent can write, was last written. */
function newestFile(dir: string): number {
  let newest = 0;
  try {
    for (const name of readdirSync(dir)) {
      const entry = lstatSync(join(dir, name), { throwIfNoEntry: false });
      if (entry?.isFile()) newest = Math.max(newest, Math.floor(entry.mtimeMs));
    }
  } catch {
    // No state yet: nothing says the clock is behind.
  }
  return newest;
}

/**
 * When each run key was last used, in the runner's state: a folder's age is counted from here, never from file dates.
 * A date counts only when written with no session in the folder and a clock not behind the newest time on record. Any other
 * last use is unknown (`of`), and an unknown one is never old: the next sweep whose clock is right dates it.
 */
export class LastUse {
  private readonly path: string;
  private readonly runs: Map<string, number>;
  /** The keys marked in use or undated. The date before stays in `runs`, and doesn't count. */
  private readonly open: Set<string>;
  private newest: number;
  /** The day (UTC) an off cleanup last said what it would remove. */
  private told: string | undefined;

  constructor(path: string) {
    this.path = path;
    let kept: z.infer<typeof Kept> = { runs: {} };
    try {
      kept = Kept.parse(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      // None yet, or unreadable: no last use is known, and nothing is removed for a whole period.
    }
    this.runs = new Map(Object.entries(kept.runs));
    this.open = new Set(kept.open);
    this.newest = kept.newest ?? Math.max(newestFile(dirname(path)), newestFile(join(dirname(path), "usage")));
    for (const at of this.runs.values()) this.newest = Math.max(this.newest, at);
    this.told = kept.told;
  }

  keys(): string[] {
    return [...new Set([...this.runs.keys(), ...this.open])];
  }

  /** The time of a key's last use, or undefined when it isn't known. */
  of(runKey: string): number | undefined {
    return this.open.has(runKey) ? undefined : this.runs.get(runKey);
  }

  /** Marks a key in use from now on. Whether that was saved: a start is refused when it wasn't (`Sessions.start`), as a restart would read the date before it. */
  use(runKey: string): boolean {
    this.open.add(runKey);
    this.newest = Math.max(this.newest, Date.now());
    return this.save();
  }

  /** Dates keys no session uses, or leaves them unknown while the clock is behind. Whether that was saved. */
  date(runKeys: string[], now = Date.now()): boolean {
    for (const key of runKeys) {
      if (now < this.newest) this.open.add(key);
      else {
        this.runs.set(key, now);
        this.open.delete(key);
      }
    }
    this.newest = Math.max(this.newest, now);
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
      writeDurable(this.path, JSON.stringify({ runs: Object.fromEntries(this.runs), open: [...this.open], newest: this.newest, told: this.told }), 0o600);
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
 * (`<root>/cli/<run key>`). One a live session uses stays, and one whose last use isn't known is dated now (`LastUse.date`). With
 * `keepDays` 0, it only says what it would remove. It removes nothing either as the runner starts (`atStart`), nor when the dates
 * can't be saved. `removing` wraps each removal with that of the key's other records. Returns the bytes `runs` holds after it.
 */
export async function sweepRuns(o: {
  root: string;
  keepDays: number;
  atStart: boolean;
  lastUse: LastUse;
  inUse: (runKey: string) => boolean;
  removing: (runKey: string, remove: () => Promise<void>) => Promise<void>;
  now: number;
}): Promise<number> {
  const { lastUse, now } = o;
  const days = o.keepDays || DEFAULT_KEEP_RUNS_DAYS;
  const root = o.root;
  const [runs, transcripts] = [join(root, "runs"), join(root, "cli")];
  // Every entry removed is then directly under one of them: a link in place of the root (as it resolved at start), or of them, would lead the sweep out.
  const checkReal = () => {
    for (const dir of [root, runs, transcripts])
      if (realOf(dir) !== dir) throw new Error("the first root, its runs and cli must be the real folders they were at start");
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
  const saved = lastUse.date(
    keys.filter((key) => !o.inUse(key) && lastUse.of(key) === undefined),
    now,
  );
  if (o.keepDays && (o.atStart || !saved)) return sizeOf(runs);
  const old = (key: string) => {
    const used = lastUse.of(key);
    return used !== undefined && !o.inUse(key) && now - used > days * DAY_MS;
  };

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
  // Not one a session took up since: its mark stays.
  lastUse.forget(gone.filter(old));
  const runsBytes = await sizeOf(runs);

  const what = counted(folders, "run folder");
  if (!o.keepDays) {
    if (folders > 0 && lastUse.tell(now))
      console.log(
        `Cleanup is off: ${what} (${sized(bytes)}) ${folders === 1 ? "was" : "were"} last used more than ${days} days ago. Set keepRunsDays in config.json to remove them (0 keeps everything).`,
      );
    return runsBytes;
  }
  if (folders > 0) console.log(`Cleanup: removed ${what} unused for ${counted(days, "day")} (${sized(bytes)}).`);
  if (failed > 0) console.error(`Cleanup: couldn't remove everything of ${counted(failed, "run folder")}, trying again at the next sweep.`);
  return runsBytes;
}
