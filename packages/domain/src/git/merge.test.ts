import { GIT_RELAY_PROTOCOL } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { createServer } from "node:http";
import { eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { agentToolDecisions, publishedBranches, runners, runs, toolEffects, tools } from "../db/schema.ts";
import { judgeCall, toolingOf } from "../engine/tooling.ts";
import { router } from "../rpc/router.ts";
import { asCli, launchedStep, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { InstalledTools } from "../tools/executor.ts";
import type { ToolConnector } from "../tools/mcp.ts";
import { QUEUE_MERGE } from "./actions.ts";
import { mergeCard } from "./card.ts";
import { countChecks } from "./merge.ts";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);

/** GitHub's GraphQL API as `queue_merge` reads and writes it: pull request #7 of acme/api, from dispand/fix into main. */
async function githubGraphql() {
  const pr = {
    state: "OPEN",
    isDraft: false,
    headRefOid: HEAD,
    baseRefName: "main",
    mergeStateStatus: "CLEAN",
    queued: false,
    queue: true,
    below: 0,
    /** Fork pull requests from a branch named as the base, past the first page. */
    forks: 0,
    /** Where GitHub's answer to the write says it went. */
    wentTo: "main",
    methods: { squash: true, merge: true, rebase: false },
    /** No such pull request; more threads or checks than one read shows; a status GitHub answers the read with. */
    missing: false,
    moreThreads: false,
    moreChecks: false,
    status: 200,
    unresolved: 0,
    contexts: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS", isRequired: true }] as unknown[],
    /** Reads GitHub answered. */
    reads: 0,
  };
  const writes: { query: string; variables: Record<string, unknown>; authorization: string }[] = [];
  /** The next write's answer is lost (a 502, or with `nested` an error deeper in its answer), after GitHub took it when `takes`. */
  const lose = { next: false, takes: false, nested: false, refuses: false };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => (raw += d.toString()));
    req.on("end", () => {
      const { query, variables } = JSON.parse(raw) as { query: string; variables: Record<string, unknown> };
      const json = (body: unknown) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (query.startsWith("mutation")) {
        writes.push({ query, variables, authorization: req.headers.authorization ?? "" });
        if (variables.head !== pr.headRefOid) return json({ errors: [{ message: "Head ref has moved" }] });
        if (lose.refuses)
          return json({ data: { enqueuePullRequest: null }, errors: [{ message: "Pull request is not mergeable", path: ["enqueuePullRequest"] }] });
        if (lose.next) {
          lose.next = false;
          if (lose.takes) pr.queued = true;
          if (lose.nested)
            return json({ data: { enqueuePullRequest: null }, errors: [{ message: "Something went wrong", path: ["enqueuePullRequest", "mergeQueueEntry"] }] });
          return void res.writeHead(502).end();
        }
        if (query.includes("enqueuePullRequest")) {
          pr.queued = true;
          return json({ data: { enqueuePullRequest: { mergeQueueEntry: { pullRequest: { baseRefName: pr.wentTo } } } } });
        }
        pr.state = "MERGED";
        return json({ data: { mergePullRequest: { pullRequest: { baseRefName: pr.wentTo } } } });
      }
      pr.reads++;
      if (pr.status !== 200) return void res.writeHead(pr.status, { "content-type": "application/json" }).end("{}");
      json({
        data: {
          repository: {
            squashMergeAllowed: pr.methods.squash,
            mergeCommitAllowed: pr.methods.merge,
            rebaseMergeAllowed: pr.methods.rebase,
            mergeQueue: pr.queue ? { id: "mq" } : null,
            below: {
              totalCount: 1 + pr.below + pr.forks,
              nodes: [{ isCrossRepository: true }, ...Array.from({ length: pr.below }, () => ({ isCrossRepository: false }))],
            },
            pullRequest: pr.missing
              ? null
              : {
                  id: "PR_7",
                  title: "Fix the login",
                  url: "https://github.com/acme/api/pull/7",
                  state: pr.state,
                  isDraft: pr.isDraft,
                  headRefName: "dispand/fix",
                  headRefOid: pr.headRefOid,
                  baseRefName: pr.baseRefName,
                  isCrossRepository: false,
                  mergeStateStatus: pr.mergeStateStatus,
                  mergeQueueEntry: pr.queued ? { id: "mqe" } : null,
                  reviewThreads: {
                    totalCount: pr.unresolved + (pr.moreThreads ? 101 : 0),
                    nodes: Array.from({ length: pr.unresolved }, () => ({ isResolved: false })),
                  },
                },
            object: { statusCheckRollup: { contexts: { totalCount: pr.contexts.length + (pr.moreChecks ? 101 : 0), nodes: pr.contexts } } },
          },
        },
      });
    });
  });
  const url = await new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`)),
  );
  onTestFinished(() => void server.close());
  return { url, pr, writes, lose };
}

async function setup() {
  const listing: ToolConnector = {
    listActions: async () => [],
    callAction: async () => ({ text: "the server's", isError: false }),
    authorize: async () => null,
    finishAuthorization: async () => undefined,
  };
  const context = { ...(await ownerContext()), tools: listing };
  const api = await githubGraphql();
  const result = await call(router.tools.installFromCatalog, { catalogId: "github", settings: { token: "ghp_secret123" } }, { context });
  if (!("tool" in result)) throw new Error("expected a tool");
  const { runnerId } = await runnerWithClis(context);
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
  const installed = new InstalledTools(context.db, context.secrets, context.tools, undefined, {
    connection: null,
    files: context.files,
    places: { git: "http://127.0.0.1:1", api: api.url },
  });
  const toolId = result.tool.id;
  const merge = async (args: Record<string, unknown>, approved = true, agentId: string | null = agent.id) => {
    const [now] = await context.db.select().from(tools).where(eq(tools.id, toolId));
    return installed.call(now!, { runId, agentId }, QUEUE_MERGE, args, { signal: AbortSignal.timeout(10_000), approved });
  };
  /** Records dispand/fix as published by `agentId` at `sha`, as publish_branch does. */
  const published = (sha = HEAD, agentId: string | null = agent.id) =>
    context.db
      .insert(publishedBranches)
      .values({ id: `pubbr_${sha.slice(0, 6)}`, workspaceId: context.workspaceId, toolId, repository: "acme/api", branch: "dispand/fix", agentId, runId, sha })
      .onConflictDoUpdate({ target: [publishedBranches.toolId, publishedBranches.repository, publishedBranches.branch], set: { agentId, sha } });
  const effects = async () => (await context.db.select().from(toolEffects).where(eq(toolEffects.runId, runId))).map((e) => e.state);
  return { context, api, runId, toolId, agentId: agent.id, merge, published, effects };
}

const ARGS = { repository: "acme/api", pull_request: 7, head: HEAD, base: "main" };

test("checks count the required ones, or all reported when none is required; a running one is pending", () => {
  const run = (conclusion: string | null, isRequired = false, status = "COMPLETED") => ({ __typename: "CheckRun", status, conclusion, isRequired });
  expect(countChecks([])).toEqual({ passed: 0, failed: 0, pending: 0 });
  expect(countChecks([run("SUCCESS"), run("FAILURE"), run("SKIPPED"), run(null, false, "IN_PROGRESS")])).toEqual({ passed: 2, failed: 1, pending: 1 });
  // A failed check nobody requires doesn't count once one is required.
  expect(countChecks([run("SUCCESS", true), run("FAILURE")])).toEqual({ passed: 1, failed: 0, pending: 0 });
  expect(
    countChecks([
      { __typename: "StatusContext", state: "ERROR" },
      { __typename: "StatusContext", state: "PENDING" },
    ]),
  ).toEqual({
    passed: 0,
    failed: 1,
    pending: 1,
  });
});

test("queue_merge always asks: never unasked by a permission, a limit's run-when or a remembered answer, and refused unapproved", async () => {
  const s = await setup();
  // Nothing offers it Run or "run when": the procedures refuse both, and the agent's tools say it always asks.
  const set = (permission: "run" | "ask") =>
    call(router.agents.setToolPermission, { agentId: s.agentId, toolId: s.toolId, action: QUEUE_MERGE, permission }, { context: s.context });
  await expect(set("run")).rejects.toThrow("asks a person before every call");
  await set("ask");
  const listed = await call(router.agents.toolAsk, { id: s.agentId }, { context: s.context });
  const action = listed.find((t) => t.toolId === s.toolId)!.actions.find((a) => a.name === QUEUE_MERGE)!;
  expect(action).toMatchObject({ permission: "ask", alwaysAsks: true });
  const limits = (runWhen: unknown[]) =>
    call(
      router.agents.setToolLimits,
      { agentId: s.agentId, toolId: s.toolId, action: QUEUE_MERGE, schema: action.limits!.schema, runWhen, neverWhen: [] } as never,
      { context: s.context },
    );
  await expect(limits([{ argument: "repository", operator: "oneOf", value: ["acme/api"] }])).rejects.toThrow("asks a person before every call");
  // Nor a poll.
  expect((await call(router.tools.pollable, { id: s.toolId }, { context: s.context }))?.map((a) => a.name)).not.toContain(QUEUE_MERGE);
  await expect(call(router.tools.setPollable, { id: s.toolId, action: QUEUE_MERGE, allowed: true }, { context: s.context })).rejects.toThrow();
  // A Run written some other way (an older archive, a copy) is still never unasked.
  await s.context.db
    .insert(agentToolDecisions)
    .values({ agentId: s.agentId, toolId: s.toolId, action: QUEUE_MERGE, decision: "run" })
    .onConflictDoUpdate({ target: [agentToolDecisions.agentId, agentToolDecisions.toolId, agentToolDecisions.action], set: { decision: "run" } });
  expect(
    (await call(router.agents.toolAsk, { id: s.agentId }, { context: s.context }))
      .find((t) => t.toolId === s.toolId)!
      .actions.find((a) => a.name === QUEUE_MERGE),
  ).toMatchObject({ permission: "ask" });
  const [run] = await s.context.db.select().from(runs).where(eq(runs.id, s.runId));
  const remembered = { allow: [{ kind: "tool" as const, agentId: s.agentId, toolId: s.toolId, action: QUEUE_MERGE, target: "github" }], deny: [] };
  const tooling = await toolingOf(s.context.db, { ...run!, remembered }, s.agentId);
  const tool = tooling.httpTools.find((t) => t.id === s.toolId)!;
  expect(tool.actions.map((a) => a.name)).toContain(QUEUE_MERGE);
  expect(tool.unasked).not.toContain(QUEUE_MERGE);
  expect(judgeCall(tool, QUEUE_MERGE, ARGS).do).toBe("ask");
  // Unapproved, as a Tool step or a poll would call it: nothing is read or sent.
  await s.published();
  expect(await s.merge(ARGS, false)).toMatchObject({ ok: false, error: expect.stringContaining("tools.call.asksEveryTime") });
  expect(s.api.writes).toEqual([]);
});

test("queue_merge merges only a pull request from a branch its agent published, at the approved head and base, through the queue", async () => {
  const s = await setup();
  const refused = async (args: Record<string, unknown>, words: string, agentId?: string | null) => {
    expect(await s.merge(args, true, agentId)).toMatchObject({ ok: true, result: { isError: true, text: expect.stringContaining(words) } });
    expect(s.api.writes).toEqual([]);
  };
  // Not published by Dispand, by another agent, or at another commit.
  await refused(ARGS, "isn't from a branch you published");
  await s.published(HEAD, null);
  await refused(ARGS, "isn't from a branch you published");
  await s.published(OTHER);
  await refused(ARGS, "isn't from a branch you published");
  await s.published();
  // A Tool step's call has no agent.
  await refused(ARGS, "Only an agent's Job", null);
  await refused({ ...ARGS, head: "abc" }, "Give `repository`");
  // The pull request moved since the approval, or was retargeted.
  s.api.pr.headRefOid = OTHER;
  await refused(ARGS, `is at ${OTHER.slice(0, 7)} now`);
  s.api.pr.headRefOid = HEAD;
  await refused({ ...ARGS, base: "release" }, "merges into main now");
  // GitHub's state: a draft, an unresolved thread, a failed or running check, a branch built on another open pull request.
  s.api.pr.isDraft = true;
  await refused(ARGS, "a draft");
  s.api.pr.isDraft = false;
  s.api.pr.unresolved = 2;
  await refused(ARGS, "2 unresolved review thread");
  s.api.pr.unresolved = 0;
  s.api.pr.contexts = [{ __typename: "CheckRun", status: "IN_PROGRESS", conclusion: null, isRequired: true }];
  await refused(ARGS, "haven't finished");
  s.api.pr.contexts = [];
  s.api.pr.below = 1;
  await refused(ARGS, "merge that one first");
  s.api.pr.below = 0;
  // More of them than one read shows: one of this repository's may be among the rest.
  s.api.pr.forks = 30;
  await refused(ARGS, "merge that one first");
  s.api.pr.forks = 0;

  // Queued with the head pinned, by the tool's token; recorded as any call that changes something.
  expect(await s.merge(ARGS)).toMatchObject({ ok: true, result: { isError: false, text: expect.stringContaining("Added #7 to main's merge queue") } });
  expect(s.api.writes).toEqual([
    { query: expect.stringContaining("enqueuePullRequest"), variables: { id: "PR_7", head: HEAD }, authorization: "Bearer ghp_secret123" },
  ]);
  // Refused calls are recorded failed, before anything is sent.
  expect((await s.effects()).sort()).toEqual([...Array<string>(12).fill("failed"), "done"].sort());
  // Asked again once queued: nothing is sent twice.
  expect(await s.merge(ARGS)).toMatchObject({ ok: true, result: { isError: false } });
  expect(s.api.writes).toHaveLength(1);
});

test("without a queue, queue_merge merges only when GitHub says it may merge now, with the repository's method and the head pinned", async () => {
  const s = await setup();
  await s.published();
  s.api.pr.queue = false;
  // Blocked by the branch's rules: an account that may bypass them never merges past them here.
  s.api.pr.mergeStateStatus = "BLOCKED";
  expect(await s.merge(ARGS)).toMatchObject({ result: { isError: true, text: expect.stringContaining("doesn't let #7 merge now (blocked)") } });
  s.api.pr.mergeStateStatus = "CLEAN";
  expect(await s.merge(ARGS)).toMatchObject({ result: { isError: false, text: expect.stringContaining("Merged #7 into main") } });
  expect(s.api.writes).toEqual([
    {
      query: expect.stringContaining("mergePullRequest"),
      variables: { id: "PR_7", head: HEAD, method: "SQUASH", subject: "Fix the login (#7)" },
      authorization: "Bearer ghp_secret123",
    },
  ]);
});

test("a lost answer to queue_merge is settled only by GitHub showing it queued at that head; else the call stays uncertain", async () => {
  const s = await setup();
  await s.published();
  // Taken, answer lost: the look finds it queued at the head.
  Object.assign(s.api.lose, { next: true, takes: true });
  expect(await s.merge(ARGS)).toMatchObject({ result: { isError: false, text: expect.stringContaining("Added #7") } });
  expect(await s.effects()).toEqual(["done"]);

  // Retargeted between the read and the write: said, never reported as the approved merge.
  const r = await setup();
  await r.published();
  r.api.pr.wentTo = "release";
  expect(await r.merge(ARGS)).toMatchObject({ result: { isError: true, text: expect.stringContaining("into release, not main") } });

  const t = await setup();
  await t.published();
  // Lost and not shown: whether it went is unknown, and nothing is sent again.
  Object.assign(t.api.lose, { next: true, takes: false });
  expect(await t.merge(ARGS)).toMatchObject({ result: { isError: true, unanswered: true, text: expect.stringContaining("is unknown") } });
  expect(t.api.writes).toHaveLength(1);
  expect(await t.effects()).toEqual(["uncertain"]);

  // An error deeper in the answer may follow a write that went: looked for as a lost one, never taken as a refusal.
  const u = await setup();
  await u.published();
  Object.assign(u.api.lose, { next: true, takes: false, nested: true });
  expect(await u.merge(ARGS)).toMatchObject({ result: { isError: true, unanswered: true } });
  expect(await u.effects()).toEqual(["uncertain"]);
  // GitHub's refusal of the write itself fails the call.
  const v = await setup();
  await v.published();
  v.api.lose.refuses = true;
  expect(await v.merge(ARGS)).toMatchObject({ result: { isError: true, text: "GitHub didn't merge #7: Pull request is not mergeable" } });
  expect(await v.effects()).toEqual(["failed"]);
});

test("a queue_merge Approval's card shows the pull request as GitHub has it, checked as the call would be", async () => {
  const s = await setup();
  const q = (input: unknown, status = "pending") => ({
    runId: s.runId,
    status,
    payload: { kind: "permission", input },
    about: { action: QUEUE_MERGE, toolId: s.toolId },
  });
  s.api.pr.contexts = [];
  const card = await mergeCard(s.context.db, s.context.secrets, q(ARGS), s.api.url);
  expect(card).toMatchObject({
    repository: "acme/api",
    pullRequest: 7,
    head: HEAD,
    title: "Fix the login",
    way: "queue",
    checks: { passed: 0, failed: 0, pending: 0 },
  });
  // Not published by this agent yet: the card says so before anyone allows it.
  expect(card && "conditions" in card && card.conditions.filter((c) => !c.ok).map((c) => c.key)).toEqual(["ours"]);
  await s.published();
  const again = await mergeCard(s.context.db, s.context.secrets, q(ARGS), s.api.url);
  expect(again && "conditions" in again && again.conditions.every((c) => c.ok)).toBe(true);
  // An answered one, or arguments the call would refuse, has none; GitHub unreachable says so.
  expect(await mergeCard(s.context.db, s.context.secrets, q(ARGS, "answered"), s.api.url)).toBeNull();
  expect(await mergeCard(s.context.db, s.context.secrets, q({ ...ARGS, head: "x" }), s.api.url)).toBeNull();
  expect(await mergeCard(s.context.db, s.context.secrets, q(ARGS), "http://127.0.0.1:1")).toMatchObject({ unread: "unreadable" });
  // Another action, another tool, a run that's gone: none.
  expect(await mergeCard(s.context.db, s.context.secrets, { ...q(ARGS), about: { action: "publish_branch", toolId: s.toolId } }, s.api.url)).toBeNull();
  expect(await mergeCard(s.context.db, s.context.secrets, { ...q(ARGS), about: { action: QUEUE_MERGE, toolId: "tool_gone" } }, s.api.url)).toBeNull();
  expect(await mergeCard(s.context.db, s.context.secrets, { ...q(ARGS), runId: "run_gone" }, s.api.url)).toBeNull();
  // Opened again within the minute: GitHub was read once.
  expect(s.api.pr.reads).toBe(1);
  // A Job whose check passed on another commit than the branch is at now: out of date, without another read.
  expect(again).not.toHaveProperty("outdated");
  const check = (sha: string, passed: boolean) => ({
    ...{ kind: "check" as const, requestId: `req_${sha}`, runnerId: null, repository: "https://github.com/acme/api", branch: "dispand/fix" },
    ...{ sha, passed, startedAt: "2026-01-01T10:00:00.000Z", at: "2026-01-01T10:01:00.000Z" },
  });
  // A check of another branch or repository says nothing of this pull request's.
  await s.context.db
    .update(runs)
    .set({
      proof: [
        { ...check("e".repeat(40), true), branch: "main" },
        { ...check("f".repeat(40), true), repository: "https://github.com/acme/web" },
      ],
    })
    .where(eq(runs.id, s.runId));
  expect(await mergeCard(s.context.db, s.context.secrets, q(ARGS), s.api.url)).not.toHaveProperty("outdated");
  await s.context.db
    .update(runs)
    .set({ proof: [check("c".repeat(40), true), check("d".repeat(40), false)] })
    .where(eq(runs.id, s.runId));
  expect(await mergeCard(s.context.db, s.context.secrets, q(ARGS), s.api.url)).toMatchObject({ outdated: { checked: "c".repeat(40), now: HEAD } });
  await s.context.db
    .update(runs)
    .set({ proof: [check(HEAD, true)] })
    .where(eq(runs.id, s.runId));
  expect(await mergeCard(s.context.db, s.context.secrets, q(ARGS), s.api.url)).not.toHaveProperty("outdated");
  expect(s.api.pr.reads).toBe(1);
  // A pass recorded after the shared read began: read again, so the head shown is never older than the pass.
  await s.context.db
    .update(runs)
    .set({ proof: [{ ...check(HEAD, true), at: new Date(Date.now() + 1000).toISOString() }] })
    .where(eq(runs.id, s.runId));
  await mergeCard(s.context.db, s.context.secrets, q(ARGS), s.api.url);
  expect(s.api.pr.reads).toBe(2);
  // Openings at once share one read.
  await s.context.db
    .update(runs)
    .set({ proof: [check(HEAD, true)] })
    .where(eq(runs.id, s.runId));
  s.api.pr.reads = 0;
  const fresh = { ...ARGS, base: "release" };
  await Promise.all([1, 2, 3].map(() => mergeCard(s.context.db, s.context.secrets, q(fresh), s.api.url)));
  expect(s.api.pr.reads).toBe(1);
  // Asked in a step: the step's agent is the one whose published branch counts.
  const step = await launchedStep(s.context.db, s.runId);
  const inStep = await mergeCard(s.context.db, s.context.secrets, { ...q(ARGS), stepRunId: step.id }, s.api.url);
  expect(inStep && "conditions" in inStep && inStep.conditions.every((c) => c.ok)).toBe(true);
});

test("queue_merge says why for each other state GitHub shows, and merges with the method the repository allows", async () => {
  const s = await setup();
  await s.published();
  const says = async (words: string) =>
    expect(await s.merge(ARGS)).toMatchObject({ ok: true, result: { isError: true, text: expect.stringContaining(words) } });
  s.api.pr.status = 403;
  await says("GitHub answered 403");
  s.api.pr.status = 200;
  s.api.pr.missing = true;
  await says("wasn't found");
  s.api.pr.missing = false;
  s.api.pr.state = "CLOSED";
  await says("is closed");
  s.api.pr.state = "OPEN";
  s.api.pr.moreThreads = true;
  await says("more review threads than Dispand reads");
  s.api.pr.moreThreads = false;
  s.api.pr.moreChecks = true;
  await says("more checks than Dispand reads");
  s.api.pr.moreChecks = false;
  s.api.pr.queue = false;
  s.api.pr.methods = { squash: false, merge: false, rebase: false };
  await says("allows no merge method");
  expect(s.api.writes).toEqual([]);
  s.api.pr.methods = { squash: false, merge: true, rebase: false };
  expect(await s.merge(ARGS)).toMatchObject({ result: { isError: false } });
  expect(s.api.writes[0]?.variables).toMatchObject({ method: "MERGE" });
});
