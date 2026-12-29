import { type Advertised, readAdvertisement } from "./receive.ts";

// What the gateway reads of a host itself, with a tool's credential: its branches as a fetch's discovery lists them.

/** The host's branches and default branch now, read with the tool's credential (a fetch's discovery, v0). */
export async function hostTips(remote: string, authorization: string, signal: AbortSignal): Promise<Advertised | "refused" | "failed"> {
  try {
    // To the host's own address (`HOSTS`), with a path of the gateway's checked names: a Semgrep SSRF false positive.
    // nosemgrep
    const answer = await fetch(`${remote}/info/refs?service=git-upload-pack`, {
      headers: { authorization, "user-agent": "git/dispand" },
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (answer.status === 401 || answer.status === 403 || answer.status === 404) {
      await answer.body?.cancel();
      return "refused";
    }
    const body = answer.status === 200 ? await readAtMost(answer, 16 * 1024 * 1024) : null;
    if (!body) {
      await answer.body?.cancel().catch(() => undefined);
      return "failed";
    }
    return readAdvertisement(body) ?? "failed";
  } catch {
    return "failed";
  }
}

/** The body whole, or null past `max` bytes; throws once `signal` aborts, the body cancelled. */
export async function readAtMost(message: Request | Response, max: number, signal?: AbortSignal): Promise<Uint8Array | null> {
  if (!message.body) return new Uint8Array();
  const reader = (message.body as ReadableStream<Uint8Array>).getReader();
  // Cancelled, a pending read ends at once: a body that stalls doesn't hold its reader.
  const stop = () => void reader.cancel().catch(() => undefined);
  signal?.addEventListener("abort", stop, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > max) {
        stop();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    if (signal?.aborted) stop();
  }
}

/**
 * Whether GitHub says the repository is public, read with the tool's token through its REST API: anything but a plain
 * yes (private, internal, refused, unreachable, unreadable) is false, so a Job holding its code is narrowed.
 */
export async function isPublicRepository(api: string, token: string, repo: { owner: string; name: string }, signal: AbortSignal): Promise<boolean> {
  try {
    // To GitHub's own API (or a test's), with the repository's checked names: a Semgrep SSRF false positive.
    // nosemgrep
    const answer = await fetch(`${api}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "dispand" },
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    const body = answer.status === 200 ? ((await answer.json().catch(() => null)) as { private?: unknown; visibility?: unknown } | null) : null;
    if (!body) await answer.body?.cancel().catch(() => undefined);
    return body?.private === false && body.visibility === "public";
  } catch {
    return false;
  }
}
