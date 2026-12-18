import { useCallback, useSyncExternalStore } from "react";
import { api } from "./api.ts";
import { afterStream, applyRunEvent, runOver, type RunSnapshot } from "./run-state.ts";

/**
 * At most this many `runs.stream` connections at once. Browsers allow six HTTP/1.1 connections
 * per host: the shell's `questions.stream` takes one, and the rest must stay free for requests.
 * Runs past the cap are polled (`runs.get`) until a stream frees up.
 */
export const MAX_RUN_STREAMS = 3;
export const POLL_MS = 3000;
/** A stream that sends nothing this long is held back on the way (a buffering proxy): the run is polled instead. */
export const STREAM_WAIT_MS = 5000;
/** A poll that gets no answer this long counts as lost (the same proxy may hold it): the page says it is reconnecting. */
export const READ_WAIT_MS = 5000;

/**
 * A run as its watch knows it. `syncedAt`: when the server last sent it (a snapshot, an event or a
 * read), null before; while `interrupted`, nothing newer has come since. `unavailable`: the server
 * refused the run to this reader (gone, never there, or not theirs to read: one answer for all), so
 * nothing of it is kept and the watch has ended.
 */
type WatchedRun = { state: RunSnapshot | null; interrupted: boolean; syncedAt: number | null; unavailable: boolean };
const initial: WatchedRun = { state: null, interrupted: false, syncedAt: null, unavailable: false };
/**
 * `foreground`: how many of its subscribers show the run itself, not a reference to it
 * (`useRunWatch`). `connection`: its stream while one is open.
 */
type Entry = { value: WatchedRun; listeners: Set<() => void>; stop: AbortController; foreground: number; connection?: AbortController };

function publish(entry: Entry, value: WatchedRun) {
  const now = entry.value;
  // A refusal is final: an event or a read already on its way changes nothing after it.
  if (now.unavailable) return;
  if (now.state === value.state && now.interrupted === value.interrupted && now.syncedAt === value.syncedAt && now.unavailable === value.unavailable) return;
  entry.value = value;
  for (const listener of entry.listeners) listener();
}
/** The run as the server sent it just now. */
const received = (entry: Entry, state: RunSnapshot | null, interrupted = false) =>
  publish(entry, { state, interrupted, syncedAt: Date.now(), unavailable: false });
/** Nothing comes through: the last state stays, as of when it came. */
const lost = (entry: Entry) => publish(entry, { ...entry.value, interrupted: true });
/** `runs.get` and `runs.stream` answer NOT_FOUND to a reader who may not read the run, whatever the reason. */
export const refused = (err: unknown) => (err as { code?: unknown } | null)?.code === "NOT_FOUND";
/** Asked again while the page is open, a failed read included, until the read is refused. */
export const untilRefused = (q: { state: { error: unknown } }) => (refused(q.state.error) ? false : POLL_MS);
/** Whichever read learns the run is refused: nothing of it stays, and the watch ends. */
function refuse(entry: Entry) {
  publish(entry, { ...initial, unavailable: true });
  entry.stop.abort();
}
/** A stream given up for the conversation's sake (`useRunWatch`): the watch goes on by polling at once. */
const YIELD = "yield";

/** One watch per run, shared by every widget showing it. */
const entries = new Map<string, Entry>();
let streaming = 0;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

async function watch(runId: string, entry: Entry) {
  const { signal } = entry.stop;
  // Once a stream was held back, this run is polled: the next one would be held back too.
  let held = false;
  for (let attempt = 0; !signal.aborted; attempt++) {
    // A watch with nothing in the foreground leaves the last stream to one that has.
    if (!held && !runOver(entry.value.state) && streaming < (entry.foreground > 0 ? MAX_RUN_STREAMS : MAX_RUN_STREAMS - 1)) {
      streaming++;
      // The stream's first event, its snapshot, comes at once from the server.
      const connection = (entry.connection = new AbortController());
      const stop = () => connection.abort();
      signal.addEventListener("abort", stop, { once: true });
      let heard = false;
      const timer = setTimeout(() => {
        if (heard) return;
        held = true;
        connection.abort();
      }, STREAM_WAIT_MS);
      try {
        for await (const event of await api.runs.stream({ runId }, { signal: connection.signal })) {
          heard = true;
          received(entry, applyRunEvent(entry.value.state, event));
          // Whether an answer waiting for consent is the reader's to give comes only from a read.
          if (event.type === "question" && event.question.consent === "awaiting") void readConsent(runId, entry).catch((err) => refused(err) && refuse(entry));
          // Something came through: the next end of the stream starts the backoff over.
          attempt = -1;
          // A final run lets the connection go; resumable Job chats keep listening.
          if (runOver(entry.value.state)) break;
        }
      } catch (err) {
        if (refused(err)) return refuse(entry);
        // Offline or the server restarted: decided below like a clean close.
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        streaming--;
        entry.connection = undefined;
      }
      if (signal.aborted) return;
      // Held back or given up for polling: the next pass reads, and only a failed read says nothing comes through.
      if (connection.signal.reason === YIELD || held) continue;
      const next = afterStream(entry.value.state, Math.max(attempt, 0));
      // The terminal event can precede other changes in its commit. Fetch the final snapshot
      // on the next pass, and keep polling if that read fails.
      if (next.stop) continue;
      lost(entry);
      await sleep(next.delayMs, signal);
    } else {
      const read = new AbortController();
      const stop = () => read.abort();
      signal.addEventListener("abort", stop, { once: true });
      const timer = setTimeout(stop, READ_WAIT_MS);
      try {
        received(entry, await api.runs.get({ runId }, { signal: read.signal }));
        attempt = -1;
        if (runOver(entry.value.state)) return;
      } catch (err) {
        if (signal.aborted) return;
        if (refused(err)) return refuse(entry);
        lost(entry);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      }
      await sleep(POLL_MS, signal);
    }
  }
}

/** Refresh a stale action without overwriting an event received while the read was in flight. */
export async function refreshRun(runId: string): Promise<void> {
  const entry = entries.get(runId);
  if (!entry) return;
  const before = entry.value.state;
  const state = await api.runs.get({ runId }, { signal: entry.stop.signal }).catch((err: unknown) => {
    if (refused(err) && entries.get(runId) === entry) refuse(entry);
    throw err;
  });
  if (entries.get(runId) !== entry || entry.value.state !== before) return;
  received(entry, state, entry.value.interrupted);
}

/**
 * Reads which answers awaiting consent are the reader's to give (only a read says, events don't) and
 * marks them on the state as it is now, whatever events came meanwhile: nothing else is overwritten.
 */
async function readConsent(runId: string, entry: Entry): Promise<void> {
  const read = (await api.runs.get({ runId }, { signal: entry.stop.signal })) as RunSnapshot;
  const mine = new Set(read.questions.filter((q) => q.yoursToConsent).map((q) => q.id));
  const state = entry.value.state;
  if (!state || mine.size === 0) return;
  const questions = state.questions.map((q) => (mine.has(q.id) && q.consent === "awaiting" && !q.recovery ? { ...q, yoursToConsent: true } : q));
  publish(entry, { ...entry.value, state: { ...state, questions } });
}

/**
 * One shared snapshot and delivery status for all consumers watching this run. `background`: the
 * consumer refers to the run (a reference in a message) rather than showing it, so its watch never
 * takes the last of the `MAX_RUN_STREAMS` streams: the conversation or page a person works in keeps
 * one, and references past that are polled.
 */
export function useRunWatch(runId: string | null, { background = false }: { background?: boolean } = {}): WatchedRun {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!runId) return () => {};
      const known = entries.get(runId);
      const mine = known ?? { value: initial, listeners: new Set(), stop: new AbortController(), foreground: 0 };
      mine.listeners.add(listener);
      if (!background) mine.foreground++;
      // Started once its first subscriber is counted, so a foreground one may take the last stream.
      if (!known) {
        entries.set(runId, mine);
        void watch(runId, mine);
      }
      return () => {
        mine.listeners.delete(listener);
        // Left to references alone, the run gives the last stream back to the foreground.
        if (!background && --mine.foreground === 0 && streaming >= MAX_RUN_STREAMS) mine.connection?.abort(YIELD);
        if (mine.listeners.size === 0) {
          mine.stop.abort();
          entries.delete(runId);
        }
      };
    },
    [runId, background],
  );
  return useSyncExternalStore(
    subscribe,
    () => (runId && entries.get(runId)?.value) || initial,
    () => initial,
  );
}

/** The run as it is and as it changes, until it is over. Null: none yet. */
export function useRun(runId: string | null): RunSnapshot | null {
  return useRunWatch(runId).state;
}
