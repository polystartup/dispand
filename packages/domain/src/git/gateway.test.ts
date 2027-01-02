import { GIT_RELAY_PROTOCOL } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { and, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { PUSH_LIMITS } from "./stage.ts";
import {
  agentTools,
  agents,
  audit,
  jobNarrowings,
  jobRepositories,
  organizations,
  questions,
  runners,
  runs,
  publishedBranches,
  stagedPushes,
  stepRuns,
  toolEffects,
  toolSignInAgents,
  tools,
  type JobCheckProof,
  type JobProof,
} from "../db/schema.ts";
import { addProof } from "../jobs/proof.ts";
import { seenPrint } from "../agents/tool-ask.ts";
import { toolingOf } from "../engine/tooling.ts";
import { removeRunContent } from "../retention/runs.ts";
import { router } from "../rpc/router.ts";
import { type RunnerHub, RunnerRequestFailed } from "../runners/hub.ts";
import { agentStep } from "../engine/test-support.ts";
import { asCli, launchedStep, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { InstalledTools } from "../tools/executor.ts";
import { signInFor } from "../tools/sign-in-for.ts";
import { signInOwn } from "../tools/test-support-own.ts";
import type { ToolConnector } from "../tools/mcp.ts";
import { jobTokenOf } from "../platform/token.ts";
import { checkTokenOf } from "./check-token.ts";
import { checksTokenOf } from "./credential.ts";
import { CHECKOUT_REPOSITORY, PUBLISH_BRANCH } from "./actions.ts";
import { publishCard } from "./card.ts";
import { pushLanded } from "./look.ts";
import { confirmPublished } from "./published.ts";
import { GIT_LIMITS, handleGitGateway } from "./gateway.ts";
import { NARROWED_NOTE, narrowedHosts, narrowJob, REGISTRY_HOSTS } from "./narrow.ts";
import { openRepository } from "./open.ts";

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" });
  return { ok: r.status === 0, out: `${r.stdout}${r.stderr}` };
};

/** Git as a session runs it, without blocking this process, which serves both ends: no prompt, no credential helper. */
const gitAsync = (cwd: string, ...args: string[]) =>
  new Promise<{ ok: boolean; out: string }>((resolve) => {
    const child = spawn("git", ["-c", "credential.helper=", ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" },
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, out });
    });
  });

const listen = (server: Server) =>
  new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`)));

const one = (req: IncomingMessage, name: string) => {
  const value = req.headers[name];
  return typeof value === "string" ? value : "";
};

/** A host serving bare repositories under `root` with `git http-backend`, as GitHub's smart HTTP; it keeps each request's Authorization. */
async function host(root: string) {
  const seen: string[] = [];
  /** `push`: the host takes a push, then its answer is lost (the connection cut). */
  const loses = { push: false };
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization ?? "");
    // A host that fails, as one may.
    if (req.url?.includes("/acme/broken.git/")) return void res.writeHead(500).end();
    const url = new URL(req.url!, "http://host");
    const losing = loses.push && req.method === "POST" && url.pathname.endsWith("/git-receive-pack");
    const cgi = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH ?? "",
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? "GET",
        CONTENT_TYPE: one(req, "content-type"),
        GIT_PROTOCOL: one(req, "git-protocol"),
        HTTP_CONTENT_ENCODING: one(req, "content-encoding"),
        REMOTE_ADDR: "127.0.0.1",
      },
    });
    req.pipe(cgi.stdin);
    let head = Buffer.alloc(0);
    let started = false;
    cgi.stdout.on("data", (chunk: Buffer) => {
      if (losing) return;
      if (started) return void res.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      started = true;
      let status = 200;
      for (const line of head.subarray(0, end).toString().split("\r\n")) {
        const [name, ...rest] = line.split(":");
        if (name!.toLowerCase() === "status") status = Number(rest.join(":").trim().split(" ")[0]);
        else res.setHeader(name!, rest.join(":").trim());
      }
      res.writeHead(status);
      res.write(head.subarray(end + 4));
    });
    cgi.stdout.on("end", () => (losing ? res.destroy() : res.end()));
  });
  const url = await listen(server);
  onTestFinished(() => void server.close());
  return { url, seen, root, loses };
}

/** GitHub's REST API as `publish_branch` uses it: a pull request opens as number 7, and each request is kept. */
async function githubApi() {
  const seen: { path: string; authorization: string; body: unknown }[] = [];
  /** The repositories GitHub calls private; every other one it calls public. */
  const hidden = new Set<string>();
  /** What a GET of a path answers, before the defaults below: a test's pull request or comparison. */
  const answers = new Map<string, unknown>();
  /** The branches whose pull request GitHub refuses. */
  const refuses = new Set<string>();
  /** The branches whose pull request's opening answer is lost (a 502). */
  const loses = new Set<string>();
  const server = createServer((req, res) => {
    if (req.method === "GET" && answers.has(req.url ?? ""))
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answers.get(req.url ?? "")));
    // A repository's visibility, as checkout_repository reads it.
    const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(req.url ?? "");
    if (req.method === "GET" && repo) {
      const key = `${repo[1]}/${repo[2]}`.toLowerCase();
      const visibility = hidden.has(key) ? "private" : "public";
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ private: visibility === "private", visibility }));
    }
    let raw = "";
    req.on("data", (d: Buffer) => (raw += d.toString()));
    req.on("end", () => {
      const body = JSON.parse(raw || "null") as { head?: string } | null;
      seen.push({ path: req.url ?? "", authorization: req.headers.authorization ?? "", body });
      if (body?.head && refuses.has(body.head)) return void res.writeHead(422).end("{}");
      if (body?.head && loses.has(body.head)) return void res.writeHead(502).end();
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ number: 7, html_url: "https://github.com/acme/api/pull/7" }));
    });
  });
  const url = await listen(server);
  onTestFinished(() => void server.close());
  return { url, seen, hidden, answers, refuses, loses };
}

/** The gateway at a local address, as the app serves it, for a real git to clone from. */
async function gateway(app: Parameters<typeof handleGitGateway>[1]) {
  const server = createServer(async (req: IncomingMessage, res) => {
    const body = req.method === "POST" ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : undefined;
    const headers = new Headers(Object.entries(req.headers).flatMap(([k, v]) => (typeof v === "string" ? [[k, v] as [string, string]] : [])));
    const answer = await handleGitGateway(new Request(`http://gateway${req.url}`, { method: req.method, headers, body, duplex: "half" }), app);
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    try {
      if (answer.body) for await (const chunk of answer.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
      res.end();
    } catch {
      // Cut mid-stream, as the app's server would: the connection ends.
      res.destroy();
    }
  });
  const url = await listen(server);
  onTestFinished(() => void server.close());
  return url;
}

async function setup() {
  const listing: ToolConnector = {
    listActions: async () => [],
    callAction: async () => ({ text: "the server's", isError: false }),
    authorize: async () => null,
    finishAuthorization: async () => undefined,
  };
  const context = { ...(await ownerContext()), tools: listing };
  const root = mkdtempSync(join(tmpdir(), "gateway-host-"));
  const work = mkdtempSync(join(tmpdir(), "gateway-work-"));
  onTestFinished(() => void spawnSync("/bin/rm", ["-rf", root, work]));
  // `acme/api` on the host, with one commit; `acme/other` too.
  git(work, "init", "-q", "src");
  writeFileSync(join(work, "src", "README.md"), "hello from acme\n");
  git(join(work, "src"), "add", ".");
  git(join(work, "src"), "commit", "-qm", "first");
  git(work, "clone", "-q", "--bare", "src", join(root, "acme", "api.git"));
  git(work, "clone", "-q", "--bare", "src", join(root, "acme", "other.git"));
  // As GitHub takes a push with the tool's token.
  for (const name of ["api", "other"]) git(join(root, "acme", `${name}.git`), "config", "http.receivepack", "true");
  const upstream = await host(root);
  const api = await githubApi();

  const result = await call(router.tools.installFromCatalog, { catalogId: "github", settings: { token: "ghp_secret123" } }, { context });
  if (!("tool" in result)) throw new Error("expected a tool");
  const { runnerId } = await runnerWithClis(context);
  // A container runner (with a model key) that relays its sessions' Git: only a Job on one is offered checkout_repository.
  await context.db
    .update(runners)
    .set({ protocolVersion: GIT_RELAY_PROTOCOL, clis: sql`${runners.clis} || '{"sandboxed": true, "modelKeys": ["anthropic"]}'::jsonb` })
    .where(eq(runners.id, runnerId));
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Coder", harnessId: harness.id, systemPrompt: "", toolIds: [result.tool.id] }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const [run] = await context.db.select().from(runs).where(eq(runs.id, runId));
  const token = jobTokenOf(context.secrets, run!)!;
  /** What the Job's runner answers when asked to narrow its session: null once it did, else why not. */
  const narrowing = { answer: null as string | null, asked: 0, during: undefined as (() => Promise<void>) | undefined };
  const installed = new InstalledTools(context.db, context.secrets, context.tools, undefined, {
    connection: null,
    files: context.files,
    narrow: async () => {
      narrowing.asked++;
      await narrowing.during?.();
      return narrowing.answer;
    },
    places: { git: upstream.url, api: api.url },
  });
  // The tool as it is now, as a session lists it again after a change.
  const checkout = async (args: Record<string, unknown>) => {
    const [now] = await context.db.select().from(tools).where(eq(tools.id, result.tool.id));
    return installed.call(now!, { runId, agentId: agent.id }, "checkout_repository", args, { signal: AbortSignal.timeout(5000) });
  };
  const publish = async (args: Record<string, unknown>) => {
    const [now] = await context.db.select().from(tools).where(eq(tools.id, result.tool.id));
    return installed.call(now!, { runId, agentId: agent.id }, "publish_branch", args, { signal: AbortSignal.timeout(30_000) });
  };
  const url = await gateway({ ...context, gitHosts: { "github.com": upstream.url }, gitApi: api.url });
  const clone = (repository: string, bearer = token) =>
    gitAsync(
      work,
      "-c",
      `http.extraHeader=Authorization: Bearer ${bearer}`,
      "clone",
      "-q",
      `${url}/git/job/github.com/${repository}.git`,
      join(work, `clone-${randomUUID()}`),
    );
  return {
    context,
    runId,
    runnerId,
    agentId: agent.id,
    work,
    url,
    upstream,
    api,
    token,
    checkout,
    publish,
    clone,
    narrowing,
    installed,
    toolId: result.tool.id,
  };
}

/** A clone of `repository` from `url`, with the Job's token, as a session runs it. */
function cloneFrom(work: string, url: string, token: string, repository: string) {
  return gitAsync(
    work,
    "-c",
    `http.extraHeader=Authorization: Bearer ${token}`,
    "clone",
    "-q",
    `${url}/git/job/github.com/${repository}.git`,
    join(work, `clone-${randomUUID()}`),
  );
}

test("a Job clones a repository it opened through the gateway, with the tool's token, and nothing it didn't open", async () => {
  const s = await setup();
  // Before it is opened, the gateway says what to do.
  const before = await s.clone("acme/api");
  expect(before.ok).toBe(false);
  expect(before.out).toContain("This Job hasn't opened acme/api: call checkout_repository first.");
  expect(s.upstream.seen).toEqual([]);

  const opened = await s.checkout({ repository: "Acme/api" });
  expect(opened).toMatchObject({
    ok: true,
    result: { isError: false, text: "Opened Acme/api. Run: git clone --filter=blob:none https://github.com/Acme/api.git" },
  });
  const cloned = await s.clone("acme/api");
  expect(cloned.out).toBe("");
  expect(cloned.ok).toBe(true);
  // The host got the tool's token, as git takes one; the Job's token never left the server.
  expect(new Set(s.upstream.seen)).toEqual(new Set([`Basic ${Buffer.from("x-access-token:ghp_secret123").toString("base64")}`]));
  const [row] = await s.context.db.select().from(jobRepositories).where(eq(jobRepositories.runId, s.runId));
  expect(row).toMatchObject({ repository: "acme/api", toolId: s.toolId });
  expect(row!.bytes).toBeGreaterThan(0);
  // What a fetch reserved and didn't use went back: what stays is what it streamed.
  expect(row!.bytes).toBeLessThan(1024 * 1024);

  // Another repository of the same host stays closed, a push is refused, and a wrong token gets nothing.
  expect((await s.clone("acme/other")).out).toContain("This Job hasn't opened acme/other");
  // The test's own gateway on the loopback (a Semgrep SSRF false positive), here and below.
  // nosemgrep
  expect((await fetch(`${s.url}/git/job/github.com/acme/api.git/info/refs?service=git-upload-pack`)).status).toBe(401);
  expect((await s.clone("acme/api", "dj_wrong")).ok).toBe(false);
  // A path the gateway doesn't serve: another host, or a name git wouldn't make.
  for (const path of ["gitlab.com/acme/api.git", "github.com/acme/../api.git", "github.com/-acme/api.git"])
    // nosemgrep
    expect((await fetch(`${s.url}/git/job/${path}/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${s.token}` } })).status).toBe(404);

  // Steered, it asks again: what it opened before serves it no more until it is opened again.
  await new Promise((r) => setTimeout(r, 5));
  await s.context.db.update(runs).set({ steeredAt: new Date() }).where(eq(runs.id, s.runId));
  // Its session, started again steered (`Engine.steerSession`), keeps the Job's token.
  await s.context.db
    .update(stepRuns)
    .set({ start: sql`coalesce(${stepRuns.start}, '{}'::jsonb) || '{"steered": true}'::jsonb` })
    .where(eq(stepRuns.runId, s.runId));
  expect((await s.clone("acme/api")).out).toContain("This Job hasn't opened acme/api");
  await new Promise((r) => setTimeout(r, 5));
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  expect((await s.clone("acme/api")).ok).toBe(true);

  // Its tool's key changed since: refused at the next request, until the Job opens the repository again, with that key.
  await call(router.tools.update, { id: s.toolId, headers: { authorization: "Bearer ghp_other456" } }, { context: s.context });
  expect((await s.clone("acme/api")).out).toContain("changed since this Job opened the repository");
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  expect((await s.clone("acme/api")).ok).toBe(true);
  expect(s.upstream.seen.at(-1)).toBe(`Basic ${Buffer.from("x-access-token:ghp_other456").toString("base64")}`);

  // Its access revoked (the action turned off): refused at the next request, and served again once it is back on.
  await s.context.db
    .update(tools)
    .set({ disabled: ["checkout_repository"] })
    .where(eq(tools.id, s.toolId));
  expect((await s.clone("acme/api")).out).toContain("The tool that opened this repository isn't this Job's any more.");
  await s.context.db.update(tools).set({ disabled: [] }).where(eq(tools.id, s.toolId));
  expect((await s.clone("acme/api")).ok).toBe(true);
  // Or a Never when rule refusing the repository: likewise at the next request.
  const action = (await s.context.db.select().from(tools).where(eq(tools.id, s.toolId)))[0]!;
  const limit = (neverWhen: { argument: string; operator: "oneOf"; value: string[] }[]) =>
    call(
      router.agents.setToolLimits,
      {
        agentId: s.agentId,
        toolId: s.toolId,
        action: "checkout_repository",
        schema: seenPrint(action, action.actions.find((a) => a.name === "checkout_repository")!.inputSchema),
        runWhen: [],
        neverWhen,
      },
      { context: s.context },
    );
  await limit([{ argument: "repository", operator: "oneOf", value: ["acme/api"] }]);
  expect((await s.clone("acme/api")).out).toContain("A rule of this tool now refuses acme/api");
  await limit([]);
  expect((await s.clone("acme/api")).ok).toBe(true);

  // A Job that fetched all it may gets no more, whichever repository it asks for.
  await s.context.db.update(jobRepositories).set({ bytes: GIT_LIMITS.jobBytes }).where(eq(jobRepositories.runId, s.runId));
  expect((await s.clone("acme/api")).out).toContain("all it may (2 GiB)");
  await s.context.db.update(jobRepositories).set({ bytes: 0 }).where(eq(jobRepositories.runId, s.runId));

  // Once the Job ends, its token opens nothing.
  await s.context.db.update(runs).set({ status: "succeeded", finishedAt: new Date() }).where(eq(runs.id, s.runId));
  await s.context.db.update(stepRuns).set({ status: "succeeded" }).where(eq(stepRuns.runId, s.runId));
  expect((await s.clone("acme/api")).ok).toBe(false);
  // Its content's end takes the names it opened with it.
  expect(await removeRunContent(s.context.db, s.runId, new Date("2100-01-01"))).toBe(true);
  expect(await s.context.db.select().from(jobRepositories).where(eq(jobRepositories.runId, s.runId))).toEqual([]);
});

test("a runner's check fetches what its Job opened with a token of its own, only while the check runs, and never pushes", async () => {
  const s = await setup();
  const check = (requestId: string, at: string | null = null): JobCheckProof => ({
    ...{ kind: "check", requestId, runnerId: s.runnerId, repository: "https://github.com/acme/api", branch: "main" },
    ...{ sha: null, passed: null, startedAt: new Date().toISOString(), at },
  });
  await s.context.db
    .update(runs)
    .set({ proof: [check("req_running"), check("req_over", new Date().toISOString())] })
    .where(eq(runs.id, s.runId));
  const running = checkTokenOf(s.context.secrets, s.runId, "req_running");
  // Only what the Job opened, as its own token.
  expect((await s.clone("acme/api", running)).out).toContain("This Job hasn't opened acme/api");
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  expect((await s.clone("acme/api", running)).ok).toBe(true);
  expect(s.upstream.seen.at(-1)).toBe(`Basic ${Buffer.from("x-access-token:ghp_secret123").toString("base64")}`);
  // A check that ended, a check of another Job, a forged MAC: nothing.
  for (const token of [
    checkTokenOf(s.context.secrets, s.runId, "req_over"),
    checkTokenOf(s.context.secrets, "run_other", "req_running"),
    `${running.slice(0, -2)}xx`,
  ])
    expect((await s.clone("acme/api", token)).ok).toBe(false);
  // Only the repository its check names, though the Job opened another.
  expect(await s.checkout({ repository: "acme/other" })).toMatchObject({ result: { isError: false } });
  expect((await s.clone("acme/other", running)).out).toContain("A check fetches only the repository it checks.");
  // A push is refused, before anything is staged.
  // The test's own gateway on the loopback (a Semgrep SSRF false positive).
  // nosemgrep
  const push = await fetch(`${s.url}/git/job/github.com/acme/api.git/info/refs?service=git-receive-pack`, { headers: { authorization: `Bearer ${running}` } });
  expect(await push.text()).toContain("A check only fetches.");
  // Past its time limit, though no end was recorded (a restart), or its runner marked gone: nothing.
  const proof = (startedAt: string) =>
    s.context.db
      .update(runs)
      .set({ proof: [{ ...check("req_running"), startedAt }] })
      .where(eq(runs.id, s.runId));
  // Its trigger names no time limit here: the longest a check may have, and the two minutes to make its worker.
  await proof(new Date(Date.now() - 123 * 60_000).toISOString());
  expect((await s.clone("acme/api", running)).ok).toBe(false);
  await proof(new Date().toISOString());
  expect((await s.clone("acme/api", running)).ok).toBe(true);
  await s.context.db.update(runners).set({ revokedAt: new Date() }).where(eq(runners.id, s.runnerId));
  expect((await s.clone("acme/api", running)).ok).toBe(false);
  await s.context.db.update(runners).set({ revokedAt: null }).where(eq(runners.id, s.runnerId));
  // Its Job over, its token serves nothing more.
  await s.context.db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, s.runId));
  expect((await s.clone("acme/api", running)).ok).toBe(false);
});

/** What a runner's check of `branch` clones through the gateway with its own token, as the runner reads it: that commit alone. */
test("a fetch goes to no runner that can't hold the run: with the Job's token or its check's, as every answer that leaves for a runner", async () => {
  const s = await setup();
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  await s.context.db
    .update(runs)
    .set({
      proof: [
        {
          kind: "check",
          requestId: "req_held",
          runnerId: s.runnerId,
          repository: "https://github.com/acme/api",
          branch: "main",
          sha: null,
          passed: null,
          startedAt: new Date().toISOString(),
          at: null,
        },
      ],
    })
    .where(eq(runs.id, s.runId));
  const check = checkTokenOf(s.context.secrets, s.runId, "req_held");
  // Its runner registered by someone who can't open its agent, Private to the owner.
  await personContext(s.context, "pat", "member");
  await s.context.db.update(agents).set({ access: "private" }).where(eq(agents.id, s.agentId));
  await s.context.db.update(runners).set({ ownerId: "pat" }).where(eq(runners.id, s.runnerId));
  const seen = s.upstream.seen.length;
  for (const token of [undefined, check]) expect((await s.clone("acme/api", token)).out).toContain("This runner can't be sent this repository");
  // Nor a push's discovery, which lists the host's branches and commits.
  const pushed = await gitAsync(
    join(s.work, "src"),
    "-c",
    `http.extraHeader=Authorization: Bearer ${s.token}`,
    "push",
    `${s.url}/git/job/github.com/acme/api.git`,
    "HEAD:refs/heads/dispand/hello",
  );
  // Refused as git prints it: the discovery's `ERR` line (`refuse`).
  expect(pushed).toMatchObject({ ok: false, out: expect.stringContaining("remote error: This runner can't be sent this repository") as string });
  // The host was never asked.
  expect(s.upstream.seen).toHaveLength(seen);
  await s.context.db.update(runners).set({ ownerId: s.context.ownerId }).where(eq(runners.id, s.runnerId));
  for (const token of [undefined, check]) expect((await s.clone("acme/api", token)).ok).toBe(true);
  // Made Private since, by the same owner: it holds only their own work, which a Workspace trigger's Job isn't (`servedFor`).
  await s.context.db.update(runners).set({ access: "private" }).where(eq(runners.id, s.runnerId));
  for (const token of [undefined, check]) expect((await s.clone("acme/api", token)).out).toContain("This runner can't be sent this repository");
});

async function checkedCommit(s: Awaited<ReturnType<typeof setup>>, branch: string, requestId: string): Promise<string> {
  const check: JobCheckProof = {
    ...{ kind: "check", requestId, runnerId: s.runnerId, repository: "https://github.com/acme/api", branch },
    ...{ sha: null, passed: null, startedAt: new Date().toISOString(), at: null },
  };
  await s.context.db
    .update(runs)
    .set({ proof: [check] })
    .where(eq(runs.id, s.runId));
  const copy = join(s.work, `checked-${requestId}`);
  const auth = `http.extraHeader=Authorization: Bearer ${checkTokenOf(s.context.secrets, s.runId, requestId)}`;
  const remote = `${s.url}/git/job/github.com/acme/api.git`;
  const cloned = await gitAsync(s.work, "-c", auth, "clone", "-q", "--depth", "1", "--single-branch", "--no-tags", "--branch", branch, remote, copy);
  expect(cloned.out).toBe("");
  return git(copy, "rev-parse", "HEAD").out.trim();
}

test("a check of a branch its Job pushed reads the push Dispand keeps, not the host's branch, which hasn't got it", async () => {
  const s = await setup();
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  const dir = join(s.work, "mine");
  const remote = `${s.url}/git/job/github.com/acme/api.git`;
  expect((await gitAsync(s.work, "-c", `http.extraHeader=Authorization: Bearer ${s.token}`, "clone", "-q", remote, dir)).ok).toBe(true);
  writeFileSync(join(dir, "README.md"), "hello from the agent\n");
  git(dir, "-c", "user.name=Agent", "-c", "user.email=agent@example.com", "commit", "-qam", "Say hello");
  expect((await gitAsync(dir, "-c", `http.extraHeader=Authorization: Bearer ${s.token}`, "push", "origin", "HEAD:refs/heads/dispand/hello")).out).toContain(
    "(staged: call publish_branch)",
  );
  const [row] = await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId));
  const check = (branch: string): JobCheckProof => ({
    ...{ kind: "check", requestId: "req_staged", runnerId: s.runnerId, repository: "https://github.com/acme/api", branch },
    ...{ sha: null, passed: null, startedAt: new Date().toISOString(), at: null },
  });
  await s.context.db
    .update(runs)
    .set({ proof: [check("dispand/hello")] })
    .where(eq(runs.id, s.runId));
  const token = checkTokenOf(s.context.secrets, s.runId, "req_staged");
  // As the runner's check reads it: the branch, then that commit alone.
  const auth = `http.extraHeader=Authorization: Bearer ${token}`;
  const listed = await gitAsync(s.work, "-c", auth, "ls-remote", "--exit-code", remote, "refs/heads/dispand/hello");
  expect(listed.ok).toBe(true);
  const copy = join(s.work, "checked");
  const cloned = await gitAsync(s.work, "-c", auth, "clone", "-q", "--depth", "1", "--single-branch", "--no-tags", "--branch", "dispand/hello", remote, copy);
  expect(cloned.out).toBe("");
  expect(git(copy, "rev-parse", "HEAD").out.trim()).toBe(row!.newSha);
  expect(readFileSync(join(copy, "README.md"), "utf8")).toBe("hello from the agent\n");
  // Still nothing on the host, and nothing was staged or published by it.
  expect((await gitAsync(s.work, "-c", `http.extraHeader=Authorization: Bearer ${s.token}`, "ls-remote", `${s.upstream.url}/acme/api.git`)).out).not.toContain(
    "dispand/hello",
  );
  expect(await s.context.db.select({ id: stagedPushes.id }).from(stagedPushes).where(eq(stagedPushes.runId, s.runId))).toEqual([{ id: row!.id }]);
  // Staged under another credential than the one serving the Job now: not served.
  await s.context.db.update(stagedPushes).set({ mark: "another" }).where(eq(stagedPushes.id, row!.id));
  expect((await gitAsync(s.work, "-c", auth, "ls-remote", remote, "refs/heads/dispand/hello")).out).toContain("credential changed");
  await s.context.db.update(stagedPushes).set({ mark: row!.mark }).where(eq(stagedPushes.id, row!.id));
  // A pack that is gone can't be served: the check's fetch fails.
  const pack = await s.context.files.read(s.runId, row!.id);
  await s.context.files.delete(s.runId, row!.id);
  expect((await gitAsync(s.work, "-c", auth, "ls-remote", remote, "refs/heads/dispand/hello")).ok).toBe(false);
  await s.context.files.put(s.runId, row!.id, pack!);
  // A branch it didn't push is the host's.
  await s.context.db
    .update(runs)
    .set({ proof: [check("main")] })
    .where(eq(runs.id, s.runId));
  const hostMain = git(join(s.upstream.root, "acme", "api.git"), "rev-parse", "refs/heads/main").out.trim();
  const fallback = await gitAsync(s.work, "-c", auth, "ls-remote", remote);
  expect(fallback.ok).toBe(true);
  expect(fallback.out).toContain(`${hostMain}\trefs/heads/main`);
  expect(fallback.out).not.toContain("refs/heads/dispand/hello");
});

test("checkout_repository checks what it opens, at most ten a Job, and isn't sent to the tool's server", async () => {
  const s = await setup();
  for (const repository of ["acme", "acme/api/x", "-acme/api", "acme/..", "acme/api.git"])
    expect(await s.checkout({ repository })).toMatchObject({ ok: true, result: { isError: true } });
  // The whole repository: no branch to name, which a limit would take for one the gateway keeps.
  expect(await s.checkout({ repository: "acme/api", ref: "release/1.2" })).toMatchObject({ result: { isError: true } });
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({
    result: { isError: false, text: "Opened acme/api. Run: git clone --filter=blob:none https://github.com/acme/api.git" },
  });
  for (let i = 1; i < 10; i++) expect(await s.checkout({ repository: `acme/r${i}` })).toMatchObject({ result: { isError: false } });
  // Opened again: still ten.
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  expect(await s.checkout({ repository: "acme/r10" })).toMatchObject({ result: { isError: true, text: expect.stringContaining("10 repositories") } });
  expect(
    await s.context.db
      .select()
      .from(jobRepositories)
      .where(and(eq(jobRepositories.runId, s.runId))),
  ).toHaveLength(10);
  // Its listing keeps the action whatever the server lists.
  const view = await call(router.tools.refresh, { id: s.toolId }, { context: s.context });
  expect(view.actions.map((a) => a.name)).toContain("checkout_repository");
  expect(readFileSync(join(s.work, "src", "README.md"), "utf8")).toBe("hello from acme\n");
});

test("a repository that isn't public narrows its Job before a byte is served, stays so for the Job, and isn't served if the runner can't", async () => {
  const s = await setup();
  const step = await agentStep(s.context.db, s.runId);
  // Open internet before: a public repository opens without narrowing anything.
  expect(await s.checkout({ repository: "acme/other" })).toMatchObject({ result: { isError: false, text: expect.not.stringContaining(NARROWED_NOTE) } });
  expect(s.narrowing.asked).toBe(0);
  expect(await narrowedHosts(s.context.db, step.sessionId!)).toBeNull();
  const narrowedPage = async () => (await call(router.runs.access, { runId: s.runId }, { context: s.context })).narrowed;
  expect(await narrowedPage()).toBeUndefined();

  // The runner can't narrow: refused, nothing served, and the Job is held narrowed all the same.
  s.api.hidden.add("acme/api");
  s.narrowing.answer = "This runner can't limit this session's internet access, so it can't take private code.";
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: true, text: s.narrowing.answer } });
  expect((await s.clone("acme/api")).out).toContain("acme/api isn't ready");
  expect(s.upstream.seen).toEqual([]);
  expect(await narrowedHosts(s.context.db, step.sessionId!)).toEqual(REGISTRY_HOSTS);
  // Its page doesn't claim a narrowing the runner refused.
  expect(await narrowedPage()).toBeUndefined();

  // Stored before the runner is asked: a crash while it is asked leaves the Job narrowed, and the gateway closed.
  s.narrowing.answer = null;
  s.narrowing.during = async () => {
    const [row] = await s.context.db
      .select()
      .from(jobRepositories)
      .where(and(eq(jobRepositories.runId, s.runId), eq(jobRepositories.repository, "acme/api")));
    expect(row).toMatchObject({ private: true, pending: true });
    expect((await s.clone("acme/api")).out).toContain("acme/api isn't ready");
  };
  const opened = await s.checkout({ repository: "acme/api" });
  expect(opened).toMatchObject({ result: { isError: false, text: expect.stringContaining(NARROWED_NOTE) } });
  expect(s.narrowing.asked).toBe(2);
  s.narrowing.during = undefined;
  expect((await s.clone("acme/api")).ok).toBe(true);
  expect(await narrowedPage()).toBe(true);

  // Public again by GitHub's word, it stays private for the Job: opened again, its session is narrowed again.
  s.api.hidden.clear();
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false, text: expect.stringContaining(NARROWED_NOTE) } });
  expect(s.narrowing.asked).toBe(3);
  // Every later start of the Job, a resume's too, carries the narrowing.
  expect(await narrowedHosts(s.context.db, step.sessionId!)).toEqual(REGISTRY_HOSTS);
  // Where nothing can narrow a session, a repository that isn't public isn't opened at all.
  s.api.hidden.add("acme/third");
  const bare = new InstalledTools(s.context.db, s.context.secrets, s.context.tools, undefined, {
    connection: null,
    places: { git: s.upstream.url, api: s.api.url },
  });
  const [tool] = await s.context.db.select().from(tools).where(eq(tools.id, s.toolId));
  expect(
    await bare.call(tool!, { runId: s.runId, agentId: s.agentId }, "checkout_repository", { repository: "acme/third" }, { signal: AbortSignal.timeout(5000) }),
  ).toMatchObject({
    result: { isError: true, text: expect.stringContaining("can't be checked out here") },
  });
});

test("GitHub's checks of a private repository are read with the token of the tool that opened it, as the gateway would serve it now", async () => {
  const s = await setup();
  const app = { db: s.context.db, secrets: s.context.secrets };
  const api = { owner: "acme", name: "api", key: "acme/api" };
  const row = and(eq(jobRepositories.runId, s.runId), eq(jobRepositories.repository, "acme/api"));
  // Never opened, or opened while public: read with no token.
  expect(await checksTokenOf(app, s.runId, api)).toEqual({ token: null });
  expect(await s.checkout({ repository: "acme/other" })).toMatchObject({ result: { isError: false } });
  expect(await checksTokenOf(app, s.runId, { owner: "acme", name: "other", key: "acme/other" })).toEqual({ token: null });
  // Private: the tool's token; not before its Job is narrowed.
  s.api.hidden.add("acme/api");
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  expect(await checksTokenOf(app, s.runId, api)).toEqual({ token: "ghp_secret123" });
  await s.context.db.update(jobRepositories).set({ pending: true }).where(row);
  expect(await checksTokenOf(app, s.runId, api)).toEqual({ refused: "not ready" });
  await s.context.db.update(jobRepositories).set({ pending: false }).where(row);
  // Its tool's address or account changed since: refused, as the gateway would.
  await s.context.db.update(jobRepositories).set({ mark: "another" }).where(row);
  expect(await checksTokenOf(app, s.runId, api)).toMatchObject({ refused: expect.stringContaining("changed since") });
  // Its Job over: refused.
  await s.context.db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, s.runId));
  expect(await checksTokenOf(app, s.runId, api)).toEqual({ refused: "This Job has ended." });
});

test("a repository once private stays so for its Job: opened again where nothing can narrow its session, it is refused", async () => {
  const s = await setup();
  const open = (isPublic: boolean, narrow?: () => Promise<string | null>) =>
    openRepository(
      s.context.db,
      { toolId: s.toolId, mark: "m", isPublic: async () => isPublic, ...(narrow ? { narrow } : {}) },
      { runId: s.runId, agentId: s.agentId },
      { repository: "acme/api" },
    );
  expect(await open(false, async () => null)).toMatchObject({ isError: false });
  expect(await open(true)).toMatchObject({ isError: true, text: expect.stringContaining("Private repositories can't be checked out here") });
});

test("a repository private since it was opened isn't served again until its Job is narrowed, which outlives the tool", async () => {
  const s = await setup();
  const step = await agentStep(s.context.db, s.runId);
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  expect((await s.clone("acme/api")).ok).toBe(true);
  // GitHub calls it private now: the next request narrows the Job first, and serves nothing.
  s.api.hidden.add("acme/api");
  const seen = s.upstream.seen.length;
  expect((await s.clone("acme/api")).out).toContain("acme/api isn't public any more: call checkout_repository again, then clone.");
  expect(s.upstream.seen).toHaveLength(seen);
  expect(await narrowedHosts(s.context.db, step.sessionId!)).toEqual(REGISTRY_HOSTS);
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false, text: expect.stringContaining(NARROWED_NOTE) } });
  expect((await s.clone("acme/api")).ok).toBe(true);
  // Its tool deleted, with the repositories it opened: the Job stays narrowed.
  await s.context.db.delete(agentTools).where(eq(agentTools.toolId, s.toolId));
  await s.context.db.delete(tools).where(eq(tools.id, s.toolId));
  expect(await s.context.db.select().from(jobRepositories).where(eq(jobRepositories.runId, s.runId))).toEqual([]);
  expect(await s.context.db.select({ runId: jobNarrowings.runId, confirmed: jobNarrowings.confirmed }).from(jobNarrowings)).toEqual([
    { runId: s.runId, confirmed: true },
  ]);
  expect(await narrowedHosts(s.context.db, step.sessionId!)).toEqual(REGISTRY_HOSTS);
});

test("a Job's session is narrowed on the runner it runs on, which must say so: an older runner, one that fails to answer, or one that refuses leaves it unserved", async () => {
  const s = await setup();
  const step = await agentStep(s.context.db, s.runId);
  const asked: unknown[] = [];
  let reply: () => Promise<{ error?: string }> = async () => ({});
  const hub = {
    narrowSession: async (runnerId: string, msg: unknown) => {
      asked.push([runnerId, msg]);
      return reply();
    },
  } as unknown as RunnerHub;
  expect(await narrowJob(s.context.db, hub, s.runId)).toBeNull();
  expect(asked).toEqual([[step.runnerId, { type: "session.narrow", requestId: expect.any(String), sessionId: step.sessionId, hosts: REGISTRY_HOSTS }]]);
  reply = async () => ({ error: "This runner can't limit this session's internet access, so it can't take private code." });
  expect(await narrowJob(s.context.db, hub, s.runId)).toContain("can't take private code");
  reply = () => Promise.reject(new RunnerRequestFailed("offline"));
  expect(await narrowJob(s.context.db, hub, s.runId)).toContain("couldn't limit its session's internet access");
  reply = () => Promise.reject(new Error("a bug"));
  await expect(narrowJob(s.context.db, hub, s.runId)).rejects.toThrow("a bug");
  await s.context.db
    .update(runners)
    .set({ protocolVersion: GIT_RELAY_PROTOCOL - 1 })
    .where(eq(runners.id, s.runnerId));
  expect(await narrowJob(s.context.db, hub, s.runId)).toContain("couldn't limit its session's internet access");
  // A runner that never said its protocol is as old as can be.
  await s.context.db.update(runners).set({ protocolVersion: null }).where(eq(runners.id, s.runnerId));
  expect(await narrowJob(s.context.db, hub, s.runId)).toContain("couldn't limit its session's internet access");
  expect(asked).toHaveLength(4);
});

test("a person's private account is never the gateway's: where a call would use one, the Job's fetch is refused and the host isn't asked", async () => {
  const s = await setup();
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  // The tool now of private accounts, and the Job its owner's own chat, signed in and known to the agent: a call of it uses that account.
  await s.context.db.update(tools).set({ signInMode: "private" }).where(eq(tools.id, s.toolId));
  await s.context.db
    .update(runs)
    .set({ conversationId: s.runId, def: sql`jsonb_set(${runs.def}, '{trigger,field,type}', '"chat"')` })
    .where(eq(runs.id, s.runId));
  const signInId = await signInOwn(s.context, s.toolId, s.context.ownerId, "own");
  await s.context.db.insert(toolSignInAgents).values({ signInId, agentId: s.agentId });
  const [tool] = await s.context.db.select().from(tools).where(eq(tools.id, s.toolId));
  expect(await signInFor(s.context.db, tool!, { runId: s.runId, agentId: s.agentId })).toMatchObject({ mine: { id: signInId }, asks: false });
  const asked = s.upstream.seen.length;
  const refused = await s.clone("acme/api");
  expect(refused.ok).toBe(false);
  expect(refused.out).toContain("This Job may not use the tool's account.");
  expect(s.upstream.seen).toHaveLength(asked);
});

test("on a person's own sign-in, publish_branch's own answer reaches the agent, though the tool's server doesn't list the action", async () => {
  const s = await setup();
  await s.context.db.update(tools).set({ signInMode: "private" }).where(eq(tools.id, s.toolId));
  await s.context.db
    .update(runs)
    .set({ conversationId: s.runId, def: sql`jsonb_set(${runs.def}, '{trigger,field,type}', '"chat"')` })
    .where(eq(runs.id, s.runId));
  const signInId = await signInOwn(s.context, s.toolId, s.context.ownerId, "own");
  await s.context.db.insert(toolSignInAgents).values({ signInId, agentId: s.agentId });
  const staged = `push_${"0".repeat(26)}`;
  expect(await s.publish({ repository: "acme/api", branch: "dispand/hello", staged })).toMatchObject({
    ok: true,
    result: { isError: true, text: expect.stringContaining(`${staged} isn't staged for dispand/hello of acme/api`) },
  });
});

test("what the host answers otherwise reaches git as a reason: refused, failed, unreachable, or the Job's bytes spent mid-fetch", async () => {
  const s = await setup();
  for (const repository of ["acme/missing", "acme/broken", "acme/api"]) expect(await s.checkout({ repository })).toMatchObject({ result: { isError: false } });
  expect((await s.clone("acme/missing")).out).toContain("The tool's account can't read acme/missing on github.com.");
  expect((await s.clone("acme/broken")).out).toContain("github.com didn't answer as expected");
  // A host nobody answers at.
  const closed = await gateway({ ...s.context, gitHosts: { "github.com": "http://127.0.0.1:9" }, gitApi: s.api.url });
  expect((await cloneFrom(s.work, closed, s.token, "acme/api")).out).toContain("github.com couldn't be reached");
  // A few bytes left of what the Job may fetch: the stream is cut there, and what it streamed stays charged.
  await s.context.db
    .update(jobRepositories)
    .set({ bytes: GIT_LIMITS.jobBytes - 100 })
    .where(and(eq(jobRepositories.runId, s.runId), eq(jobRepositories.repository, "acme/api")));
  expect((await s.clone("acme/api")).ok).toBe(false);
  const [row] = await s.context.db
    .select()
    .from(jobRepositories)
    .where(and(eq(jobRepositories.runId, s.runId), eq(jobRepositories.repository, "acme/api")));
  expect(row!.bytes).toBeLessThanOrEqual(GIT_LIMITS.jobBytes);
});

test("a Job on a runner that doesn't relay Git (older, or bare) isn't offered checkout_repository, and its gateway refuses", async () => {
  const s = await setup();
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  const offered = async () => {
    const [run] = await s.context.db.select().from(runs).where(eq(runs.id, s.runId));
    return (await toolingOf(s.context.db, run!, s.agentId)).httpTools.flatMap((t) => t.actions.map((a) => a.name));
  };
  expect(await offered()).toContain("checkout_repository");
  // A bare runner's git uses its machine's own access: not offered either.
  await s.context.db
    .update(runners)
    .set({ clis: sql`${runners.clis} - 'sandboxed'` })
    .where(eq(runners.id, s.runnerId));
  expect(await offered()).not.toContain("checkout_repository");
  await s.context.db
    .update(runners)
    .set({ protocolVersion: GIT_RELAY_PROTOCOL - 1, clis: sql`${runners.clis} || '{"sandboxed": true, "modelKeys": ["anthropic"]}'::jsonb` })
    .where(eq(runners.id, s.runnerId));
  expect(await offered()).not.toContain("checkout_repository");
  expect((await s.clone("acme/api")).ok).toBe(false);
});

test("a GitHub tool set to read only publishes nothing: publish_branch is refused before any call is recorded", async () => {
  const s = await setup();
  await call(router.tools.update, { id: s.toolId, headers: { authorization: "Bearer ghp_secret123", "X-MCP-Readonly": "true" } }, { context: s.context });
  expect(await s.publish({ repository: "acme/api", branch: "dispand/hello", staged: "push_1" })).toMatchObject({
    result: { isError: true, text: "This GitHub tool is set to read only, so it can't publish a branch, merge or approve." },
  });
  expect(await s.context.db.select().from(toolEffects).where(eq(toolEffects.runId, s.runId))).toEqual([]);
  expect(s.api.seen).toEqual([]);
});

test("a push is staged on the server, not sent to the host: one branch from its real tip, its summary kept for publish_branch", async () => {
  const s = await setup();
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  const dir = join(s.work, "mine");
  const remote = `${s.url}/git/job/github.com/acme/api.git`;
  const auth = `http.extraHeader=Authorization: Bearer ${s.token}`;
  expect((await gitAsync(s.work, "-c", auth, "clone", "-q", remote, dir)).ok).toBe(true);
  const ident = ["-c", "user.name=Agent", "-c", "user.email=agent@example.com"];
  writeFileSync(join(dir, "README.md"), "hello from the agent\n");
  git(dir, ...ident, "commit", "-qam", "Say hello");
  const push = (ref: string) => gitAsync(dir, "-c", auth, "push", "origin", ref);

  // A pack past its limit is refused, whatever room the commands before it leave.
  const was = PUSH_LIMITS.packBytes;
  PUSH_LIMITS.packBytes = 64;
  try {
    expect((await push("HEAD:refs/heads/dispand/hello")).ok).toBe(false);
    expect(await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId))).toEqual([]);
  } finally {
    PUSH_LIMITS.packBytes = was;
  }
  // A step that fails for no reason the agent can act on: refused, to try again, and nothing is staged.
  const put = s.context.files.put;
  s.context.files.put = () => Promise.reject(new Error("disk gone"));
  try {
    expect((await push("HEAD:refs/heads/dispand/hello")).out).toContain("Dispand couldn't stage the push: try again later");
    expect(await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId))).toEqual([]);
  } finally {
    s.context.files.put = put;
  }
  // A staged pack counts in the organization's files: past its limit, nothing is staged, and no pack is left.
  const organization = sql`(select organization_id from workspaces where id = (select workspace_id from runs where id = ${s.runId}))`;
  const used = async () => {
    const [o] = await s.context.db
      .select({ used: organizations.filesUsedBytes })
      .from(organizations)
      .where(sql`${organizations.id} = ${organization}`);
    return Number(o!.used);
  };
  const before = await used();
  await s.context.db.execute(sql`update organizations set files_quota_bytes = ${before + 1} where id = ${organization}`);
  expect((await push("HEAD:refs/heads/dispand/hello")).out).toContain("files are at their limit");
  expect(await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId))).toEqual([]);
  expect(await used()).toBe(before);
  await s.context.db.execute(sql`update organizations set files_quota_bytes = null where id = ${organization}`);

  const staged = await push("HEAD:refs/heads/dispand/hello");
  expect(staged.ok).toBe(false);
  expect(staged.out).toContain("(staged: call publish_branch)");
  expect(staged.out).toContain("remote: Dispand staged 1 commit (1 file changed) for dispand/hello of acme/api. Nothing reached github.com.");
  const [row] = await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId));
  expect(row).toMatchObject({ repository: "acme/api", branch: "dispand/hello", oldSha: null, toolId: s.toolId });
  expect(row!.summary).toMatchObject({ commitCount: 1, commits: [{ subject: "Say hello", author: "Agent" }], files: [{ path: "README.md", status: "M" }] });
  expect(await s.context.files.read(s.runId, row!.id)).not.toBeNull();
  expect(await used()).toBe(before + row!.bytes);
  // In the Audit, with ids and counts only.
  const [staging] = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.jobId, s.runId), eq(audit.action, "tool.pushStaged")));
  expect(staging).toMatchObject({ resourceType: "tool", resourceId: s.toolId, details: { stagedPushId: row!.id, commits: 1, files: 1 } });
  // The host has no such branch: nothing was sent to it.
  expect(spawnSync("git", ["--git-dir", join(s.upstream.root, "acme", "api.git"), "branch", "--list", "dispand/*"]).stdout.toString()).toBe("");

  // Pushed again, the latest replaces it, and the earlier pack goes.
  writeFileSync(join(dir, "README.md"), "hello again\n");
  git(dir, ...ident, "commit", "-qam", "Again");
  expect((await push("HEAD:refs/heads/dispand/hello")).out).toContain("Dispand staged 2 commits");
  const rows = await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId));
  expect(rows).toHaveLength(1);
  expect(await s.context.files.read(s.runId, row!.id)).toBeNull();

  // Its Approval's card: the staged row the call names, as the server read it; the earlier staging, or another tool's, shows nothing to land.
  const asking = (input: Record<string, unknown>, toolId = s.toolId) =>
    publishCard(s.context.db, { runId: s.runId, payload: { kind: "permission", input }, about: { action: PUBLISH_BRANCH, toolId } });
  const pr = { base: "main", title: "Say hello", draft: true };
  expect(await asking({ repository: "Acme/API", branch: "dispand/hello", staged: rows[0]!.id, pull_request: pr })).toEqual({
    repository: "acme/api",
    branch: "dispand/hello",
    oldSha: null,
    newSha: rows[0]!.newSha,
    summary: expect.objectContaining({
      commitCount: 2,
      commits: [expect.objectContaining({ subject: "Again" }), expect.objectContaining({ subject: "Say hello" })],
    }),
    pullRequest: { base: "main", title: "Say hello", body: "", draft: true },
    checkedAt: null,
  });
  // A runner's check that passed on exactly that commit marks it checked; one on another commit, a failed one, or GitHub's, doesn't.
  const check = (sha: string, passed: boolean, at: string, more: object = {}): JobProof => ({
    ...{ kind: "check", requestId: `req_${at}`, runnerId: s.runnerId, repository: "https://github.com/acme/api", branch: "dispand/hello" },
    ...{ sha, passed, startedAt: at, at },
    ...more,
  });
  const T = (m: number) => new Date(Date.UTC(2026, 11, 30, 10, m)).toISOString();
  const [kept] = await s.context.db.select({ proof: runs.proof }).from(runs).where(eq(runs.id, s.runId));
  await s.context.db.transaction((tx) =>
    addProof(tx, s.runId, [
      check(rows[0]!.newSha, true, T(1)),
      check("f".repeat(40), true, T(2)),
      check(rows[0]!.newSha, true, T(3), { branch: "main" }),
      check(rows[0]!.newSha, true, T(4), { repository: "https://github.com/acme/other" }),
      check(rows[0]!.newSha, true, T(5), { runnerId: null, github: { until: T(9) } }),
      check(rows[0]!.newSha, true, T(6), { passed: null, at: null }),
      check(rows[0]!.newSha, true, T(8), { imported: true }),
    ]),
  );
  expect(await asking({ repository: "acme/api", branch: "dispand/hello", staged: rows[0]!.id })).toMatchObject({ checkedAt: T(1) });
  // A later failure on the same commit takes the pass back.
  await s.context.db.transaction((tx) => addProof(tx, s.runId, [check(rows[0]!.newSha, false, T(7))]));
  expect(await asking({ repository: "acme/api", branch: "dispand/hello", staged: rows[0]!.id })).toMatchObject({ checkedAt: null });
  await s.context.db.update(runs).set({ proof: kept!.proof }).where(eq(runs.id, s.runId));
  expect(await asking({ repository: "acme/api", branch: "dispand/hello", staged: row!.id })).toEqual({ gone: true });
  expect(await asking({ repository: "acme/api.git", branch: "dispand/hello", staged: rows[0]!.id })).toEqual({ gone: true });
  // On an Approval, the card reaches only the person it is addressed to: a colleague's Inbox lists neither.
  const step = await launchedStep(s.context.db, s.runId);
  await s.context.db.insert(questions).values({
    id: "q_publish",
    ownerId: s.context.ownerId,
    addresseeId: s.context.ownerId,
    runId: s.runId,
    stepRunId: step.id,
    sessionId: step.sessionId,
    runnerQuestionId: "rq_publish",
    placement: "notifications",
    kind: "approval",
    status: "pending",
    payload: {
      kind: "permission",
      toolName: "publish_branch",
      input: { repository: "acme/api", branch: "dispand/hello", staged: rows[0]!.id },
      canAlwaysAllow: false,
    },
    about: { tool: "GitHub", action: PUBLISH_BRANCH, description: "", toolId: s.toolId },
  });
  const listed = async (as: typeof s.context) => (await call(router.questions.list, { status: "pending" }, { context: as })).find((q) => q.id === "q_publish");
  expect((await listed(s.context))?.publish).toMatchObject({ repository: "acme/api", branch: "dispand/hello", newSha: rows[0]!.newSha });
  expect(await listed({ ...(await personContext(s.context, "pat", "member")), tools: s.context.tools })).toBeUndefined();
  await s.context.db.delete(questions).where(eq(questions.id, "q_publish"));
  // Not Dispand's action: another tool's publish_branch has its own card.
  expect(await asking({ repository: "acme/api", branch: "dispand/hello", staged: rows[0]!.id }, "tool_other")).toBeNull();
  expect(
    await publishCard(s.context.db, { runId: s.runId, payload: { kind: "permission", input: {} }, about: { action: CHECKOUT_REPOSITORY, toolId: s.toolId } }),
  ).toBeNull();

  // Published: exactly what was staged lands on the host, the pull request opens with the tool's token, and the staging goes.
  const head = git(dir, "rev-parse", "HEAD").out.trim();
  expect(
    await s.publish({ repository: "acme/api", branch: "dispand/hello", staged: rows[0]!.id, pull_request: { base: "main", title: "Say hello", draft: true } }),
  ).toMatchObject({
    result: {
      isError: false,
      text: "Pushed 2 commits to dispand/hello of acme/api: https://github.com/acme/api/tree/dispand/hello. Opened pull request #7: https://github.com/acme/api/pull/7",
    },
  });
  const onHost = (ref: string) =>
    spawnSync("git", ["--git-dir", join(s.upstream.root, "acme", "api.git"), "rev-parse", ref])
      .stdout.toString()
      .trim();
  expect(onHost("refs/heads/dispand/hello")).toBe(head);
  expect(s.api.seen).toEqual([
    {
      path: "/repos/acme/api/pulls",
      authorization: "Bearer ghp_secret123",
      body: { title: "Say hello", head: "dispand/hello", base: "main", body: "", draft: true },
    },
  ]);
  expect(await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId))).toEqual([]);
  // The branch is recorded as Dispand's: the commit it pushed, the agent whose Job did, the pull request it opened.
  const published = () =>
    s.context.db
      .select({
        toolId: publishedBranches.toolId,
        repository: publishedBranches.repository,
        branch: publishedBranches.branch,
        agentId: publishedBranches.agentId,
        runId: publishedBranches.runId,
        sha: publishedBranches.sha,
        pullRequest: publishedBranches.pullRequest,
      })
      .from(publishedBranches);
  const record = { toolId: s.toolId, repository: "acme/api", branch: "dispand/hello", agentId: s.agentId, runId: s.runId, sha: head, pullRequest: 7 };
  expect(await published()).toEqual([record]);
  // Its Job's proof keeps the commit it sent, which GitHub, read back, has on the branch: what its checks are about.
  const [run] = await s.context.db.select({ proof: runs.proof }).from(runs).where(eq(runs.id, s.runId));
  expect(run!.proof).toEqual([{ kind: "published", repository: "acme/api", branch: "dispand/hello", sha: head, confirmed: true, at: expect.any(String) }]);
  // Recorded as any call that changes something (`tool_effects`): one whose answer was lost would be uncertain, never redone unasked.
  const effects = await s.context.db.select().from(toolEffects).where(eq(toolEffects.runId, s.runId));
  expect(effects.filter((e) => e.action === "publish_branch").map((e) => e.state)).toContain("done");
  // Published, its pack no longer counts.
  expect(await used()).toBe(before);
  expect(await s.publish({ repository: "acme/api", branch: "dispand/hello", staged: rows[0]!.id })).toMatchObject({
    result: { isError: true, text: expect.stringContaining("isn't staged") },
  });

  // Staged on the branch's tip, then the branch moved on the host: nothing lands.
  writeFileSync(join(dir, "README.md"), "third\n");
  git(dir, ...ident, "commit", "-qam", "Third");
  expect((await gitAsync(dir, "-c", auth, "fetch", "-q", "origin")).ok).toBe(true);
  expect((await push("HEAD:refs/heads/dispand/hello")).out).toContain("Dispand staged 1 commit");
  const moved = join(s.work, "moved");
  git(s.work, "clone", "-q", join(s.upstream.root, "acme", "api.git"), moved);
  git(moved, "checkout", "-q", "dispand/hello");
  writeFileSync(join(moved, "other.txt"), "theirs\n");
  git(moved, "add", ".");
  git(moved, "commit", "-qm", "Theirs");
  git(moved, "push", "-q", "origin", "dispand/hello");
  const theirs = onHost("refs/heads/dispand/hello");
  const [third] = await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId));
  // Pushed by someone else on the host: the record still names what Dispand pushed.
  expect(await published()).toEqual([record]);
  // Only the staging the call names, as approved; and only the name that is written to.
  expect(third!.id).not.toBe(rows[0]!.id);
  expect(await s.publish({ repository: "acme/api.git", branch: "dispand/hello", staged: third!.id })).toMatchObject({ result: { isError: true } });
  // The branch became the default one since it was staged: refused.
  const hostGit = join(s.upstream.root, "acme", "api.git");
  git(hostGit, "symbolic-ref", "HEAD", "refs/heads/dispand/hello");
  expect(await s.publish({ repository: "acme/api", branch: "dispand/hello", staged: third!.id })).toMatchObject({
    result: { isError: true, text: expect.stringContaining("default branch") },
  });
  // No default branch told, as an empty repository's: neither published nor staged.
  git(hostGit, "symbolic-ref", "HEAD", "refs/heads/unborn");
  expect(await s.publish({ repository: "acme/api", branch: "dispand/hello", staged: third!.id })).toMatchObject({
    result: { isError: true, text: expect.stringContaining("no default branch") },
  });
  expect((await push("HEAD:refs/heads/dispand/other")).out).toContain("no default branch yet");
  git(hostGit, "symbolic-ref", "HEAD", "refs/heads/main");
  expect(await s.publish({ repository: "acme/api", branch: "dispand/hello", staged: third!.id })).toMatchObject({
    result: { isError: true, text: expect.stringContaining("changed on the host") },
  });
  expect(onHost("refs/heads/dispand/hello")).toBe(theirs);

  // A branch grown from another one than the default, changing a file only that one holds: git sends whole objects
  // (`no-thin`), so no delta needs a base Dispand wasn't told of, and the card counts from that branch.
  git(moved, "checkout", "-q", "-b", "release", "origin/main");
  writeFileSync(join(moved, "data.txt"), Array.from({ length: 3000 }, (_, i) => `row ${i} of the release data\n`).join(""));
  git(moved, "add", ".");
  git(moved, "commit", "-qm", "Release data");
  git(moved, "push", "-q", "origin", "release");
  expect((await gitAsync(dir, "-c", auth, "fetch", "-q", "origin")).ok).toBe(true);
  git(dir, "checkout", "-q", "-b", "dispand/rel", "origin/release");
  writeFileSync(join(dir, "data.txt"), readFileSync(join(dir, "data.txt"), "utf8") + "one more row\n");
  git(dir, ...ident, "commit", "-qam", "One more row");
  expect((await push("HEAD:refs/heads/dispand/rel")).out).toContain("Dispand staged 1 commit (1 file changed) for dispand/rel");
  const [rel] = await s.context.db
    .select()
    .from(stagedPushes)
    .where(and(eq(stagedPushes.runId, s.runId), eq(stagedPushes.branch, "dispand/rel")));
  expect(rel!.base).toBe(onHost("refs/heads/release"));

  // Ten pushes wait at most for a Job: an eleventh branch is refused, and its pack isn't kept.
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) expect((await push(`HEAD:refs/heads/dispand/more-${n}`)).out).toContain("Dispand staged");
  expect((await push("HEAD:refs/heads/dispand/more-9")).out).toContain("this Job has 10 pushes waiting");
  expect(await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId))).toHaveLength(10);

  // The floors: not the default branch, one branch at a time, branches only.
  expect((await push("HEAD:refs/heads/main")).out).toContain("default branch");
  // No delete: the gateway doesn't offer it, so git doesn't send one.
  expect((await push(":refs/heads/dispand/hello")).ok).toBe(false);
  expect((await gitAsync(dir, "-c", auth, "push", "origin", "HEAD:refs/heads/a", "HEAD:refs/heads/b")).out).toContain("push one branch at a time");
  expect((await push("HEAD:refs/tags/v1")).out).toContain("branches only");
  // Its tool's token changed since it was staged: what one account staged isn't published with another.
  await call(router.tools.update, { id: s.toolId, headers: { authorization: "Bearer ghp_other456" } }, { context: s.context });
  expect(await s.publish({ repository: "acme/api", branch: "dispand/hello", staged: third!.id })).toMatchObject({
    result: { isError: true, text: expect.stringContaining("credential changed") },
  });
});

test("a push whose body never ends takes no staging slot, is cut at its own deadline, and counts in its workspace's room", async () => {
  const s = await setup();
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  const dir = join(s.work, "mine");
  const remote = `${s.url}/git/job/github.com/acme/api.git`;
  const auth = `http.extraHeader=Authorization: Bearer ${s.token}`;
  expect((await gitAsync(s.work, "-c", auth, "clone", "-q", remote, dir)).ok).toBe(true);
  writeFileSync(join(dir, "README.md"), "hello from the agent\n");
  git(dir, "-c", "user.name=Agent", "-c", "user.email=agent@example.com", "commit", "-qam", "Say hello");
  const was = PUSH_LIMITS.uploadMs;
  PUSH_LIMITS.uploadMs = 3000;
  onTestFinished(() => void (PUSH_LIMITS.uploadMs = was));
  // As many stalled uploads as the install has slots, each read by the gateway before the real push starts.
  const app = { ...s.context, gitHosts: { "github.com": s.upstream.url }, gitApi: s.api.url };
  const reading: Promise<void>[] = [];
  const stalled = [1, 2].map(() => {
    let read!: () => void;
    reading.push(new Promise<void>((resolve) => (read = resolve)));
    const body = new ReadableStream<Uint8Array>({ pull: () => (read(), new Promise<void>(() => undefined)) }, { highWaterMark: 0 });
    return handleGitGateway(
      new Request("http://gateway/git/job/github.com/acme/api.git/git-receive-pack", {
        method: "POST",
        headers: { authorization: `Bearer ${s.token}`, "content-type": "application/x-git-receive-pack-request", "content-length": "1000" },
        body,
        duplex: "half",
      }),
      app,
    );
  });
  await Promise.all(reading);
  const post = (length: string | null, body: ReadableStream<Uint8Array> | Uint8Array) =>
    handleGitGateway(
      new Request("http://gateway/git/job/github.com/acme/api.git/git-receive-pack", {
        method: "POST",
        headers: { authorization: `Bearer ${s.token}`, ...(length ? { "content-length": length } : {}) },
        body,
        duplex: "half",
      }),
      app,
    );
  // The room they hold counts: one more announced as large as a push may be, or announcing nothing (room for the largest),
  // is past the workspace's share; a body longer than it announced is cut there.
  expect((await post(String(PUSH_LIMITS.packBytes + 1024 * 1024), new ReadableStream<Uint8Array>())).status).toBe(503);
  expect((await post(null, new ReadableStream<Uint8Array>())).status).toBe(503);
  expect((await post("10", new Uint8Array(20))).status).toBe(413);
  const pushed = await gitAsync(dir, "-c", auth, "push", "origin", "HEAD:refs/heads/dispand/hello");
  expect(pushed.out).toContain("(staged: call publish_branch)");
  for (const answer of await Promise.all(stalled)) {
    expect(answer.status).toBe(408);
    expect(await answer.text()).toContain("didn't arrive");
  }
});

test("a branch Dispand published for this agent may be replaced by a rebased push, only while it is still at what Dispand pushed", async () => {
  const s = await setup();
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  const dir = join(s.work, "rebased");
  const remote = `${s.url}/git/job/github.com/acme/api.git`;
  const auth = `http.extraHeader=Authorization: Bearer ${s.token}`;
  expect((await gitAsync(s.work, "-c", auth, "clone", "-q", remote, dir)).ok).toBe(true);
  const ident = ["-c", "user.name=Agent", "-c", "user.email=agent@example.com"];
  const hostGit = join(s.upstream.root, "acme", "api.git");
  const onHost = (ref: string) => spawnSync("git", ["--git-dir", hostGit, "rev-parse", ref]).stdout.toString().trim();
  const stagedId = async () => (await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId)))[0]!;
  const forced = () => gitAsync(dir, "-c", auth, "push", "--force", "origin", "HEAD:refs/heads/dispand/hello");
  git(dir, "checkout", "-q", "-b", "dispand/hello");
  writeFileSync(join(dir, "README.md"), "hello from the agent\n");
  git(dir, ...ident, "commit", "-qam", "Say hello");
  expect((await forced()).out).toContain("Dispand staged 1 commit");
  const first = await stagedId();
  const published = await s.publish({ repository: "acme/api", branch: "dispand/hello", staged: first.id, pull_request: { base: "main", title: "Say hello" } });
  expect(published).toMatchObject({ result: { isError: false } });
  const oldTip = onHost("refs/heads/dispand/hello");
  const oldMain = onHost("refs/heads/main");

  // main moves on; the agent rebases onto it and pushes with --force.
  const other = join(s.work, "other");
  git(s.work, "clone", "-q", hostGit, other);
  writeFileSync(join(other, "other.txt"), "on main\n");
  git(other, "add", ".");
  git(other, ...ident, "commit", "-qm", "Main moves");
  git(other, "push", "-q", "origin", "HEAD:main");
  expect((await gitAsync(dir, "-c", auth, "fetch", "-q", "origin")).ok).toBe(true);
  git(dir, ...ident, "rebase", "-q", "origin/main");
  // GitHub doesn't say where its pull request merges into: nothing is staged.
  expect((await forced()).out).toContain("couldn't be read to compare the branch with what it replaces");
  s.api.answers.set("/repos/acme/api/pulls/7", { state: "open", base: { ref: "main" } });
  s.api.answers.set(`/repos/acme/api/compare/main...${oldTip}`, { merge_base_commit: { sha: oldMain }, ahead_by: 1 });
  expect((await forced()).out).toContain("Dispand staged 1 commit");
  const rebased = await stagedId();
  // The card counts from main, never from what it replaces, and says the changes are the same.
  expect(rebased.summary).toMatchObject({
    commitCount: 1,
    commits: [{ subject: "Say hello" }],
    replaces: { sha: oldTip, commits: 1, onto: "main", differs: [] },
  });
  expect(rebased.summary.files.map((f) => f.path)).toEqual(["README.md"]);
  const stagings = await s.context.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.jobId, s.runId), eq(audit.action, "tool.pushStaged")));
  expect(stagings.map((r) => r.details)).toContainEqual(expect.objectContaining({ stagedPushId: rebased.id, commits: 1, replacesCommits: 1 }));
  // A check of the branch reads the rebased push Dispand keeps, not what it published, which the host still has.
  expect(await checkedCommit(s, "dispand/hello", "req_rebased")).toBe(rebased.newSha);
  expect(onHost("refs/heads/dispand/hello")).toBe(oldTip);

  // Changed as well as rebased: the card names the file whose changes differ.
  writeFileSync(join(dir, "README.md"), "hello, rewritten\n");
  git(dir, ...ident, "commit", "-q", "--amend", "-am", "Say hello");
  expect((await forced()).out).toContain("Dispand staged 1 commit");
  expect((await stagedId()).summary.replaces).toMatchObject({ differs: ["README.md"] });

  // Published: exactly that lands, over the commit Dispand pushed, and the record follows.
  const head = git(dir, "rev-parse", "HEAD").out.trim();
  expect(await s.publish({ repository: "acme/api", branch: "dispand/hello", staged: (await stagedId()).id })).toMatchObject({ result: { isError: false } });
  expect(onHost("refs/heads/dispand/hello")).toBe(head);
  // Its Job's proof keeps each branch it published, at the commit GitHub, read back, has.
  const publishedProof = async () =>
    ((await s.context.db.select({ proof: runs.proof }).from(runs).where(eq(runs.id, s.runId)))[0]!.proof ?? []).flatMap((p) =>
      p.kind === "published" ? [{ branch: p.branch, sha: p.sha, confirmed: p.confirmed }] : [],
    );
  expect((await publishedProof()).at(-1)).toEqual({ branch: "dispand/hello", sha: head, confirmed: true });
  expect(await s.context.db.select({ sha: publishedBranches.sha, pullRequest: publishedBranches.pullRequest }).from(publishedBranches)).toEqual([
    { sha: head, pullRequest: 7 },
  ]);

  // Someone else pushes on top: the branch isn't replaced over their commit.
  git(other, "fetch", "-q", "origin");
  git(other, "checkout", "-q", "-b", "theirs", "origin/dispand/hello");
  writeFileSync(join(other, "theirs.txt"), "theirs\n");
  git(other, "add", ".");
  git(other, ...ident, "commit", "-qm", "Theirs");
  git(other, "push", "-q", "origin", "HEAD:dispand/hello");
  expect((await gitAsync(dir, "-c", auth, "fetch", "-q", "origin")).ok).toBe(true);
  git(dir, ...ident, "commit", "-q", "--amend", "-m", "Say hello again");
  expect((await forced()).out).toContain("Someone else pushed to dispand/hello since Dispand published it");

  // A branch Dispand never published: a push must be a fast-forward of it.
  git(other, "push", "-q", "origin", "HEAD:refs/heads/theirs");
  expect((await gitAsync(dir, "-c", auth, "fetch", "-q", "origin")).ok).toBe(true);
  expect((await gitAsync(dir, "-c", auth, "push", "--force", "origin", "HEAD:refs/heads/theirs")).out).toContain("isn't a fast-forward of the branch");
});

test("the default branch takes an agent's pushes only once a person lets it: alone, as a fast-forward, while still allowed", async () => {
  const s = await setup();
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  const dir = join(s.work, "main");
  const auth = `http.extraHeader=Authorization: Bearer ${s.token}`;
  expect((await gitAsync(s.work, "-c", auth, "clone", "-q", `${s.url}/git/job/github.com/acme/api.git`, dir)).ok).toBe(true);
  const ident = ["-c", "user.name=Agent", "-c", "user.email=agent@example.com"];
  const onHost = (ref: string) =>
    spawnSync("git", ["--git-dir", join(s.upstream.root, "acme", "api.git"), "rev-parse", ref])
      .stdout.toString()
      .trim();
  const push = (force = false) => gitAsync(dir, "-c", auth, "push", ...(force ? ["--force"] : []), "origin", "HEAD:refs/heads/main");
  const allow = (on: boolean) => call(router.agents.setPushDefaultBranch, { agentId: s.agentId, on }, { context: s.context });
  const staged = async () => (await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId)))[0]!;
  writeFileSync(join(dir, "README.md"), "straight to main\n");
  git(dir, ...ident, "commit", "-qam", "Straight to main");
  // Off by default: refused, nothing staged.
  expect((await push()).out).toContain("that's the repository's default branch");
  expect(await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId))).toEqual([]);
  await allow(true);
  expect((await push()).out).toContain("Dispand staged 1 commit (1 file changed) for main");
  const row = await staged();
  expect(row.summary.defaultBranch).toBe(true);
  const [audited] = await s.context.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.jobId, s.runId), eq(audit.action, "tool.pushStaged")));
  expect(audited!.details).toMatchObject({ stagedPushId: row.id, defaultBranch: true });
  // Alone: no pull request from it, no stack on it.
  expect(await s.publish({ repository: "acme/api", branch: "main", staged: row.id, pull_request: { base: "release", title: "No" } })).toMatchObject({
    result: { isError: true, text: expect.stringContaining("without `pull_request`") },
  });
  expect(
    await s.publish({
      repository: "acme/api",
      stack: [
        { branch: "main", staged: row.id },
        { branch: "dispand/x", staged: "push_01JZ0000000000000000000000" },
      ],
    }),
  ).toMatchObject({ result: { isError: true } });
  // Turned off since it was staged: it doesn't land.
  const before = onHost("refs/heads/main");
  await allow(false);
  expect(await s.publish({ repository: "acme/api", branch: "main", staged: row.id })).toMatchObject({
    result: { isError: true, text: expect.stringContaining("a person turned that off") },
  });
  expect(onHost("refs/heads/main")).toBe(before);
  await allow(true);
  expect(await s.publish({ repository: "acme/api", branch: "main", staged: row.id })).toMatchObject({ result: { isError: false } });
  expect(onHost("refs/heads/main")).toBe(row.newSha);
  // Published by this agent, it is still never replaced: a rewritten history is refused, and nothing is staged.
  // Main's old tip stays on the host as another branch, so the rewrite's objects are all there and only its history counts.
  spawnSync("git", ["--git-dir", join(s.upstream.root, "acme", "api.git"), "update-ref", "refs/heads/old", before]);
  git(dir, ...ident, "commit", "-q", "--amend", "-m", "Rewritten");
  expect((await push(true)).out).toContain("isn't a fast-forward of the branch");
  expect(await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId))).toEqual([]);
  expect(onHost("refs/heads/main")).toBe(row.newSha);
});

test("a stack is published as one: every branch lands or none does, then its pull requests open bottom first, each against the branch below", async () => {
  const s = await setup();
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  const dir = join(s.work, "stacked");
  const remote = `${s.url}/git/job/github.com/acme/api.git`;
  const auth = `http.extraHeader=Authorization: Bearer ${s.token}`;
  expect((await gitAsync(s.work, "-c", auth, "clone", "-q", remote, dir)).ok).toBe(true);
  const ident = ["-c", "user.name=Agent", "-c", "user.email=agent@example.com"];
  const hostGit = join(s.upstream.root, "acme", "api.git");
  const onHost = (ref: string) => spawnSync("git", ["--git-dir", hostGit, "rev-parse", "--verify", "-q", ref]).stdout.toString().trim();
  const staged = async (branch: string) =>
    (
      await s.context.db
        .select()
        .from(stagedPushes)
        .where(and(eq(stagedPushes.runId, s.runId), eq(stagedPushes.branch, branch)))
    )[0]!;
  git(dir, "checkout", "-q", "-b", "dispand/a");
  writeFileSync(join(dir, "a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, ...ident, "commit", "-qm", "Add a");
  expect((await gitAsync(dir, "-c", auth, "push", "origin", "HEAD:refs/heads/dispand/a")).out).toContain("Dispand staged 1 commit");
  const tipA = git(dir, "rev-parse", "HEAD").out.trim();
  git(dir, "checkout", "-q", "-b", "dispand/b");
  writeFileSync(join(dir, "b.txt"), "b\n");
  git(dir, "add", ".");
  git(dir, ...ident, "commit", "-qm", "Add b");
  expect((await gitAsync(dir, "-c", auth, "push", "origin", "HEAD:refs/heads/dispand/b")).out).toContain("Dispand staged 2 commits");
  const tipB = git(dir, "rev-parse", "HEAD").out.trim();
  const [a, b] = [await staged("dispand/a"), await staged("dispand/b")];
  // Each branch of the stack is checked on its own staged commit, the upper one on the lower's commits too.
  expect(await checkedCommit(s, "dispand/a", "req_a")).toBe(tipA);
  expect(await checkedCommit(s, "dispand/b", "req_b")).toBe(tipB);
  const stack = (prB: Record<string, unknown> = { title: "B" }) => ({
    repository: "acme/api",
    stack: [
      { branch: "dispand/a", staged: a.id, pull_request: { base: "main", title: "A" } },
      { branch: "dispand/b", staged: b.id, pull_request: prB },
    ],
  });

  // One card, each branch its own section, the upper pull request against the branch below.
  const card = await publishCard(s.context.db, {
    runId: s.runId,
    payload: { kind: "permission", input: stack() },
    about: { action: PUBLISH_BRANCH, toolId: s.toolId },
  });
  expect(card).toMatchObject({
    stack: [
      { branch: "dispand/a", newSha: tipA, pullRequest: { base: "main", title: "A" } },
      { branch: "dispand/b", newSha: tipB, pullRequest: { base: "dispand/a", title: "B" } },
    ],
  });
  // What a stack can't be: refused before anything is read.
  expect(await s.publish(stack({ title: "B", base: "main" }))).toMatchObject({
    result: { isError: true, text: expect.stringContaining("goes against the branch below it, dispand/a") },
  });
  expect(
    await s.publish({
      repository: "acme/api",
      stack: [
        { branch: "dispand/a", staged: a.id },
        { branch: "dispand/a", staged: b.id },
      ],
    }),
  ).toMatchObject({ result: { isError: true, text: expect.stringContaining("appears once") } });

  // dispand/b appeared on the host since it was staged: nothing lands, dispand/a included, and the stagings stay.
  const other = join(s.work, "other");
  git(s.work, "clone", "-q", hostGit, other);
  git(other, "push", "-q", "origin", "HEAD:refs/heads/dispand/b");
  expect(await s.publish(stack())).toMatchObject({
    result: { isError: true, text: expect.stringContaining("Nothing was pushed, because of dispand/b. The branch changed on the host") },
  });
  expect(onHost("refs/heads/dispand/a")).toBe("");
  expect(await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId))).toHaveLength(2);
  expect(s.api.seen).toEqual([]);

  // Gone again: both land, then the pull requests open bottom first; one GitHub refuses leaves the branches pushed.
  git(other, "push", "-q", "origin", ":refs/heads/dispand/b");
  s.api.refuses.add("dispand/b");
  expect(await s.publish(stack())).toMatchObject({
    result: {
      isError: true,
      text: [
        "Pushed 1 commit to dispand/a of acme/api: https://github.com/acme/api/tree/dispand/a.",
        "Pushed 2 commits to dispand/b of acme/api: https://github.com/acme/api/tree/dispand/b.",
        "Opened pull request #7 from dispand/a: https://github.com/acme/api/pull/7",
        "The pull request of dispand/b wasn't opened: GitHub refused it (a pull request from this branch may exist already, or the base branch doesn't).",
      ].join("\n"),
    },
  });
  expect([onHost("refs/heads/dispand/a"), onHost("refs/heads/dispand/b")]).toEqual([tipA, tipB]);
  // Its Job's proof keeps each branch it published, at the commit GitHub, read back, has.
  const publishedProof = async () =>
    ((await s.context.db.select({ proof: runs.proof }).from(runs).where(eq(runs.id, s.runId)))[0]!.proof ?? []).flatMap((p) =>
      p.kind === "published" ? [{ branch: p.branch, sha: p.sha, confirmed: p.confirmed }] : [],
    );
  expect(await publishedProof()).toEqual([
    { branch: "dispand/a", sha: tipA, confirmed: true },
    { branch: "dispand/b", sha: tipB, confirmed: true },
  ]);
  expect(s.api.seen.map((r) => r.body)).toEqual([
    { title: "A", head: "dispand/a", base: "main", body: "", draft: false },
    { title: "B", head: "dispand/b", base: "dispand/a", body: "", draft: false },
  ]);
  expect(await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId))).toEqual([]);
  const records = await s.context.db
    .select({ branch: publishedBranches.branch, sha: publishedBranches.sha, pullRequest: publishedBranches.pullRequest })
    .from(publishedBranches);
  expect(records.toSorted((x, y) => x.branch.localeCompare(y.branch))).toEqual([
    { branch: "dispand/a", sha: tipA, pullRequest: 7 },
    { branch: "dispand/b", sha: tipB, pullRequest: null },
  ]);
});

test("a lost answer is looked for on GitHub: what it proves settles the call, anything else leaves it uncertain", async () => {
  const s = await setup();
  expect(await s.checkout({ repository: "acme/api" })).toMatchObject({ result: { isError: false } });
  const dir = join(s.work, "lost");
  const remote = `${s.url}/git/job/github.com/acme/api.git`;
  const auth = `http.extraHeader=Authorization: Bearer ${s.token}`;
  expect((await gitAsync(s.work, "-c", auth, "clone", "-q", remote, dir)).ok).toBe(true);
  const ident = ["-c", "user.name=Agent", "-c", "user.email=agent@example.com"];
  const stage = async (branch: string) => {
    git(dir, "checkout", "-q", "-B", branch, "origin/main");
    writeFileSync(join(dir, `${branch.replace("/", "-")}.txt`), `${branch}\n`);
    git(dir, "add", ".");
    git(dir, ...ident, "commit", "-qm", `Add ${branch}`);
    expect((await gitAsync(dir, "-c", auth, "push", "origin", `HEAD:refs/heads/${branch}`)).out).toContain("Dispand staged");
    const [row] = await s.context.db
      .select()
      .from(stagedPushes)
      .where(and(eq(stagedPushes.runId, s.runId), eq(stagedPushes.branch, branch)));
    return row!;
  };
  const listed = (head: string) => `/repos/acme/api/pulls?${new URLSearchParams({ state: "all", head: `acme:${head}`, base: "main" }).toString()}`;
  const now = () => new Date().toISOString();
  // GitHub's list for a branch, given the commit it was staged at.
  const lists = new Map<string, (sha: string) => unknown[]>();
  const lost = async (branch: string, title: string) => {
    const staged = await stage(branch);
    const list = lists.get(branch);
    if (list) s.api.answers.set(listed(branch), list(staged.newSha));
    s.api.loses.add(branch);
    return s.publish({ repository: "acme/api", branch, staged: staged.id, pull_request: { base: "main", title } });
  };
  const uncertain = (called: Awaited<ReturnType<typeof lost>>) =>
    expect(called).toMatchObject({ result: { isError: true, unanswered: true, text: expect.stringContaining("Whether the pull request opened is unknown") } });

  // The pull request's answer is lost, and GitHub lists it as this call's (its title, made since): it opened, and the record keeps its number.
  lists.set("dispand/found", (sha) => [
    { number: 3, html_url: "https://github.com/acme/api/pull/3", title: "Found", created_at: "2026-01-01T00:00:00Z", state: "closed", head: { sha } },
    { number: 8, html_url: "https://github.com/acme/api/pull/8", title: "Found", created_at: now(), state: "open", head: { sha: "f".repeat(40) } },
    { number: 9, html_url: "https://github.com/acme/api/pull/9", title: "Found", created_at: now(), state: "open", head: { sha } },
  ]);
  expect(await lost("dispand/found", "Found")).toMatchObject({
    result: { isError: false, text: expect.stringContaining("Opened pull request #9: https://github.com/acme/api/pull/9") },
  });
  expect(
    await s.context.db.select({ pullRequest: publishedBranches.pullRequest }).from(publishedBranches).where(eq(publishedBranches.branch, "dispand/found")),
  ).toEqual([{ pullRequest: 9 }]);
  const found = (await s.context.db.select().from(publishedBranches).where(eq(publishedBranches.branch, "dispand/found")))[0]!;

  // None listed yet (it may still be opening), only one made before this call, or one of another title (or at another commit, above): whether it opened stays
  // unknown, and the call uncertain, for its agent or a person.
  lists.set("dispand/none", () => []);
  uncertain(await lost("dispand/none", "None"));
  lists.set("dispand/before", (sha) => [
    { number: 4, html_url: "https://github.com/acme/api/pull/4", title: "Before", created_at: "2026-01-01T00:00:00Z", state: "open", head: { sha } },
  ]);
  uncertain(await lost("dispand/before", "Before"));
  lists.set("dispand/other", (sha) => [
    { number: 5, html_url: "https://github.com/acme/api/pull/5", title: "Another", created_at: now(), state: "open", head: { sha } },
  ]);
  uncertain(await lost("dispand/other", "Other"));
  // GitHub's list can't be read: the same.
  uncertain(await lost("dispand/unread", "Unread"));
  expect((await s.context.db.select().from(toolEffects).where(eq(toolEffects.runId, s.runId))).filter((e) => e.state === "uncertain")).toHaveLength(4);

  // A push: landed only when every branch is at what was pushed; a branch still where it was proves nothing, as the host may
  // still be taking the push.
  const hostRemote = `${s.upstream.url}/acme/api.git`;
  const basic = `Basic ${Buffer.from("x-access-token:ghp_secret123").toString("base64")}`;
  const at = found.sha;
  expect(await pushLanded(hostRemote, basic, [{ branch: "dispand/found", newSha: at }])).toBe("landed");
  expect(await pushLanded(hostRemote, basic, [{ branch: "dispand/found", newSha: "0".repeat(40) }])).toBe("unknown");
  expect(
    await pushLanded(hostRemote, basic, [
      { branch: "dispand/found", newSha: at },
      { branch: "dispand/later", newSha: at },
    ]),
  ).toBe("unknown");
  expect(await pushLanded(`${s.upstream.url}/acme/gone.git`, basic, [{ branch: "dispand/found", newSha: at }])).toBe("unknown");

  // The push's own answer lost, though the host took it: the branch, at its commit, proves it landed, which confirms its Job's
  // proof without reading the host again.
  const taken = await stage("dispand/taken");
  s.upstream.loses.push = true;
  expect(await s.publish({ repository: "acme/api", branch: "dispand/taken", staged: taken.id })).toMatchObject({ result: { isError: false } });
  s.upstream.loses.push = false;
  const [run] = await s.context.db.select({ proof: runs.proof }).from(runs).where(eq(runs.id, s.runId));
  expect(run!.proof!.filter((p) => p.kind === "published" && p.branch === "dispand/taken")).toEqual([
    { kind: "published", repository: "acme/api", branch: "dispand/taken", sha: taken.newSha, confirmed: true, at: expect.any(String) },
  ]);
  // Nothing to confirm, or a Job gone since, changes nothing.
  await confirmPublished(s.context.db, s.runId, new Date().toISOString(), []);
  await confirmPublished(s.context.db, "run_gone", new Date().toISOString(), [{ repository: "acme/api", branch: "dispand/taken", sha: taken.newSha }]);
  expect((await s.context.db.select({ proof: runs.proof }).from(runs).where(eq(runs.id, s.runId)))[0]!.proof).toEqual(run!.proof);
});
