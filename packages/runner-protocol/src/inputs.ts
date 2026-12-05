/**
 * What the runner takes of a session's numbered inputs (protocol 43): its start, chat messages and
 * answers, numbered by the server in the order it writes them (`InputNumber`). The runner keeps, in
 * memory and only while the session is starting or live, the highest number it took: no session
 * outlives the runner's process, so nothing of this is ever stored.
 *
 * - A start of a session it doesn't hold is taken, whatever its number: the server drops, before it
 *   numbers a new start, the numbers of what the session never took. So is a start of a session it
 *   holds, numbered past what it took.
 * - Any other input of a session it doesn't hold isn't taken: the runner says it doesn't run that session.
 * - At or below what it took: a copy, dropped. The next number: taken. Past it: a gap, which the server
 *   never makes; the runner closes the connection, and the next one's catch-up resends from the
 *   first number it lacks.
 */
export type Taken = "take" | "duplicate" | "gap" | "unheld";

/** The code the runner closes its connection with on a gap. */
export const INPUT_GAP = 4003;

export class ReceivedInputs {
  /** By session: the highest number taken, and how many of its starts are starting or live (each ends once, `end`). */
  private readonly held = new Map<string, { received: number; starts: number }>();

  /** What to do with input `n` of `sessionId`; a taken one counts as received from now on. */
  take(sessionId: string, n: number, start: boolean): Taken {
    const held = this.held.get(sessionId);
    if (held && n <= held.received) return "duplicate";
    if (start) {
      if (held) {
        held.received = n;
        held.starts++;
      } else this.held.set(sessionId, { received: n, starts: 1 });
      return "take";
    }
    if (!held) return "unheld";
    if (n !== held.received + 1) return "gap";
    held.received = n;
    return "take";
  }

  /** One taken start of the session has ended: its session ended, or it never went live. The last one's end forgets what it took. */
  end(sessionId: string): void {
    const held = this.held.get(sessionId);
    if (held && --held.starts <= 0) this.held.delete(sessionId);
  }

  /** Every session starting or live, with what it took: what `hello` lists. */
  listed(): { id: string; received: number }[] {
    return [...this.held].map(([id, { received }]) => ({ id, received }));
  }
}
