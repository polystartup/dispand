import { z } from "zod";
import { id, short } from "./bounds.ts";

/**
 * A host a narrowed session may still reach: a DNS name of letters, digits, hyphens and dots, lower case, never an address
 * (its last label isn't all digits). The runner compares a CONNECT's host with it as written, before any lookup.
 */
export const NarrowHost = z
  .string()
  .max(253)
  .regex(/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/);

/** The hosts of a narrowed session: the package registries the server names. */
export const NarrowHosts = z.array(NarrowHost).min(1).max(50);

/**
 * A Job now holds private code (protocol 65): from this message on, every worker of the session reaches outside only
 * `hosts`, by name, over TLS on port 443; tunnels it already holds to any other host are cut. It never widens again in
 * that session, and the server sends `narrowed` with every later start of the Job. Not numbered, not acked: the server
 * serves the code only once `session.narrowed` says it holds.
 */
export const SessionNarrowMessage = z.object({ type: z.literal("session.narrow"), requestId: id().min(1), sessionId: id(), hosts: NarrowHosts });
export type SessionNarrowMessage = z.infer<typeof SessionNarrowMessage>;

/** The reply to `session.narrow`: every worker of the session is narrowed, or why not (in English, for the agent). */
export const SessionNarrowedMessage = z.object({ type: z.literal("session.narrowed"), requestId: id().min(1), error: short().optional() });
export type SessionNarrowedMessage = z.infer<typeof SessionNarrowedMessage>;
