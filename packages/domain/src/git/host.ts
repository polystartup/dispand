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

/** The body whole, or null past `max` bytes. */
export async function readAtMost(message: Request | Response, max: number): Promise<Uint8Array | null> {
  if (!message.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of message.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
