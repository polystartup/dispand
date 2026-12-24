import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { parseRunnerMessage, type RunnerToServer, SESSION_ALREADY_RUNNING, SESSION_NOT_RUNNING } from "@dispand/runner-protocol";
import { writeAll, writeDurable } from "./durable.ts";

type Event = Extract<RunnerToServer, { type: "event" }>;

/** Events whose loss would leave the server with a wrong picture: written to disk before going on. */
const DURABLE = new Set(["result", "error", "outputs-accepted", "question", "turn-end", "cli-session"]);
/** Text deltas reach the disk at most this late. */
const SYNC_MS = 1000;
/** After a failed write (a full disk), the file is written again this often until it works. */
export const RETRY_MS = 5000;
/** Below this, the file isn't rewritten however much of it is dead. */
const MIN_COMPACT_BYTES = 16 * 1024;

/**
 * The unacked events, kept on disk so a restarted runner sends them again: an append-only JSONL
 * file (mode 0600) of event messages and acks. A later line for the same seq replaces the
 * earlier one (a coalesced delta), an ack line drops every seq up to it. One rule keeps it
 * clean and small: it is rewritten from the pending events alone (temp file, fsync, rename) when
 * it is loaded, which drops a torn tail before anything is appended after it, and whenever it
 * grows past twice their size. A write that fails throws nothing: the events stay in memory
 * (`failing`), and the file as it was, until a rewrite from them works.
 */
export class BacklogFile {
  private readonly path: string;
  /** The events not acked yet, as the connection holds them: their serialized bytes, and the lines themselves. */
  private readonly pending: { bytes(): number; raws(): string[] };
  private fd: number;
  private size = 0;
  private syncTimer: NodeJS.Timeout | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  /** The last write failed: the file lacks what came since. */
  failing = false;
  private closed = false;
  /** What reached the file since it was opened: appended lines and rewrites, their bytes, and fsyncs. */
  readonly stats = { appends: 0, bytes: 0, fsyncs: 0 };

  constructor(path: string, pending: { bytes(): number; raws(): string[] }) {
    this.path = path;
    this.pending = pending;
    this.fd = openSync(path, "a", 0o600);
  }

  /** The unacked events in the file, oldest first, then the file rewritten with only them (kept as it is if that fails). Unreadable lines are dropped and logged. */
  load(): Event[] {
    const events = new Map<number, Event>();
    let lastAck = 0;
    let bad = 0;
    for (const line of readFileSync(this.path, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const record = JSON.parse(line) as { type?: string; seq?: unknown };
        if (record.type === "ack" && Number.isSafeInteger(record.seq)) lastAck = Math.max(lastAck, record.seq as number);
        else {
          const msg = parseRunnerMessage(line);
          if (msg.type !== "event") throw new Error("not an event");
          // Written before protocol 34, which names these two by kind: the server no longer reads their words.
          const { event } = msg;
          const named =
            event.type === "error" && !event.kind ? [SESSION_NOT_RUNNING, SESSION_ALREADY_RUNNING].find((e) => e.message === event.message) : undefined;
          events.set(msg.seq, named ? { ...msg, event: named } : msg);
        }
      } catch {
        bad++;
      }
    }
    if (bad > 0) console.error(`dispand-runner: dropped ${bad} unreadable line(s) of ${this.path}`);
    const unacked = [...events.values()].filter((e) => e.seq > lastAck).sort((a, b) => a.seq - b.seq);
    this.attempt(() => this.rewrite(unacked.map((e) => JSON.stringify(e))));
    return unacked;
  }

  /** Appends an event message (new, or replacing the line of its seq); durable kinds are synced before returning. */
  write(raw: string, kind: string): void {
    if (this.closed) return;
    this.attempt(() => {
      this.append(`${raw}\n`);
      if (this.compacted()) return;
      if (DURABLE.has(kind)) this.sync();
      else this.syncTimer ??= setTimeout(() => this.attempt(() => this.sync()), SYNC_MS).unref();
    });
  }

  /** Records an ack of every seq up to `seq`. */
  ack(seq: number): void {
    if (this.closed) return;
    this.attempt(() => {
      this.append(`${JSON.stringify({ type: "ack", seq })}\n`);
      this.compacted();
    });
  }

  close(): void {
    if (this.closed) return;
    if (this.failing) this.retry();
    else this.attempt(() => this.sync());
    clearTimeout(this.syncTimer);
    clearTimeout(this.retryTimer);
    closeSync(this.fd);
    this.closed = true;
  }

  /** Runs `write`, unless the file waits for its rewrite: that one takes every event from memory, acks included. */
  private attempt(write: () => void) {
    if (this.failing) return;
    try {
      write();
    } catch (err) {
      this.failing = true;
      console.error(`dispand-runner: can't write ${this.path}, its events are kept in memory and no session starts meanwhile: ${(err as Error).message}`);
      this.retryTimer = setTimeout(() => this.retry(), RETRY_MS).unref();
    }
  }

  private retry() {
    try {
      this.rewrite(this.pending.raws());
      this.failing = false;
      console.error(`dispand-runner: ${this.path} is written again`);
    } catch {
      this.retryTimer = setTimeout(() => this.retry(), RETRY_MS).unref();
    }
  }

  private append(text: string) {
    writeAll((f, b, o, l) => writeSync(f, b, o, l), this.fd, text);
    this.size += Buffer.byteLength(text);
    this.stats.appends++;
    this.stats.bytes += Buffer.byteLength(text);
  }

  /** Rewrites the file from the pending events once it is over twice their size; true if it did. */
  private compacted(): boolean {
    if (this.size <= Math.max(2 * this.pending.bytes(), MIN_COMPACT_BYTES)) return false;
    this.rewrite(this.pending.raws());
    return true;
  }

  /** Replaces the file with `raws`, atomically and synced. */
  private rewrite(raws: string[]) {
    const text = raws.map((raw) => `${raw}\n`).join("");
    writeDurable(this.path, text);
    this.stats.bytes += Buffer.byteLength(text);
    this.stats.fsyncs += 2;
    const fd = openSync(this.path, "a", 0o600);
    closeSync(this.fd);
    this.fd = fd;
    this.size = Buffer.byteLength(text);
    clearTimeout(this.syncTimer);
    this.syncTimer = undefined;
  }

  private sync() {
    clearTimeout(this.syncTimer);
    this.syncTimer = undefined;
    if (this.closed) return;
    fsyncSync(this.fd);
    this.stats.fsyncs++;
  }
}
