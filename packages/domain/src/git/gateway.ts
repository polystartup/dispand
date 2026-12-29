import { and, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { inScope, type Scope } from "../db/scope.ts";
import { jobRepositories, runs } from "../db/schema.ts";
import { judgeCall, toolingOf } from "../engine/tooling.ts";
import { errorKind, logError } from "../log.ts";
import { jobOfRequest } from "../platform/mcp.ts";
import type { PlatformApp } from "../platform/call.ts";
import type { JobIdentity } from "../platform/rights.ts";
import { inJobTrace, inSpan, meter, tracer } from "../telemetry/index.ts";
import { signInFor } from "../tools/sign-in-for.ts";
import { connectionTarget, toolMark } from "../tools/store.ts";
import { organizationRefusal } from "../workspace/gate.ts";
import type { Db } from "../db/client.ts";
import { CHECKOUT_REPOSITORY } from "./actions.ts";
import { repositoryKey } from "./open.ts";

// The Git gateway's read path (`/git/job/<host>/<owner>/<name>.git/…`): a Job's session fetches the repositories it opened
// (`checkout_repository`, `git/open.ts`) and nothing else, with the Job's token. The server adds the credential of the tool that
// opened each, resolved as that tool's call would be (`signInFor`), and talks only to the host's own address, never one taken
// from the request. The bodies stream through, unread, within byte and time limits. Pushing is a later slice: refused here.

const traces = tracer("git");
const counts = meter("git");

export const GIT_LIMITS = {
  /** A fetch's negotiation (`want`s and `have`s): the app refuses a longer one before it gets here (`server.ts`). */
  requestBytes: 16 * 1024 * 1024,
  /** What one request may stream back. */
  responseBytes: 1024 * 1024 * 1024,
  /** What one Job may be streamed from all its repositories. */
  jobBytes: 2 * 1024 * 1024 * 1024,
  /** One request, from its start to its last byte. */
  timeoutMs: 10 * 60 * 1000,
  /** Requests streaming at once, for the whole install. */
  atOnce: 3,
};

/** The hosts a path may name, each with the address its requests go to. */
const HOSTS: Record<string, string> = { "github.com": "https://github.com" };

const PATH = /^\/git\/job\/([a-z0-9.-]+)\/([^/]+)\/([^/]+)\/(info\/refs|git-upload-pack|git-receive-pack)$/;
/** What git sends as `Git-Protocol` (`version=2`), passed on; anything else is dropped. */
const PROTOCOL = /^[a-z0-9=:.,-]{1,100}$/;

let streaming = 0;

type Endpoint = "info/refs" | "git-upload-pack";
type Result = "ok" | "refused" | "not-opened" | "limit" | "busy" | "host-refused" | "host-failed" | "cut";
const count = (result: Result) => counts.counter("dispand.git.requests").add(1, { "dispand.result": result });

/** A pkt-line, as smart HTTP frames its lines. */
const pkt = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;

/**
 * A refusal git prints to the person or agent that ran it: on a discovery, a `remote error:` line (git shows no body of a
 * failed request); on a negotiation, which comes only after a discovery that worked, a status alone.
 */
function refuse(endpoint: Endpoint | null, status: number, text: string): Response {
  if (endpoint !== "info/refs")
    return new Response(`${text}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  return new Response(`${pkt("# service=git-upload-pack\n")}0000${pkt(`ERR ${text}\n`)}`, {
    headers: { "content-type": "application/x-git-upload-pack-advertisement", "cache-control": "no-store" },
  });
}

/** Answers one request to the gateway. `gitHosts`: tests only, a local host in place of a real one; the app never sets it. */
export async function handleGitGateway(request: Request, app: PlatformApp & { gitHosts?: Record<string, string> }): Promise<Response> {
  const url = new URL(request.url);
  const m = PATH.exec(url.pathname);
  const repo = m && repositoryKey(`${m[2]}/${m[3]}`);
  if (!m || !repo || !(m[1]! in HOSTS)) return refuse(null, 404, "Not a repository Dispand serves.");
  const service = url.searchParams.get("service");
  if (m[4] === "git-receive-pack" || service === "git-receive-pack") return refuse(null, 403, "Dispand doesn't take pushes yet.");
  const endpoint = m[4] as Endpoint;
  if (endpoint === "info/refs" && (request.method !== "GET" || service !== "git-upload-pack")) return refuse(null, 403, "Only git's smart protocol is served.");
  if (endpoint === "git-upload-pack" && request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const found = await jobOfRequest(request, app);
  if (found instanceof Response) return found;
  const { job } = found;
  const refused = organizationRefusal(app.db, job.scope.organizationId, "job_call");
  if (refused) return refuse(endpoint, 403, refused.message);
  return inScope(job.scope, () =>
    inJobTrace(job, () =>
      inSpan(traces, "git.fetch", { "dispand.job.id": job.runId, "dispand.git.endpoint": endpoint }, errorKind, async (span) => {
        const answered = await serve(request, app, job, { endpoint, host: m[1]!, repo });
        span.setAttribute("dispand.result", answered.result);
        if (answered.result !== "ok") count(answered.result);
        return answered.response;
      }),
    ),
  );
}

async function serve(
  request: Request,
  app: PlatformApp & { gitHosts?: Record<string, string> },
  job: JobIdentity & { scope: Scope },
  { endpoint, host, repo }: { endpoint: Endpoint; host: string; repo: { owner: string; name: string; key: string } },
): Promise<{ result: Result; response: Response }> {
  const no = (result: Result, status: number, text: string) => ({ result, response: refuse(endpoint, status, text) });
  // Opened since the Job was last steered: a steered session asks again for what it fetches (`docs/security/agents.md`).
  const [opened] = await app.db
    .select({ toolId: jobRepositories.toolId, mark: jobRepositories.mark })
    .from(jobRepositories)
    .innerJoin(runs, eq(runs.id, jobRepositories.runId))
    .where(
      and(
        eq(jobRepositories.runId, job.runId),
        eq(jobRepositories.repository, repo.key),
        or(isNull(runs.steeredAt), gte(jobRepositories.openedAt, runs.steeredAt)),
      ),
    );
  if (!opened) return no("not-opened", 403, `This Job hasn't opened ${repo.owner}/${repo.name}: call checkout_repository first.`);
  const authorization = await credentialOf(app, job, { ...opened, repository: `${repo.owner}/${repo.name}` });
  if (typeof authorization !== "string") return no("refused", 403, authorization.refused);
  if (streaming >= GIT_LIMITS.atOnce) return no("busy", 503, "Dispand is busy fetching for other Jobs: try again in a minute.");
  streaming++;
  let held = true;
  let reserved = 0;
  // In the Job's scope again: a stream ends after the request's own scope has gone.
  const charge = (bytes: number) => inScope(job.scope, () => chargeBytes(app.db, job.runId, repo.key, bytes));
  const release = async () => {
    if (held) streaming--;
    held = false;
    if (reserved) await charge(-reserved);
    reserved = 0;
  };
  try {
    reserved = await reserve(app.db, job.runId, repo.key);
    if (!reserved) {
      await release();
      return no("limit", 403, "This Job has fetched, or is fetching, all it may (2 GiB): Dispand serves it no more now.");
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(GIT_LIMITS.timeoutMs)]);
    const target = `${app.gitHosts?.[host] ?? HOSTS[host]}/${repo.owner}/${repo.name}.git/${endpoint}${endpoint === "info/refs" ? "?service=git-upload-pack" : ""}`;
    const headers = new Headers({ authorization, "user-agent": "git/dispand", accept: request.headers.get("accept") ?? "*/*" });
    const protocol = request.headers.get("git-protocol");
    if (protocol && PROTOCOL.test(protocol)) headers.set("git-protocol", protocol);
    if (endpoint === "git-upload-pack") {
      headers.set("content-type", "application/x-git-upload-pack-request");
      const encoding = request.headers.get("content-encoding");
      if (encoding === "gzip") headers.set("content-encoding", "gzip");
    }
    // To the host's own address (`HOSTS`), with a path of the gateway's checked names: a Semgrep SSRF false positive.
    // nosemgrep
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      redirect: "manual",
      signal,
      ...(endpoint === "git-upload-pack" && request.body ? { body: capped(request.body, GIT_LIMITS.requestBytes), duplex: "half" } : {}),
    });
    if (upstream.status === 401 || upstream.status === 403 || upstream.status === 404) {
      await release();
      await upstream.body?.cancel();
      return no("host-refused", 403, `The tool's account can't read ${repo.owner}/${repo.name} on ${host}.`);
    }
    if (upstream.status !== 200 || !upstream.body) {
      await release();
      await upstream.body?.cancel();
      return no("host-failed", 502, `${host} didn't answer as expected: try again later.`);
    }
    const body = counted(upstream.body, { max: reserved, signal }, async (bytes, cut) => {
      // What it fetched stays charged; the rest of what it reserved goes back.
      reserved -= bytes;
      await release();
      count(cut ? "cut" : "ok");
      counts.counter("dispand.git.bytes").add(bytes, { "dispand.result": cut ? "cut" : "ok" });
    });
    const type = upstream.headers.get("content-type");
    return {
      result: "ok",
      response: new Response(body, { headers: { "content-type": type ?? "application/octet-stream", "cache-control": "no-cache" } }),
    };
  } catch (err) {
    await release();
    if (request.signal.aborted) return no("cut", 499, "The request ended.");
    logError("git fetch failed", err, { ref: job.runId });
    return no("host-failed", 502, `${host} couldn't be reached: try again later.`);
  }
}

/**
 * The credential of the tool that opened the repository, as its call would have it now: one of the Job's agent's tools still,
 * with the action on and no Never when rule refusing the repository, and its sign-in resolved for this Job (`signInFor`), private-account rules included. As Git takes a token: Basic, with
 * `x-access-token` for a name.
 */
async function credentialOf(
  app: PlatformApp,
  job: JobIdentity,
  { toolId, mark, repository }: { toolId: string; mark: string; repository: string },
): Promise<string | { refused: string }> {
  const [run] = await app.db
    .select({ id: runs.id, workspaceId: runs.workspaceId, snapshot: runs.snapshot, remembered: runs.remembered, steeredAt: runs.steeredAt })
    .from(runs)
    .where(and(eq(runs.id, job.runId), eq(runs.agentId, job.agentId), inArray(runs.status, ["running", "waiting"])));
  if (!run) return { refused: "This Job has ended." };
  const tool = (await toolingOf(app.db, run, job.agentId)).httpTools.find((t) => t.id === toolId);
  if (!tool || tool.catalogId !== "github" || !tool.actions.some((a) => a.name === CHECKOUT_REPOSITORY))
    return { refused: "The tool that opened this repository isn't this Job's any more." };
  // A Never when rule set since it was opened refuses its fetches as it would a checkout.
  if (judgeCall(tool, CHECKOUT_REPOSITORY, { repository }).do === "refuse")
    return { refused: `A rule of this tool now refuses ${repository}: Dispand serves it no more to this Job.` };
  const chosen = await signInFor(app.db, tool, { runId: job.runId, agentId: job.agentId });
  if ("refused" in chosen || chosen.asks || chosen.mine) return { refused: "This Job may not use the tool's account." };
  // Checked at each request: another address, key or account since it was opened is one the Job hasn't been given.
  if (toolMark(app.secrets, chosen) !== mark)
    return { refused: "The tool's address or account changed since this Job opened the repository: call checkout_repository again." };
  let token: string | undefined;
  try {
    token = /^Bearer (\S+)$/.exec(connectionTarget(app.db, app.secrets, chosen).headers.authorization ?? "")?.[1];
  } catch {
    token = undefined;
  }
  if (!token) return { refused: "The tool has no token: add one on its page." };
  return `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
}

/** `body`, failing once it passes `max` bytes. */
function capped(body: ReadableStream<Uint8Array>, max: number): ReadableStream<Uint8Array> {
  let size = 0;
  return body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > max) controller.error(new Error("request too large"));
        else controller.enqueue(chunk);
      },
    }),
  );
}

/**
 * `body`, cut once it passes `max` bytes or `signal` aborts, whether or not its reader is reading; `done` is told the bytes it
 * gave and whether it was cut, once, however it ends.
 */
function counted(
  body: ReadableStream<Uint8Array>,
  { max, signal }: { max: number; signal: AbortSignal },
  done: (bytes: number, cut: boolean) => Promise<void>,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let bytes = 0;
  let ended = false;
  const end = (cut: boolean) => {
    if (ended) return;
    ended = true;
    void done(bytes, cut);
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener(
        "abort",
        () => {
          end(true);
          reader.cancel().catch(() => undefined);
          try {
            controller.error(new Error("fetch ended"));
          } catch {
            // Already closed.
          }
        },
        { once: true },
      );
    },
    async pull(controller) {
      try {
        const { done: last, value } = await reader.read();
        if (last) {
          end(false);
          controller.close();
          return;
        }
        if (bytes + value.byteLength > max) {
          end(true);
          await reader.cancel();
          controller.error(new Error("fetch limit"));
          return;
        }
        bytes += value.byteLength;
        controller.enqueue(value);
      } catch (err) {
        end(true);
        controller.error(err);
      }
    },
    async cancel() {
      end(true);
      await reader.cancel();
    },
  });
}

/**
 * Reserves what one request may stream for the Job: at most `responseBytes`, and no more than the Job has left. The Job's row
 * is locked first, so requests at once never spend the same bytes. 0: nothing left. The reservation is charged on `repository`'s
 * row, and what the stream didn't use is given back (`chargeBytes`); a server that stops mid-stream keeps it charged.
 */
async function reserve(db: Db, runId: string, repository: string): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)).for("no key update");
    const [spent] = await tx
      .select({ bytes: sql<string>`coalesce(sum(${jobRepositories.bytes}), 0)` })
      .from(jobRepositories)
      .where(eq(jobRepositories.runId, runId));
    const take = Math.max(0, Math.min(GIT_LIMITS.responseBytes, GIT_LIMITS.jobBytes - Number(spent!.bytes)));
    if (take)
      await tx
        .update(jobRepositories)
        .set({ bytes: sql`${jobRepositories.bytes} + ${take}` })
        .where(and(eq(jobRepositories.runId, runId), eq(jobRepositories.repository, repository)));
    return take;
  });
}

/** Adds `bytes` (negative: gives back) to what `repository`'s row says the Job fetched. */
async function chargeBytes(db: Db, runId: string, repository: string, bytes: number): Promise<void> {
  await db
    .update(jobRepositories)
    .set({ bytes: sql`${jobRepositories.bytes} + ${bytes}` })
    .where(and(eq(jobRepositories.runId, runId), eq(jobRepositories.repository, repository)))
    .catch((err: unknown) => logError("git fetch bytes not counted", err, { ref: runId }));
}
