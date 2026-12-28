import { z } from "zod";
import { id } from "./bounds.ts";

/** The first version whose runners drain (`runner.draining`, `runner.hold`): the server sends `runner.hold` only to one. */
export const DRAIN_PROTOCOL = 63;

/** A session a draining runner still waits for: its turn running, held (cut once no call is in flight), or held with calls still in flight. */
export const DRAIN_STATES = ["turn", "holding", "calling"] as const;

/**
 * A runner stopping takes no new session and lets its turns end (protocol 63): sent as it starts and at each change, until it
 * stops with none left. `leftMs`: how long its turns may still run before they are held, 0 once they are. Session ids and
 * states only. Not acked.
 */
export const RunnerDrainingMessage = z.object({
  type: z.literal("runner.draining"),
  leftMs: z.int().min(0).max(86_400_000),
  sessions: z.array(z.object({ id: id(), state: z.enum(DRAIN_STATES) })).max(1000),
});
export type RunnerDrainingMessage = z.infer<typeof RunnerDrainingMessage>;

/** A person stops waiting for a draining runner: its turns are held now, each cut once no call is in flight. A runner not draining ignores it. */
export const RunnerHoldMessage = z.object({ type: z.literal("runner.hold") });
