import type { RunnerDrainingMessage } from "@dispand/runner-protocol";
import type { Connection } from "./connection.ts";
import type { Sessions } from "./sessions.ts";
import { shutdown } from "./shutdown.ts";

/** How long a draining runner lets its turns run before it holds them. */
export const DRAIN_MS = 5 * 60_000;
/** How long, past that, a turn's calls in flight may still finish before it is held anyway and aborted, their outcome then unknown. */
export const HOLD_MS = 2 * 60_000;
/** How long, past that, an aborted session's teardown (its worker's removal) may hold the stop: then the runner stops all the same. */
const TEARDOWN_MS = 30_000;
/** A report unchanged is sent again this often: a connection made since gets it, and its countdown stays right. */
const RESEND_MS = 15_000;
const TICK_MS = 100;

type DrainState = RunnerDrainingMessage["sessions"][number]["state"];

/** A session as a drain sees it (`Sessions.drainView`). */
export type DrainSession = { id: string; starting: boolean; turn: boolean; calls: number };

/** What a drain acts on: `Sessions`. */
export type Drainable = {
  refuseStarts(): void;
  drainView(): DrainSession[];
  holdForDrain(id: string): void;
  abortForDrain(id: string): void;
};

export type Drain = {
  /** Settles once no session is left (each ended, held and ended, or aborted), or once their teardown took too long. */
  done: Promise<void>;
  /** A person stopped waiting (`runner.hold`): every turn is held as soon as its calls in flight have finished. */
  holdNow(): void;
};

/**
 * Drains the runner before it stops: no start goes live from now on, and a session with no turn running is ended at once
 * (Dispand resumes it after the restart). A running turn goes on until `drainMs`; then, once its calls in flight have
 * finished, it is held (a hold interrupts the CLI, so never while a call runs) and its session ended once the cut turn has.
 * Past `holdMs` more, a turn still running is held and aborted all the same, and past `teardownMs` more the drain settles
 * whatever is still tearing down. With nothing running it settles at once.
 * `report` gets the state at the start, at each change and every `RESEND_MS`, last with no session.
 */
export function drain(
  sessions: Drainable,
  report: (msg: RunnerDrainingMessage) => void,
  options: { drainMs?: number; holdMs?: number; teardownMs?: number; tickMs?: number } = {},
): Drain {
  const { drainMs = DRAIN_MS, holdMs = HOLD_MS, teardownMs = TEARDOWN_MS, tickMs = TICK_MS } = options;
  let holdAt = Date.now() + drainMs;
  const held = new Set<string>();
  const aborted = new Set<string>();
  let last = "";
  let sentAt = 0;
  sessions.refuseStarts();
  let settle!: () => void;
  const done = new Promise<void>((resolve) => (settle = resolve));
  let timer: NodeJS.Timeout | undefined;
  let finished = false;
  const end = (id: string) => {
    aborted.add(id);
    sessions.abortForDrain(id);
  };

  /** What the drain does to a session now, and its state if it still waits for it. */
  const step = (s: DrainSession, holding: boolean, late: boolean): DrainState | undefined => {
    // Refused, a start halts by itself and launches nothing; an aborted session is tearing down.
    if (s.starting || aborted.has(s.id)) return undefined;
    // Between turns with no call in flight (a subagent's may outlive its turn), or its held turn cut: ended here, resumed after the restart.
    if (!s.turn && s.calls === 0) return void end(s.id);
    if (holding && !held.has(s.id) && (s.calls === 0 || late)) {
      held.add(s.id);
      sessions.holdForDrain(s.id);
    }
    if (late && held.has(s.id)) return void end(s.id);
    if (s.calls > 0) return "calling";
    return held.has(s.id) ? "holding" : "turn";
  };

  const tick = () => {
    const now = Date.now();
    const holding = now >= holdAt;
    const late = now >= holdAt + holdMs;
    const left = sessions.drainView().flatMap((s) => {
      const state = step(s, holding, late);
      return state ? [{ id: s.id, state }] : [];
    });
    const gone = sessions.drainView().length === 0 || now >= holdAt + holdMs + teardownMs;
    // Each change of who is left or how, and the same again now and then.
    const sessionsLeft = gone ? [] : left;
    const shape = JSON.stringify([holding, sessionsLeft]);
    if (shape !== last || now - sentAt >= RESEND_MS) {
      report({ type: "runner.draining", leftMs: Math.max(0, holdAt - now), sessions: sessionsLeft });
      sentAt = now;
    }
    last = shape;
    if (gone) {
      finished = true;
      settle();
      return;
    }
    timer = setTimeout(tick, tickMs);
  };
  tick();
  return {
    done,
    holdNow() {
      if (finished) return;
      holdAt = Math.min(holdAt, Date.now());
      clearTimeout(timer);
      tick();
    },
  };
}

/**
 * Stops the runner on SIGINT or SIGTERM. Where the setup gave it the time (`DISPAND_RUNNER_DRAIN=1` beside a stop timeout past
 * `DRAIN_MS + HOLD_MS`), it drains first; then (within 10 s, at once without a drain or at a second signal) live CLIs are aborted
 * without errors, so Dispand resumes them once the runner is back. `started` gets the drain, for `runner.hold`.
 */
export function stopOnSignals(sessions: Sessions, conn: Connection, started: (d: Drain) => void): void {
  let stopping = false;
  let draining = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void shutdown(sessions, conn, 10_000).finally(() => process.exit(0));
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (draining || process.env.DISPAND_RUNNER_DRAIN !== "1") return stop();
      draining = true;
      console.log("dispand-runner: stopping once its sessions end or are held at a safe point (a second signal stops it now)");
      const d = drain(sessions, (msg) => {
        conn.reply(msg);
        const parts = [`${msg.sessions.length} session(s) left`];
        if (msg.sessions.length) parts.push(`(${msg.sessions.map((s) => s.state).join(", ")})`);
        if (msg.leftMs) parts.push(`held in ${Math.ceil(msg.leftMs / 1000)} s`);
        console.log(`dispand-runner: draining, ${parts.join(" ")}`);
      });
      started(d);
      void d.done.then(stop);
    });
  }
}
