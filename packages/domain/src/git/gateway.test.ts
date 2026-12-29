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
import { audit, jobRepositories, organizations, questions, runners, runs, stagedPushes, stepRuns, toolEffects, toolSignInAgents, tools } from "../db/schema.ts";
import { seenPrint } from "../agents/tool-ask.ts";
import { toolingOf } from "../engine/tooling.ts";
import { removeRunContent } from "../retention/runs.ts";
import { router } from "../rpc/router.ts";
import { asCli, launchedStep, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { InstalledTools } from "../tools/executor.ts";
import { signInFor } from "../tools/sign-in-for.ts";
import { signInOwn } from "../tools/test-support-own.ts";
import type { ToolConnector } from "../tools/mcp.ts";
import { jobTokenOf } from "../platform/token.ts";
import { CHECKOUT_REPOSITORY, PUBLISH_BRANCH } from "./actions.ts";
import { publishCard } from "./card.ts";
import { GIT_LIMITS, handleGitGateway } from "./gateway.ts";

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
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization ?? "");
    // A host that fails, as one may.
    if (req.url?.includes("/acme/broken.git/")) return void res.writeHead(500).end();
    const url = new URL(req.url!, "http://host");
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
    cgi.stdout.on("end", () => res.end());
  });
  const url = await listen(server);
  onTestFinished(() => void server.close());
  return { url, seen, root };
}

/** GitHub's REST API as `publish_branch` uses it: a pull request opens as number 7, and each request is kept. */
async function githubApi() {
  const seen: { path: string; authorization: string; body: unknown }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => (raw += d.toString()));
    req.on("end", () => {
      seen.push({ path: req.url ?? "", authorization: req.headers.authorization ?? "", body: JSON.parse(raw || "null") });
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ number: 7, html_url: "https://github.com/acme/api/pull/7" }));
    });
  });
  const url = await listen(server);
  onTestFinished(() => void server.close());
  return { url, seen };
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
  const installed = new InstalledTools(context.db, context.secrets, context.tools, undefined, {
    connection: null,
    files: context.files,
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
  const url = await gateway({ ...context, gitHosts: { "github.com": upstream.url } });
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
  return { context, runId, runnerId, agentId: agent.id, work, url, upstream, api, token, checkout, publish, clone, toolId: result.tool.id };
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

test("what the host answers otherwise reaches git as a reason: refused, failed, unreachable, or the Job's bytes spent mid-fetch", async () => {
  const s = await setup();
  for (const repository of ["acme/missing", "acme/broken", "acme/api"]) expect(await s.checkout({ repository })).toMatchObject({ result: { isError: false } });
  expect((await s.clone("acme/missing")).out).toContain("The tool's account can't read acme/missing on github.com.");
  expect((await s.clone("acme/broken")).out).toContain("github.com didn't answer as expected");
  // A host nobody answers at.
  const closed = await gateway({ ...s.context, gitHosts: { "github.com": "http://127.0.0.1:9" } });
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
    result: { isError: true, text: "This GitHub tool is set to read only, so it can't publish a branch." },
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
  });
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

  // Five pushes wait at most for a Job: a sixth branch is refused, and its pack isn't kept.
  for (const n of [1, 2, 3]) expect((await push(`HEAD:refs/heads/dispand/more-${n}`)).out).toContain("Dispand staged");
  expect((await push("HEAD:refs/heads/dispand/more-4")).out).toContain("this Job has 5 pushes waiting");
  expect(await s.context.db.select().from(stagedPushes).where(eq(stagedPushes.runId, s.runId))).toHaveLength(5);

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
