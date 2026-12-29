import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline, Readable, Transform } from "node:stream";
import { createGunzip } from "node:zlib";
import { and, eq } from "drizzle-orm";
import { stagedPushes as staged } from "../db/schema.ts";
import type { FileStore } from "../data/file-store.ts";
import type { Db } from "../db/client.ts";
import { logError } from "../log.ts";
import { GIT_LIMITS, pkt } from "./gateway.ts";
import { stagedRepository, streamingGit } from "./stage.ts";

// A check of a branch the Job pushed and Dispand keeps for `publish_branch` (`git/push.ts`) reads that staged push, not
// the host's branch, which doesn't have it yet. Only a check's token is served this way (`check-token.ts`): the Job's own
// fetches read the host. The gateway answers it as it would from the host (`serve` in `gateway.ts`: its slot, the Job's
// bytes, its limits), with this answer in place of the host's: a repository the server's own git builds for this request
// alone, as publishing would (the host's commits it builds on, fetched with the tool's credential, and the staged pack),
// its branch at the staged commit, which the server read when it staged it, never one the agent names. It goes once the
// answer ends.

export type StagedPush = typeof staged.$inferSelect;

/** Checks' fetches of staged pushes served at once, for the install: each builds a repository and runs git on the server. */
const SERVING_AT_ONCE = 2;
let serving = 0;

/** The Job's latest staged push of `branch` of `repository` (its key), if there is one. */
export async function stagedFor(db: Db, runId: string, repository: string, branch: string): Promise<StagedPush | undefined> {
  const [row] = await db
    .select()
    .from(staged)
    .where(and(eq(staged.runId, runId), eq(staged.repository, repository), eq(staged.branch, branch)));
  return row;
}

/**
 * What the host would answer for `endpoint`, from the staged push: the host's own status when it doesn't let the tool's account
 * read the repository now, 503 when no git slot is free, 502 when the push can't be built, 499 once the request ended, else git's answer as it is read.
 */
export async function stagedAnswer(
  push: StagedPush,
  o: {
    endpoint: "info/refs" | "git-upload-pack";
    remote: string;
    authorization: string;
    insecure: boolean;
    files: FileStore;
    body?: ReadableStream<Uint8Array> | null;
    gzip: boolean;
    signal: AbortSignal;
  },
): Promise<Response> {
  // Asked of the host at each request: what it no longer lets the tool's account read isn't served from what was staged.
  // To the host's own address (`HOSTS` in `gateway.ts`): a Semgrep SSRF false positive.
  // nosemgrep
  const access = await fetch(`${o.remote}/info/refs?service=git-upload-pack`, {
    headers: { authorization: o.authorization, "user-agent": "git/dispand" },
    redirect: "manual",
    signal: o.signal,
  });
  await access.body?.cancel();
  if (access.status !== 200) return nothing(access.status, o.body);
  // A slot for the build and git's answer both, until git ends: what the server's git does at once stays bounded. Slots of
  // their own, not the pushes' (`inGitSlot`): a check whose runner stalls its fetch blocks no one's push or publication.
  if (serving >= SERVING_AT_ONCE) return nothing(503, o.body);
  serving++;
  let held = true;
  const free = () => {
    if (held) serving--;
    held = false;
  };
  const root = await mkdtemp(join(tmpdir(), "dispand-staged-")).catch((err: unknown) => {
    free();
    throw err;
  });
  // The pack's read, until it settles: one its request gave up on still holds the slot, so given-up reads never pile up.
  let reading: Promise<unknown> = Promise.resolve();
  const gone = () => {
    void reading.then(free);
    // A cleanup that fails leaves a temp folder, never the answer cut.
    void rm(root, { recursive: true, force: true, maxRetries: 3 }).catch((err: unknown) => logError("staged check repository not removed", err));
  };
  let repo: string | { refused: string };
  try {
    const { remote, authorization, insecure, signal } = o;
    repo = await stagedRepository({
      remote,
      authorization,
      insecure,
      signal,
      root,
      branch: {
        branch: push.branch,
        oldSha: push.oldSha,
        base: push.base,
        newSha: push.newSha,
        // Given up once the request ends, which is answered at once; its late answer builds nothing.
        pack: () => {
          const read = o.files.read(push.runId, push.id);
          reading = read.catch(() => undefined);
          return untilAborted(read, o.signal);
        },
      },
    });
  } catch (err) {
    gone();
    if (o.signal.aborted) return nothing(499, o.body);
    throw err;
  }
  if (typeof repo !== "string" || o.signal.aborted) {
    gone();
    return nothing(o.signal.aborted ? 499 : 502, o.body);
  }
  const advertise = o.endpoint === "info/refs";
  const child = streamingGit(root, ["upload-pack", "--stateless-rpc", ...(advertise ? ["--advertise-refs"] : []), repo]);
  let input: Readable | undefined;
  // Git, and what feeds it the request: stopping one stops the other, never leaving the request's reader held.
  const stop = () => {
    input?.destroy();
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    } catch {
      // already gone
    }
  };
  o.signal.addEventListener("abort", stop, { once: true });
  child.once("close", () => {
    o.signal.removeEventListener("abort", stop);
    input?.destroy();
    gone();
  });
  child.on("error", gone);
  if (advertise || !o.body) child.stdin.end();
  else {
    input = Readable.fromWeb(o.body as never);
    // The negotiation's limit holds for what git reads, once inflated, not only for what came on the wire.
    let size = 0;
    const within = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        done(size > GIT_LIMITS.requestBytes ? new Error("request too large") : null, chunk);
      },
    });
    // Any stage failing destroys them all, and git with them.
    pipeline([input, ...(o.gzip ? [createGunzip()] : []), within, child.stdin], (err) => err && stop());
  }
  // Read as the check's clone reads it (`counted` in `gateway.ts`): git waits rather than the server holding its answer.
  const header = Buffer.from(`${pkt("# service=git-upload-pack\n")}0000`);
  const stdout = child.stdout;
  const out = advertise
    ? Readable.from(
        (async function* () {
          yield header;
          yield* stdout;
        })(),
      )
    : stdout;
  out.on("error", stop);
  const type = advertise ? "application/x-git-upload-pack-advertisement" : "application/x-git-upload-pack-result";
  return new Response(Readable.toWeb(out) as ReadableStream<Uint8Array>, { status: 200, headers: { "content-type": type } });
}

/** `work`, or a rejection once `signal` aborts, whichever comes first. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Error("aborted"));
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** An answer with no body, the request's own given up: nothing else reads it once git won't. */
async function nothing(status: number, body: ReadableStream<Uint8Array> | null | undefined): Promise<Response> {
  await body?.cancel().catch(() => undefined);
  return new Response(null, { status });
}
