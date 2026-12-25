import { collectPairing, PairingRefused, requestPairing, runnerImage, type Db } from "@dispand/domain";
import { storable } from "@dispand/runner-protocol";
import { z } from "zod";

/** A request is a few hundred bytes: anything past this is refused unread. */
export const MAX_PAIR_BODY_BYTES = 2048;

// What PostgreSQL can store (no NUL, no lone surrogate): else the insert fails instead of a 400.
const Text = z.string().trim().min(1).max(100).refine(storable);
// The runner's own secret: 32 random bytes, base64url.
const Secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const Request_ = z.object({ secret: Secret, machine: z.object({ name: Text, os: Text, arch: Text, version: Text }) });
const Collect = z.object({ secret: Secret });

/** Reads at most `max` bytes of the body (chunked or not), as text, or null once it has more. */
async function readLimited(request: Request, max: number): Promise<string | null> {
  const bytes = await readLimitedBytes(request, max);
  return bytes && new TextDecoder().decode(bytes);
}

/** Thrown by `readLimitedBytes` when the body hasn't all come by its deadline. */
export class LateBody extends Error {}

/** Reads at most `max` bytes of the body (chunked or not), as sent, or null once it has more; with `ms`, throws `LateBody` once that has passed. */
export async function readLimitedBytes(request: Request, max: number, ms?: number): Promise<Buffer | null> {
  if (Number(request.headers.get("content-length") ?? 0) > max) return null;
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  let late = false;
  // Cancelling ends the pending read as done (`late` tells that end from the body's own) and, on a real request, closes its socket.
  const timer = ms === undefined ? undefined : setTimeout(() => ((late = true), void reader.cancel().catch(() => {})), ms);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      size += read.value.byteLength;
      if (size > max) {
        await reader.cancel();
        return null;
      }
      chunks.push(read.value);
    }
  } finally {
    clearTimeout(timer);
  }
  if (late) throw new LateBody();
  return Buffer.concat(chunks);
}

/** The body parsed by `schema`, or the response that refuses it. */
async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T | Response> {
  const text = await readLimited(request, MAX_PAIR_BODY_BYTES);
  if (text === null) return Response.json({ error: "Body too large" }, { status: 413 });
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Answered as a bad body below.
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return parsed.data;
  // A runner from before browser approval sends `{ code }`: it must be updated, not told its code is wrong.
  if (json && typeof json === "object" && "code" in json)
    return Response.json({ error: "This Dispand approves runners in the browser: update the runner image, then pair again" }, { status: 426 });
  return Response.json({ error: "Bad request" }, { status: 400 });
}

const noStore = { "cache-control": "no-store" };

/**
 * `POST /runner/pair` with `{ secret, machine }`: a machine asks to be paired. Public on purpose:
 * the runner has no token yet. Answers the short code and the page that approves it; the secret,
 * which the machine never shows, alone collects the result (`handleCollect`).
 */
export async function handlePair(request: Request, db: Db, server: string): Promise<Response> {
  const input = await body(request, Request_);
  if (input instanceof Response) return input;
  // The address the reverse proxy saw, the only client address this app reads.
  const address = request.headers.get("x-real-ip")?.slice(0, 64) ?? null;
  try {
    const { code, expiresAt } = await requestPairing(db, input.secret, input.machine, address);
    const url = new URL("/pair", server);
    url.searchParams.set("code", code);
    return Response.json({ code, url: url.href, expiresAt }, { status: 201, headers: noStore });
  } catch (err) {
    if (err instanceof PairingRefused) return Response.json({ error: "Too many pending requests, try again later" }, { status: 429 });
    throw err;
  }
}

/**
 * `POST /runner/pair-collect` with `{ secret }`: 202 while the request waits for a manager, 403 once
 * refused, 200 once approved, with the runner's id and token, the runner image built from this
 * server's commit, and any enrollment challenge. Unknown, expired and already collected get the same 401.
 */
export async function handleCollect(request: Request, db: Db, commit: string | undefined): Promise<Response> {
  const input = await body(request, Collect);
  if (input instanceof Response) return input;
  try {
    const result = await collectPairing(db, input.secret);
    if (result.status === "pending") return Response.json({ status: "pending" }, { status: 202, headers: noStore });
    if (result.status === "refused") return Response.json({ error: "The pairing was refused" }, { status: 403, headers: noStore });
    const { status: _, ...paired } = result;
    return Response.json({ ...paired, image: runnerImage(commit) }, { headers: noStore });
  } catch (err) {
    if (err instanceof PairingRefused) return Response.json({ error: "Unknown or expired pairing request" }, { status: 401 });
    throw err;
  }
}
