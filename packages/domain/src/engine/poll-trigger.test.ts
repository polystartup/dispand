import { call } from "@orpc/server";
import { asc, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { accessGrants, audit, pollItems, polls, runLimits, runners, runs, tools, triggers, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import type { RunnerHub } from "../runners/hub.ts";
import { runnerWithClis, asCli, ownerContext, personContext, runEnded, inDataBlock } from "../runners/test-support.ts";
import { InstalledTools } from "../tools/executor.ts";
import { pollCaller, type PollCaller } from "../tools/poll.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import type { TriggerConfig } from "../triggers/model.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";
import { MAX_CUT_SHORT, MAX_QUICK_POLLS, MAX_WALK_PAGES, Scheduler, SCHEDULER_TICK_MS } from "./scheduler.ts";
import { createEngine } from "./cli-harness.ts";
import { transientFailure } from "./poll-retry.ts";
import { fakeModel, say, use, type Script } from "../cloud/test-model.ts";
import { plainText, stored, storedText } from "../messages/index.ts";

type Mail = { id: string; subject: string; receivedDateTime?: string };
const MINUTE = 60_000;

/**
 * A fake MCP server whose read-only `list_mail` returns the mailbox (`{ value: [...] }`, as
 * Microsoft Graph does) and records each call's arguments, a `send` that isn't read-only, an
 * agent holding the tool, and schedulers on a clock the test moves.
 */
async function setup() {
  const mailbox: Mail[] = [];
  const calls: Record<string, unknown>[] = [];
  // `list_paged` pages as Graph does: `filter: receivedDateTime ge <time>`, oldest first, `top` a
  // page, the next named in `@odata.nextLink` by its `$skiptoken`. `forever`: a next link on every
  // page; `failAt`: that token's page reports an error; `during`: run before each page.
  const paging: { forever?: boolean; failAt?: string; hasMore?: boolean; during?: (token: string | undefined) => void } = {};
  const server = await startFakeMcp([
    {
      name: "list_mail",
      annotations: { readOnlyHint: true },
      call: (args) => {
        calls.push(args);
        return { content: [{ type: "text", text: JSON.stringify({ value: mailbox }) }] };
      },
    },
    {
      name: "list_paged",
      annotations: { readOnlyHint: true },
      call: (args) => {
        calls.push(args);
        const token = (args.skiptoken ?? args.skip) as string | undefined;
        paging.during?.(token);
        if (token !== undefined && token === paging.failAt) return { content: [{ type: "text", text: "throttled" }], isError: true };
        const since = /^receivedDateTime ge (.+)$/.exec(String(args.filter ?? ""))?.[1] ?? "";
        const matching = mailbox
          .filter((m) => (m.receivedDateTime ?? "") >= since)
          .sort((a, b) => (a.receivedDateTime ?? "").localeCompare(b.receivedDateTime ?? ""));
        const top = Number(args.top ?? 10);
        const offset = token === undefined ? 0 : Number(token.slice("tok-".length));
        const next = offset + top < matching.length || paging.forever ? `https://graph.example.com/v1.0/me/messages?$skiptoken=tok-${offset + top}` : undefined;
        const body = { value: matching.slice(offset, offset + top), ...(next ? { "@odata.nextLink": next } : {}) };
        return { content: [{ type: "text", text: JSON.stringify(body) }], ...(paging.hasMore ? { _meta: { result_has_more: true } } : {}) };
      },
    },
    { name: "send", call: () => ({ content: [{ type: "text", text: "sent" }] }) },
  ]);
  onTestFinished(() => server.close());
  let now = new Date("2026-11-12T09:00:00Z");
  const time = { now: () => now, add: (ms: number) => (now = new Date(now.getTime() + ms)) };
  const context = { ...(await ownerContext()), now: time.now };
  const tool = await call(router.tools.create, { name: "Mail", url: server.url, transport: "streamable-http", headers: {} }, { context });
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds: [tool.id] }, { context });
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter);
  onTestFinished(() => engine.stop());
  const runnerCalls: unknown[] = [];
  // A runner whose `mail` server answers like the fake one, refusing a call while one to the same tool is under way, as runners do.
  const calling = new Set<string>();
  const during: { call?: () => Promise<unknown>; hasMore?: boolean; error?: string } = {};
  const hub: Pick<RunnerHub, "call"> = {
    call: async (_runnerId, msg) => {
      runnerCalls.push(msg);
      await during.call?.();
      if (during.error !== undefined) return { type: "tool.called", requestId: msg.requestId, error: during.error };
      const tool = JSON.stringify(msg.tool);
      if (calling.has(tool)) return { type: "tool.called", requestId: msg.requestId, error: "busy" };
      calling.add(tool);
      await new Promise((resolve) => setTimeout(resolve, 20));
      calling.delete(tool);
      return {
        type: "tool.called",
        requestId: msg.requestId,
        content: [{ type: "text", text: JSON.stringify({ value: mailbox }) }],
        ...(during.hasMore ? { hasMore: true } : {}),
      };
    },
  };
  const caller = pollCaller(new InstalledTools(context.db, context.secrets, context.tools), hub);
  const scheduler = (polls: PollCaller = caller) => new Scheduler(context.db, engine, { now: time.now, polls });
  const watch = (config: Partial<Extract<TriggerConfig, { kind: "poll" }>> = {}, extra: { rateCap?: number } = {}) =>
    call(
      router.triggers.create,
      {
        agentId: clerk.id,
        name: "New mail",
        instructions: "Triage this mail.",
        ...extra,
        config: {
          kind: "poll",
          toolId: tool.id,
          action: "list_mail",
          arguments: { filter: "receivedDateTime gt {{lastPoll}}" },
          itemsPath: "value",
          idPath: "id",
          interval: 300,
          ...config,
        },
      },
      { context },
    );
  const itemsOf = (triggerId: string) =>
    context.db.select().from(pollItems).where(eq(pollItems.triggerId, triggerId)).orderBy(asc(pollItems.firstSeen), asc(pollItems.itemId));
  const pollsOf = (triggerId: string) => context.db.select().from(polls).where(eq(polls.triggerId, triggerId)).orderBy(asc(polls.at));
  const jobsOf = (triggerId: string) => context.db.select().from(runs).where(eq(runs.triggerId, triggerId)).orderBy(asc(runs.createdAt));
  return {
    context,
    mailbox,
    paging,
    calls,
    tool,
    clerk,
    harness,
    adapter,
    engine,
    runnerCalls,
    during,
    caller,
    scheduler,
    watch,
    itemsOf,
    pollsOf,
    jobsOf,
    time,
  };
}

test("the first poll records what exists and starts nothing; a new item starts one Job whose prompt holds it; one seen before starts none", async () => {
  const s = await setup();
  const scheduler = s.scheduler();
  const trigger = await s.watch();
  s.mailbox.push({ id: "m1", subject: "Hello" }, { id: "m2", subject: "Invoice" });
  const first = s.time.now();
  expect(await scheduler.tick()).toEqual([]);
  expect((await s.itemsOf(trigger.id)).map((i) => [i.itemId, i.status])).toEqual([
    ["m1", "baseline"],
    ["m2", "baseline"],
  ]);
  expect(await s.pollsOf(trigger.id)).toMatchObject([{ status: "baseline", found: 2, fresh: 2 }]);
  // Not due again before its interval.
  s.time.add(MINUTE);
  expect(await scheduler.tick()).toEqual([]);
  expect(s.calls).toHaveLength(1);

  s.time.add(4 * MINUTE);
  const second = s.time.now();
  s.mailbox.push({ id: "m3", subject: "Contract" });
  const [runId, ...rest] = await scheduler.tick();
  expect(runId).toBeDefined();
  expect(rest).toEqual([]);
  // `{{lastPoll}}`: when the newest recorded item was found, the baseline's poll.
  expect(s.calls[1]).toEqual({ filter: `receivedDateTime gt ${first.toISOString()}` });
  const prompt = s.adapter.starts[0]!.start.prompt;
  expect(prompt).toContain("Triage this mail.");
  // The item, and its id (which the polled result names), are the mail's sender's: each in a data block.
  expect(prompt).toContain("The item that started this Job:");
  expect(prompt).toMatch(inDataBlock("m3"));
  expect(prompt).toMatch(inDataBlock(JSON.stringify({ id: "m3", subject: "Contract" })));
  expect(prompt).not.toContain("Invoice");
  const [job] = await s.jobsOf(trigger.id);
  expect(job!.cause).toEqual({ kind: "poll", triggerId: trigger.id, itemId: "m3", depth: 0 });
  expect((await s.itemsOf(trigger.id)).find((i) => i.itemId === "m3")).toMatchObject({ status: "started", runId });

  s.time.add(5 * MINUTE);
  expect(await scheduler.tick()).toEqual([]);
  expect(await s.jobsOf(trigger.id)).toHaveLength(1);
  // Moved to the poll that recorded m3; the poll that found nothing new doesn't move it.
  expect(s.calls[2]).toEqual({ filter: `receivedDateTime gt ${second.toISOString()}` });
  s.time.add(5 * MINUTE);
  await scheduler.tick();
  expect(s.calls[3]).toEqual({ filter: `receivedDateTime gt ${second.toISOString()}` });
  expect((await call(router.triggers.get, { id: trigger.id }, { context: s.context })).lastPolls[0]).toMatchObject({ status: "polled", found: 3, fresh: 0 });
});

/** A cloud agent with the mail tool, its model scripted (`fakeModel`), and a poll trigger on new mail for it, with its scheduler. */
async function cloudWatch(s: Awaited<ReturnType<typeof setup>>, ...script: Script[]) {
  const model = fakeModel(...script);
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context: s.context },
  );
  const agent = await call(router.agents.create, { name: "Cloud clerk", harnessId: cloud.id, systemPrompt: "", toolIds: [s.tool.id] }, { context: s.context });
  const engine = createEngine(s.context.db, s.context.hub, s.context.secrets, s.context.dataEvents, { client: model.client });
  onTestFinished(() => engine.stop());
  const trigger = await call(
    router.triggers.create,
    {
      agentId: agent.id,
      name: "New mail",
      instructions: "Triage this mail.",
      config: { kind: "poll", toolId: s.tool.id, action: "list_mail", arguments: {}, itemsPath: "value", idPath: "id", interval: 300 },
    },
    { context: s.context },
  );
  // Saved once more on the test's clock, which stamps its Jobs' items too (`retryPollItem` compares them).
  await call(router.triggers.update, { id: trigger.id, name: trigger.name }, { context: s.context });
  const scheduler = new Scheduler(s.context.db, engine, { now: s.time.now, polls: s.caller });
  // The baseline, then one new mail.
  await scheduler.tick();
  s.time.add(5 * MINUTE);
  s.mailbox.push({ id: "m1", subject: "Hello" });
  return { engine, trigger, scheduler, model };
}

/** A provider turning the call away, asking to wait an hour: past what a session waits, so the Job fails at once. */
const busy: Script = () => {
  throw Object.assign(new Error("busy"), { status: 429, headers: new Headers({ "retry-after": "3600" }) });
};

test("a poll's Job that failed on a provider's error that may pass, before doing anything, hands its item back: three Jobs at most", async () => {
  const s = await setup();
  const { engine, trigger, scheduler } = await cloudWatch(s, busy, busy, busy, say("never"));
  const jobs: string[] = [];
  for (let i = 0; i < 3; i++) {
    const [runId, ...rest] = await scheduler.tick();
    expect(rest).toEqual([]);
    jobs.push(runId!);
    expect(await runEnded(engine, runId!)).toMatchObject({ status: "failed", error: stored("cloud.fail.rateLimited") });
    s.time.add(MINUTE);
  }
  expect(await scheduler.tick()).toEqual([]);
  expect((await s.itemsOf(trigger.id)).map((i) => [i.itemId, i.status, i.runId])).toEqual([["m1", "started", jobs[2]]]);
  const retried = await s.context.db.select().from(audit).where(eq(audit.action, "poll.itemRetried")).orderBy(asc(audit.at));
  expect(retried.map((r) => [r.jobId, r.resourceId, r.details])).toEqual([
    [jobs[0], trigger.id, { triggerId: trigger.id, jobs: 1 }],
    [jobs[1], trigger.id, { triggerId: trigger.id, jobs: 2 }],
  ]);
});

test("a poll's failed Job whose item was handed back isn't run again by hand too: the item is tried by itself, or was", async () => {
  const s = await setup();
  const { engine, scheduler } = await cloudWatch(s, busy, say("Done."), say("never"));
  const rerun = (runId: string) => call(router.jobs.rerun, { runId }, { context: { ...s.context, engine } });
  const [failed] = await scheduler.tick();
  expect(await runEnded(engine, failed!)).toMatchObject({ status: "failed", error: stored("cloud.fail.rateLimited") });
  // Pressed before its automatic try: the item waits for it.
  await expect(rerun(failed!)).rejects.toMatchObject({ data: { key: "jobs.rerunRetrying" } });
  s.time.add(MINUTE);
  const [retried] = await scheduler.tick();
  expect(await runEnded(engine, retried!)).toMatchObject({ status: "succeeded" });
  // Pressed after it: the item was handled.
  await expect(rerun(failed!)).rejects.toMatchObject({ data: { key: "jobs.rerunTaken" } });
});

test("a poll's failed Job isn't run again once its trigger reads another source: the item came from the call it made", async () => {
  const s = await setup();
  const { engine, trigger, scheduler } = await cloudWatch(s, use("not_a_tool", {}), busy, say("never"));
  const [failed] = await scheduler.tick();
  expect(await runEnded(engine, failed!)).toMatchObject({ status: "failed" });
  const config = {
    kind: "poll" as const,
    toolId: s.tool.id,
    action: "list_mail",
    arguments: { folder: "archive" },
    itemsPath: "value",
    idPath: "id",
    interval: 300,
  };
  await s.context.db.update(triggers).set({ config }).where(eq(triggers.id, trigger.id));
  await expect(call(router.jobs.rerun, { runId: failed! }, { context: { ...s.context, engine } })).rejects.toMatchObject({
    data: { key: "jobs.rerunChanged" },
  });
});

test("a poll's Job that called a tool before the provider's error keeps its item: another Job would call it again", async () => {
  const s = await setup();
  const { engine, trigger, scheduler } = await cloudWatch(s, use("not_a_tool", {}), busy, say("never"));
  const [runId] = await scheduler.tick();
  expect(await runEnded(engine, runId!)).toMatchObject({ status: "failed", error: stored("cloud.fail.rateLimited") });
  s.time.add(MINUTE);
  expect(await scheduler.tick()).toEqual([]);
  expect((await s.itemsOf(trigger.id)).map((i) => [i.status, i.runId])).toEqual([["started", runId]]);
});

test("a poll's Job whose trigger was edited while it ran keeps its item: it may read another source now", async () => {
  const s = await setup();
  const edited: Script = async () => {
    await call(router.triggers.update, { id: trigger.id, name: "Mail to triage" }, { context: s.context });
    return busy({} as never);
  };
  const { engine, trigger, scheduler } = await cloudWatch(s, edited, say("never"));
  const [runId] = await scheduler.tick();
  expect(await runEnded(engine, runId!)).toMatchObject({ status: "failed", error: stored("cloud.fail.rateLimited") });
  s.time.add(MINUTE);
  expect(await scheduler.tick()).toEqual([]);
  expect((await s.itemsOf(trigger.id)).map((i) => [i.status, i.runId])).toEqual([["started", runId]]);
});

test("a poll's Job whose item retention emptied while it ran keeps its item: another Job would be told nothing of it", async () => {
  const s = await setup();
  const emptied: Script = async () => {
    await s.context.db.update(pollItems).set({ content: "", contentRemovedAt: s.time.now() }).where(eq(pollItems.triggerId, trigger.id));
    return busy({} as never);
  };
  const { engine, trigger, scheduler } = await cloudWatch(s, emptied, say("never"));
  const [runId] = await scheduler.tick();
  expect(await runEnded(engine, runId!)).toMatchObject({ status: "failed", error: stored("cloud.fail.rateLimited") });
  s.time.add(MINUTE);
  expect(await scheduler.tick()).toEqual([]);
  expect((await s.itemsOf(trigger.id)).map((i) => [i.status, i.runId])).toEqual([["started", runId]]);
});

test("an item handed back is never told under another tool or action, however its trigger came to read one", async () => {
  const s = await setup();
  const { engine, trigger, scheduler } = await cloudWatch(s, busy, say("never"));
  const [runId] = await scheduler.tick();
  await runEnded(engine, runId!);
  expect((await s.itemsOf(trigger.id)).map((i) => i.status)).toEqual(["deferred"]);
  // An edit that raced the hand-back: the action changed, the item still deferred.
  const [row] = await s.context.db.select().from(triggers).where(eq(triggers.id, trigger.id));
  await s.context.db
    .update(triggers)
    .set({ config: { ...(row!.config as Extract<TriggerConfig, { kind: "poll" }>), action: "list_paged" } })
    .where(eq(triggers.id, trigger.id));
  s.time.add(MINUTE);
  expect(await scheduler.tick()).toEqual([]);
  expect((await s.itemsOf(trigger.id)).map((i) => [i.status, i.message])).toEqual([["refused", stored("engine.fire.changed")]]);
});

test("only a cloud provider's rate limit, 408, 409 or 5xx is a failure that may pass", () => {
  expect(transientFailure(stored("cloud.fail.rateLimited"))).toBe(true);
  for (const status of [408, 409, 500, 503, 529]) expect(transientFailure(stored("cloud.fail.providerError", { status })), String(status)).toBe(true);
  for (const status of [400, 404, 422]) expect(transientFailure(stored("cloud.fail.providerError", { status })), String(status)).toBe(false);
  expect(transientFailure(stored("cloud.fail.providerErrorType", { status: 529, type: "overloaded_error" }))).toBe(true);
  expect(transientFailure(stored("cloud.fail.providerErrorType", { status: 400, type: "invalid_request_error" }))).toBe(false);
  expect(transientFailure(stored("cloud.fail.keyRefused"))).toBe(false);
  expect(transientFailure(stored("cloud.fail.unreachableProvider"))).toBe(false);
  // A runner's words, even shaped like a stored message, are plain text.
  expect(transientFailure(plainText(stored("cloud.fail.rateLimited")))).toBe(false);
  expect(transientFailure("Rate limited")).toBe(false);
  expect(transientFailure(null)).toBe(false);
});

test("each poll that ends leaves one Audit row on its trigger, with the new items counted and none of them", async () => {
  const s = await setup();
  const scheduler = s.scheduler();
  const trigger = await s.watch();
  s.mailbox.push({ id: "m1", subject: "Hello" });
  await scheduler.tick();
  s.time.add(5 * MINUTE);
  s.mailbox.push({ id: "m2", subject: "Invoice" }, { id: "m3", subject: "Contract" });
  await scheduler.tick();
  await call(router.tools.setPollable, { id: s.tool.id, action: "list_mail", allowed: false }, { context: s.context });
  s.time.add(5 * MINUTE);
  await scheduler.tick();
  const rows = await s.context.db.select().from(audit).where(eq(audit.action, "poll.run")).orderBy(asc(audit.at), asc(audit.id));
  const common = { triggerId: trigger.id, toolId: s.tool.id, action: "list_mail" };
  expect(rows.map((r) => [r.result, r.details])).toEqual([
    ["ok", { ...common, status: "baseline", found: 1 }],
    ["ok", { ...common, status: "polled", found: 2 }],
    ["ok", { ...common, status: "skipped", found: 0 }],
  ]);
  for (const row of rows)
    expect(row).toMatchObject({
      ownerId: s.context.ownerId,
      actor: { type: "agent", agentId: s.clerk.id },
      actorAgentId: s.clerk.id,
      jobId: null,
      resourceType: "trigger",
      resourceId: trigger.id,
    });
  const serialized = JSON.stringify(rows);
  for (const content of ["Hello", "Invoice", "Contract", "receivedDateTime"]) expect(serialized).not.toContain(content);
});

test("a poll that fails leaves a failed Audit row", async () => {
  const s = await setup();
  const trigger = await s.watch({ itemsPath: "items" });
  await s.scheduler().tick();
  expect(await s.pollsOf(trigger.id)).toMatchObject([{ status: "failed" }]);
  const rows = await s.context.db.select().from(audit).where(eq(audit.action, "poll.run"));
  expect(rows).toMatchObject([{ result: "failed", details: { triggerId: trigger.id, status: "failed", found: 0 } }]);
});

test("a poll whose server asked for a confirmation fails with Dispand's reason, its Audit row saying it was declined", async () => {
  const s = await setup();
  const trigger = await s.watch();
  const declined = stored("tools.fail.confirmUnasked", { host: "mail.example.com" });
  await s.scheduler({ call: async () => ({ ok: false, error: declined, confirmation: "declined" }) }).tick();
  expect(await s.pollsOf(trigger.id)).toMatchObject([{ status: "failed", message: declined }]);
  const rows = await s.context.db.select().from(audit).where(eq(audit.action, "poll.run"));
  expect(rows).toMatchObject([{ result: "failed", details: { triggerId: trigger.id, status: "failed", confirmation: "declined" } }]);
});

test("a trigger is made only on a pollable action of a tool its agent has", async () => {
  const s = await setup();
  await expect(s.watch({ action: "send" })).rejects.toThrow("A poll may not read this action");
  const other = await call(router.agents.create, { name: "Other", harnessId: s.harness.id, systemPrompt: "" }, { context: s.context });
  await expect(
    call(
      router.triggers.create,
      { agentId: other.id, name: "x", instructions: "x", config: { kind: "poll", toolId: s.tool.id, action: "list_mail", idPath: "id" } },
      { context: s.context },
    ),
  ).rejects.toThrow("The agent doesn't have this tool");
});

test("a poll whose owner can't use its tool's account waits for it, calls nothing, and reads again once they may", async () => {
  const s = await setup();
  const scheduler = s.scheduler();
  const trigger = await s.watch();
  await scheduler.tick();
  expect(s.calls).toHaveLength(1);
  // A member's account, restricted to nobody else (Custom isn't open yet: its check lifted, as `access/check.test.ts` does).
  await personContext(s.context, "pat", "member");
  await s.context.db.execute(sql`alter table tools drop constraint if exists tools_access_check`);
  // Put back as 0385 has it, for the tests after this one on this database (account-access.test.ts does the same).
  onTestFinished(async () => {
    await s.context.db.execute(sql`update tools set access = 'workspace' where access <> 'workspace'`);
    await s.context.db.execute(sql`alter table tools add constraint tools_access_check check ("tools"."access" in ('workspace'))`);
  });
  await s.context.db
    .update(tools)
    .set({ ownerId: "pat", access: "custom" as never })
    .where(eq(tools.id, s.tool.id));
  s.time.add(5 * MINUTE);
  expect(await scheduler.tick()).toEqual([]);
  expect(s.calls).toHaveLength(1);
  // It waits for the account, as for its agent (`trigger-hold.test.ts`): nothing is claimed meanwhile.
  expect(await s.pollsOf(trigger.id)).toHaveLength(1);
  await s.context.db.insert(accessGrants).values({
    id: "grant_poll",
    workspaceId: s.context.workspaceId,
    itemType: "account",
    itemId: s.tool.id,
    userId: s.context.ownerId,
    level: "view",
  });
  s.time.add(5 * MINUTE);
  await scheduler.tick();
  expect(s.calls).toHaveLength(2);
  // The Job a new item starts keeps the account as its limit: whoever reads it must use the account too.
  s.mailbox.push({ id: "m9", subject: "New" });
  s.time.add(5 * MINUTE);
  const [runId] = await scheduler.tick();
  const limits = await s.context.db.select({ type: runLimits.itemType, id: runLimits.itemId }).from(runLimits).where(eq(runLimits.runId, runId!));
  expect(limits).toContainEqual({ type: "account", id: s.tool.id });
});

test("a poll whose action an owner unticked, or an agent must now ask before using, is skipped and reported, and calls nothing", async () => {
  const s = await setup();
  const scheduler = s.scheduler();
  const trigger = await s.watch();
  await scheduler.tick();
  expect(s.calls).toHaveLength(1);

  await call(router.tools.setPollable, { id: s.tool.id, action: "list_mail", allowed: false }, { context: s.context });
  s.time.add(5 * MINUTE);
  expect(await scheduler.tick()).toEqual([]);
  expect(s.calls).toHaveLength(1);
  expect((await s.pollsOf(trigger.id)).at(-1)).toMatchObject({ status: "skipped", message: stored("tools.poll.notReadable") });

  await call(router.tools.setPollable, { id: s.tool.id, action: "list_mail", allowed: true }, { context: s.context });
  await call(router.agents.setToolPermission, { agentId: s.clerk.id, toolId: s.tool.id, action: "list_mail", permission: "ask" }, { context: s.context });
  s.time.add(5 * MINUTE);
  s.mailbox.push({ id: "m1", subject: "Hello" });
  expect(await scheduler.tick()).toEqual([]);
  expect(s.calls).toHaveLength(1);
  const view = await call(router.triggers.get, { id: trigger.id }, { context: s.context });
  expect(view.lastPolls[0]).toMatchObject({ status: "skipped", message: stored("tools.poll.notReadable") });
});

test("two schedulers due on one poll call it once", async () => {
  const s = await setup();
  const trigger = await s.watch();
  await Promise.all([s.scheduler().tick(), s.scheduler().tick()]);
  expect(s.calls).toHaveLength(1);
  s.time.add(5 * MINUTE);
  s.mailbox.push({ id: "m1", subject: "Hello" });
  const [a, b] = await Promise.all([s.scheduler().tick(), s.scheduler().tick()]);
  expect([...a, ...b]).toHaveLength(1);
  expect(s.calls).toHaveLength(2);
  expect(await s.jobsOf(trigger.id)).toHaveLength(1);
});

test("a crash between the call and the record calls again and starts no Job twice", async () => {
  const s = await setup();
  const trigger = await s.watch();
  await s.scheduler().tick();
  s.mailbox.push({ id: "m1", subject: "Hello" });
  s.time.add(5 * MINUTE);
  // The call is made, then the process stops before its items are recorded.
  const crashing: PollCaller = {
    call: async (...args) => {
      await s.caller.call(...args);
      throw new Error("process stopped");
    },
  };
  expect(await s.scheduler(crashing).tick()).toEqual([]);
  expect(s.calls).toHaveLength(2);
  expect(await s.itemsOf(trigger.id)).toEqual([]);
  // The next poll calls again and starts the item's Job once.
  s.time.add(5 * MINUTE);
  expect(await s.scheduler().tick()).toHaveLength(1);
  // Its record committed, a poll made again for the same time (its claim lost) starts nothing.
  await s.context.db.update(triggers).set({ nextFireAt: s.time.now() }).where(eq(triggers.id, trigger.id));
  expect(await s.scheduler().tick()).toEqual([]);
  expect(s.calls).toHaveLength(4);
  expect(await s.jobsOf(trigger.id)).toHaveLength(1);
});

test("three items with a cap of one start one Job; the two deferred start an hour apart, though the action no longer returns them", async () => {
  const s = await setup();
  const scheduler = s.scheduler();
  const trigger = await s.watch({}, { rateCap: 1 });
  await scheduler.tick();
  s.mailbox.push({ id: "m1", subject: "a" }, { id: "m2", subject: "b" }, { id: "m3", subject: "c" });
  s.time.add(5 * MINUTE);
  expect(await scheduler.tick()).toHaveLength(1);
  expect((await s.itemsOf(trigger.id)).map((i) => i.status).sort()).toEqual(["deferred", "deferred", "started"]);
  s.mailbox.length = 0;
  s.time.add(30 * MINUTE);
  expect(await scheduler.tick()).toEqual([]);
  s.time.add(31 * MINUTE);
  expect(await scheduler.tick()).toHaveLength(1);
  s.time.add(61 * MINUTE);
  expect(await scheduler.tick()).toHaveLength(1);
  expect((await s.itemsOf(trigger.id)).map((i) => i.status)).toEqual(["started", "started", "started"]);
  const prompts = s.adapter.starts.map((st) => st.start.prompt);
  for (const id of ["m1", "m2", "m3"]) expect(prompts.some((p) => inDataBlock(id).test(p))).toBe(true);
});

test("a runner tool's poll goes through its runner (`hub.call`)", async () => {
  const s = await setup();
  await s.context.db.insert(tools).values({
    id: "tool_runner_mail",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Local mail",
    kind: "runner",
    runnerId: s.harness.runnerId,
    runnerTool: "mail",
    actions: [{ name: "list-mail-messages", description: "Lists.", inputSchema: { type: "object" }, readOnly: true }],
  });
  await call(
    router.agents.update,
    { id: s.clerk.id, name: "Clerk", harnessId: s.harness.id, systemPrompt: "", toolIds: ["tool_runner_mail"] },
    { context: s.context },
  );
  const trigger = await s.watch({ toolId: "tool_runner_mail", action: "list-mail-messages", arguments: { top: 10 } });
  // A second trigger on the same runner tool: its polls wait for the first's, never overlap.
  const other = await s.watch({ toolId: "tool_runner_mail", action: "list-mail-messages", arguments: { top: 5 } });
  const scheduler = s.scheduler();
  await scheduler.tick();
  s.mailbox.push({ id: "m1", subject: "Hello" });
  s.time.add(5 * MINUTE);
  expect(await scheduler.tick()).toHaveLength(2);
  expect(s.runnerCalls).toHaveLength(4);
  expect(s.runnerCalls).toContainEqual(expect.objectContaining({ type: "tool.call", tool: "mail", action: "list-mail-messages", arguments: { top: 10 } }));
  expect(s.calls).toEqual([]);
  expect((await s.itemsOf(trigger.id)).map((i) => [i.itemId, i.status])).toEqual([["m1", "started"]]);
  expect((await s.pollsOf(other.id)).map((p) => p.status)).toEqual(["baseline", "polled"]);
});

test("a result without the list fails the poll with a reason, and records nothing", async () => {
  const s = await setup();
  const trigger = await s.watch({ itemsPath: "items" });
  await s.scheduler().tick();
  expect(await s.pollsOf(trigger.id)).toMatchObject([{ status: "failed", message: stored("tools.poll.noList", { path: "items" }) }]);
  // Still the baseline to come: the next poll that works records only.
  await call(
    router.triggers.update,
    { id: trigger.id, config: { ...(trigger.config as Extract<TriggerConfig, { kind: "poll" }>), itemsPath: "value" } },
    { context: s.context },
  );
  s.mailbox.push({ id: "m1", subject: "Hello" });
  expect(await s.scheduler().tick()).toEqual([]);
  expect((await s.itemsOf(trigger.id)).map((i) => i.status)).toEqual(["baseline"]);
});

test("an agent that loses the tool between dispatch and session start never gets the item", async () => {
  const s = await setup();
  await s.watch();
  await s.scheduler().tick();
  s.mailbox.push({ id: "m1", subject: "Secret" });
  s.time.add(5 * MINUTE);
  // The Job is made, but its session not started yet (as when its runner is offline).
  const [runId] = await s.scheduler().poll();
  await call(router.agents.update, { id: s.clerk.id, name: "Clerk", harnessId: s.harness.id, systemPrompt: "", toolIds: [] }, { context: s.context });
  await s.engine.continueRun(runId!);
  await vi.waitFor(async () => {
    const [run] = await s.context.db.select().from(runs).where(eq(runs.id, runId!));
    expect(run).toMatchObject({ status: "failed", error: stored("engine.fail.scope.poll") });
  });
  expect(s.adapter.starts).toEqual([]);
});

test("items waiting under a trigger's old source are refused when it reads something else, never told under the new one", async () => {
  const s = await setup();
  const scheduler = s.scheduler();
  const trigger = await s.watch({}, { rateCap: 1 });
  await scheduler.tick();
  s.mailbox.push({ id: "m1", subject: "a" }, { id: "m2", subject: "b" });
  s.time.add(5 * MINUTE);
  expect(await scheduler.tick()).toHaveLength(1);
  const config = trigger.config as Extract<TriggerConfig, { kind: "poll" }>;
  await call(router.triggers.update, { id: trigger.id, config: { ...config, arguments: { top: 1 } } }, { context: s.context });
  expect((await s.itemsOf(trigger.id)).find((i) => i.itemId === "m2")).toMatchObject({ status: "refused", message: stored("engine.fire.changed") });
  s.time.add(61 * MINUTE);
  await scheduler.tick();
  expect(await s.jobsOf(trigger.id)).toHaveLength(1);
});

test("a Job reading a poll trigger gets its polls without the ids of the items the tool read", async () => {
  const s = await setup();
  const trigger = await s.watch();
  await s.scheduler().tick();
  s.mailbox.push({ id: "Confidential subject", subject: "x" });
  s.time.add(5 * MINUTE);
  await s.scheduler().tick();
  const [run] = await s.jobsOf(trigger.id);
  expect((await call(router.triggers.get, { id: trigger.id }, { context: s.context })).lastPolls[0]!.items).toHaveLength(1);
  const asJob = { ...s.context, job: { runId: run!.id, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.clerk.id } };
  const seen = await call(router.triggers.get, { id: trigger.id }, { context: asJob });
  expect(seen.lastPolls[0]).toMatchObject({ status: "polled", fresh: 1, items: [] });
  expect(JSON.stringify(await call(router.triggers.list, { agentId: s.clerk.id }, { context: asJob }))).not.toContain("Confidential");
});

async function onRunner(s: Awaited<ReturnType<typeof setup>>) {
  await s.context.db.insert(tools).values({
    id: "tool_runner_mail",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Local mail",
    kind: "runner",
    runnerId: s.harness.runnerId,
    runnerTool: "mail",
    actions: [{ name: "list-mail-messages", description: "Lists.", inputSchema: { type: "object" }, readOnly: true }],
  });
  await call(
    router.agents.update,
    { id: s.clerk.id, name: "Clerk", harnessId: s.harness.id, systemPrompt: "", toolIds: ["tool_runner_mail"] },
    { context: s.context },
  );
}

test("a poll waiting for another of its runner's tool is checked again before its call: unticked meanwhile, it calls nothing", async () => {
  const s = await setup();
  await onRunner(s);
  const a = await s.watch({ toolId: "tool_runner_mail", action: "list-mail-messages", arguments: { top: 10 } });
  const b = await s.watch({ toolId: "tool_runner_mail", action: "list-mail-messages", arguments: { top: 5 } });
  // The owner unticks the action while the first poll's call is under way.
  s.during.call = () => call(router.tools.setPollable, { id: "tool_runner_mail", action: "list-mail-messages", allowed: false }, { context: s.context });
  await s.scheduler().tick();
  expect(s.runnerCalls).toHaveLength(1);
  const statuses = [...(await s.pollsOf(a.id)), ...(await s.pollsOf(b.id))].map((p) => p.status).sort();
  expect(statuses).toEqual(["baseline", "skipped"]);
});

test("a poll never calls a runner tool in a sibling workspace", async () => {
  const s = await setup();
  await onRunner(s);
  const trigger = await s.watch({ toolId: "tool_runner_mail", action: "list-mail-messages", arguments: { top: 10 } });
  // Inconsistent on purpose: a database whose keys don't carry the workspace lets the runner leave its
  // harness and tools behind, and only the poll's workspace check refuses to call it then.
  await s.context.db.insert(workspaces).values({ id: "sibling", organizationId: s.context.organizationId });
  await s.context.db.update(runners).set({ workspaceId: "sibling" }).where(eq(runners.id, s.harness.runnerId));
  await s.scheduler().tick();
  expect(s.runnerCalls).toHaveLength(0);
  expect((await s.pollsOf(trigger.id))[0]?.status).toBe("skipped");
});

test("a runner's error text shaped like a stored message is recorded as its words, never read as one", async () => {
  const s = await setup();
  await onRunner(s);
  const trigger = await s.watch({ toolId: "tool_runner_mail", action: "list-mail-messages", arguments: { top: 10 } });
  s.during.error = '{"key":"engine.fail.stopped"}';
  await s.scheduler().tick();
  const [poll] = await s.pollsOf(trigger.id);
  expect(poll).toMatchObject({ status: "failed" });
  expect(storedText(poll!.message!)).toEqual({ text: '{"key":"engine.fail.stopped"}' });
});

test("saving a poll trigger as it is, its arguments' keys in another order, keeps its waiting items", async () => {
  const s = await setup();
  const scheduler = s.scheduler();
  const trigger = await s.watch({ arguments: { top: 10, filter: "x" } }, { rateCap: 1 });
  await scheduler.tick();
  s.mailbox.push({ id: "m1", subject: "a" }, { id: "m2", subject: "b" });
  s.time.add(5 * MINUTE);
  await scheduler.tick();
  const config = trigger.config as Extract<TriggerConfig, { kind: "poll" }>;
  await call(router.triggers.update, { id: trigger.id, name: "Renamed", config: { ...config, arguments: { filter: "x", top: 10 } } }, { context: s.context });
  expect((await s.itemsOf(trigger.id)).map((i) => i.status).sort()).toEqual(["deferred", "started"]);
});

/** A poll of `list_paged` walking Graph's continuation, `top` items a page, made at 08:00. */
async function watchPaged(s: Awaited<ReturnType<typeof setup>>, top = 10, extra: Partial<Extract<TriggerConfig, { kind: "poll" }>> = {}) {
  const trigger = await s.watch({
    action: "list_paged",
    arguments: { filter: "receivedDateTime ge {{lastPoll}}", top },
    continuation: { path: "@odata.nextLink", query: "$skiptoken", argument: "skiptoken" },
    ...extra,
  });
  await s.context.db
    .update(triggers)
    .set({ createdAt: new Date("2026-11-12T08:00:00Z") })
    .where(eq(triggers.id, trigger.id));
  return trigger;
}

const mails = (prefix: string, n: number, receivedDateTime: string): Mail[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}${String(i + 1).padStart(2, "0")}`, subject: "x", receivedDateTime }));

test("more mail with one timestamp than a page holds, then newer mail: every one recorded once, none missing, and the walk ends with the watermark moved", async () => {
  const s = await setup();
  const scheduler = s.scheduler();
  const trigger = await watchPaged(s);
  s.mailbox.push(...mails("old", 1, "2026-11-12T08:59:00.000Z"));
  await scheduler.tick();
  s.time.add(5 * MINUTE);
  const walkStart = s.time.now().toISOString();
  s.mailbox.push(...mails("tie", 25, "2026-11-12T09:02:00.000Z"));
  // Mail arriving during the walk at the walk's own start: the next walk repeats it, unrecorded twice.
  s.paging.during = (token) => {
    if (token === "tok-10") s.mailbox.push(...mails("edge", 2, walkStart));
  };
  expect(await scheduler.tick()).toHaveLength(27);
  s.paging.during = undefined;
  // One fixed query, the server's token on each later page, all in one tick.
  expect(s.calls.slice(1)).toEqual([
    { filter: "receivedDateTime ge 2026-11-12T09:00:00.000Z", top: 10 },
    { filter: "receivedDateTime ge 2026-11-12T09:00:00.000Z", top: 10, skiptoken: "tok-10" },
    { filter: "receivedDateTime ge 2026-11-12T09:00:00.000Z", top: 10, skiptoken: "tok-20" },
  ]);
  expect((await s.pollsOf(trigger.id)).at(-1)).toMatchObject({ status: "polled", found: 27, fresh: 27, message: null });
  expect((await s.context.db.select().from(triggers).where(eq(triggers.id, trigger.id)))[0]!.pollCursor).toBeNull();

  s.time.add(5 * MINUTE);
  s.mailbox.push(...mails("new", 3, "2026-11-12T09:07:00.000Z"));
  expect(await scheduler.tick()).toHaveLength(3);
  // The walk ended: `{{lastPoll}}` moved to its start; the boundary mail it returns again starts nothing.
  expect(s.calls.at(-1)).toEqual({ filter: `receivedDateTime ge ${walkStart}`, top: 10 });
  expect((await s.pollsOf(trigger.id)).at(-1)).toMatchObject({ status: "polled", found: 5, fresh: 3 });
  const ids = (await s.itemsOf(trigger.id)).map((i) => i.itemId).sort();
  expect(ids).toEqual(s.mailbox.map((m) => m.id).sort());
  expect(await s.jobsOf(trigger.id)).toHaveLength(30);
});

test("a first walk is a baseline across its pages; a page that fails starts the walk over from its first page, with its own query", async () => {
  const s = await setup();
  const scheduler = s.scheduler();
  const trigger = await watchPaged(s);
  s.mailbox.push(...mails("old", 15, "2026-11-12T08:30:00.000Z"));
  expect(await scheduler.tick()).toEqual([]);
  expect(s.calls.map((c) => c.skiptoken)).toEqual([undefined, "tok-10"]);
  expect(new Set((await s.itemsOf(trigger.id)).map((i) => i.status))).toEqual(new Set(["baseline"]));
  expect(await s.itemsOf(trigger.id)).toHaveLength(15);

  s.time.add(5 * MINUTE);
  s.mailbox.push(...mails("new", 12, "2026-11-12T09:02:00.000Z"));
  s.paging.failAt = "tok-10";
  expect(await scheduler.tick()).toHaveLength(10);
  expect((await s.pollsOf(trigger.id)).at(-1)).toMatchObject({ status: "failed", found: 10, fresh: 10 });
  const [stored] = await s.context.db.select().from(triggers).where(eq(triggers.id, trigger.id));
  expect(stored!.pollCursor).toEqual({ lastPoll: "2026-11-12T09:00:00.000Z", startedAt: "2026-11-12T09:05:00.000Z", token: null });

  // Not from that token, which the server may never take again; what the first page repeats starts nothing.
  s.paging.failAt = undefined;
  const before = s.calls.length;
  s.time.add(5 * MINUTE);
  expect(await scheduler.tick()).toHaveLength(2);
  expect(s.calls.slice(before)).toEqual([
    { filter: "receivedDateTime ge 2026-11-12T09:00:00.000Z", top: 10 },
    { filter: "receivedDateTime ge 2026-11-12T09:00:00.000Z", top: 10, skiptoken: "tok-10" },
  ]);
  // Its items were first seen when the walk began.
  expect(new Set((await s.itemsOf(trigger.id)).filter((i) => i.itemId.startsWith("new")).map((i) => i.firstSeen.toISOString()))).toEqual(
    new Set(["2026-11-12T09:05:00.000Z"]),
  );
  s.time.add(5 * MINUTE);
  await scheduler.tick();
  expect(s.calls.at(-1)).toEqual({ filter: "receivedDateTime ge 2026-11-12T09:05:00.000Z", top: 10 });
  // The server's token is never shown.
  for (const p of await s.pollsOf(trigger.id)) expect(p.message ?? "").not.toContain("tok-");
});

/** A server listing the mails newest first, 10 a page, whose page at `failing.at` fails while that is set. */
const newestFirst = (s: Awaited<ReturnType<typeof setup>>) => {
  const failing: { at?: string } = {};
  const tokens: unknown[] = [];
  const polls: PollCaller = {
    call: async (_tool, _work, _action, args) => {
      const token = args.skiptoken as string | undefined;
      tokens.push(token);
      if (token !== undefined && token === failing.at) return { ok: false, error: "timed out" };
      const from = token === undefined ? 0 : Number(token.slice("tok-".length));
      const value = s.mailbox.toReversed().slice(from, from + 10);
      const next = from + 10 < s.mailbox.length ? { "@odata.nextLink": `https://graph.example.com/v1.0/me/messages?$skiptoken=tok-${from + 10}` } : {};
      return { ok: true, data: { value, ...next }, hasMore: false };
    },
  };
  return { failing, tokens, polls };
};

test("a first walk whose later page fails once goes on from that page, so what arrived since still starts its Job", async () => {
  const s = await setup();
  const trigger = await watchPaged(s);
  s.mailbox.push(...mails("old", 25, "2026-11-12T08:30:00.000Z"));
  const { failing, tokens, polls } = newestFirst(s);
  const scheduler = s.scheduler(polls);
  failing.at = "tok-10";
  await scheduler.tick();
  failing.at = undefined;
  s.mailbox.push(...mails("new", 1, "2026-11-12T09:02:00.000Z"));
  s.time.add(5 * MINUTE);
  await scheduler.tick();
  expect(tokens).toEqual([undefined, "tok-10", "tok-10", "tok-20"]);
  s.time.add(5 * MINUTE);
  expect(await scheduler.tick()).toHaveLength(1);
  expect((await s.jobsOf(trigger.id)).map((j) => j.cause)).toMatchObject([{ itemId: "new01" }]);
});

test("a first walk whose token from an earlier poll is refused starts over from its first page", async () => {
  const s = await setup();
  await watchPaged(s);
  s.mailbox.push(...mails("old", 15, "2026-11-12T08:30:00.000Z"));
  const { failing, tokens, polls } = newestFirst(s);
  const scheduler = s.scheduler(polls);
  failing.at = "tok-10";
  for (let i = 0; i < 3; i++) {
    await scheduler.tick();
    s.time.add(5 * MINUTE);
  }
  expect(tokens).toEqual([undefined, "tok-10", "tok-10", undefined, "tok-10"]);
});

test("a server returning next links forever is read 20 pages a poll; the walk goes on at the next interval, and the trigger's polls say so", async () => {
  const s = await setup();
  const scheduler = s.scheduler();
  const trigger = await watchPaged(s, 1);
  s.mailbox.push(...mails("m", 1, "2026-11-12T08:30:00.000Z"));
  s.paging.forever = true;
  await scheduler.tick();
  expect(s.calls).toHaveLength(MAX_WALK_PAGES);
  const view = await call(router.triggers.get, { id: trigger.id }, { context: s.context });
  expect(view.lastPolls[0]).toMatchObject({ status: "baseline", message: stored("engine.poll.pages", { pages: 20 }) });
  // Not at once: at the next interval, from where it stopped.
  s.time.add(SCHEDULER_TICK_MS);
  await scheduler.tick();
  expect(s.calls).toHaveLength(MAX_WALK_PAGES);
  s.time.add(5 * MINUTE);
  await scheduler.tick();
  expect(s.calls).toHaveLength(2 * MAX_WALK_PAGES);
  expect(s.calls[MAX_WALK_PAGES]).toMatchObject({ skiptoken: "tok-20" });
  // Renamed, the walk goes on; reading something else, it starts over.
  const config = trigger.config as Extract<TriggerConfig, { kind: "poll" }>;
  const cursorOf = async () => (await s.context.db.select().from(triggers).where(eq(triggers.id, trigger.id)))[0]!.pollCursor;
  await call(router.triggers.update, { id: trigger.id, name: "Renamed" }, { context: s.context });
  expect(await cursorOf()).toMatchObject({ token: "tok-40" });
  await call(router.triggers.update, { id: trigger.id, config: { ...config, arguments: { ...config.arguments, top: 2 } } }, { context: s.context });
  expect(await cursorOf()).toBeNull();
});

test("a walk past 20 pages whose token expired before the next poll starts over and then goes on at once, to its end", async () => {
  const s = await setup();
  const trigger = await watchPaged(s);
  s.mailbox.push(...mails("old", 25, "2026-11-12T08:30:00.000Z"));
  // One mail a page; a next page's token is taken for one minute.
  const polls: PollCaller = {
    call: async (_tool, _work, _action, args) => {
      const [from, issued] = typeof args.skiptoken === "string" ? args.skiptoken.split("@").map(Number) : [0, s.time.now().getTime()];
      if (s.time.now().getTime() - issued! > MINUTE) return { ok: false, error: "expired" };
      const next = from! + 1 < s.mailbox.length ? { "@odata.nextLink": `https://graph.example.com/?$skiptoken=${from! + 1}@${s.time.now().getTime()}` } : {};
      return { ok: true, data: { value: s.mailbox.slice(from, from! + 1), ...next }, hasMore: false };
    },
  };
  const scheduler = s.scheduler(polls);
  await scheduler.tick();
  s.time.add(5 * MINUTE);
  await scheduler.tick();
  s.time.add(5 * MINUTE);
  await scheduler.tick();
  s.time.add(SCHEDULER_TICK_MS);
  await scheduler.tick();
  expect((await s.pollsOf(trigger.id)).map((p) => [p.status, p.found, p.fresh])).toEqual([
    ["baseline", 20, 20],
    ["failed", 0, 0],
    ["baseline", 20, 0],
    ["baseline", 5, 5],
  ]);
  s.mailbox.unshift(...mails("new", 1, "2026-11-12T09:11:00.000Z"));
  s.time.add(5 * MINUTE);
  expect(await scheduler.tick()).toHaveLength(1);
});

test("a walk that never ends goes back to its interval after one failed call and a bounded number of quick polls", async () => {
  const s = await setup();
  const trigger = await watchPaged(s, 1);
  let calls = 0;
  let failing = false;
  const polls: PollCaller = {
    call: async () => {
      calls++;
      if (failing) return { ok: false, error: "timed out" };
      return { ok: true, data: { value: [], "@odata.nextLink": `https://graph.example.com/?$skiptoken=tok-${calls}` }, hasMore: false };
    },
  };
  const scheduler = s.scheduler(polls);
  await scheduler.tick();
  s.time.add(5 * MINUTE);
  failing = true;
  await scheduler.tick();
  failing = false;
  s.time.add(5 * MINUTE);
  // Two intervals' ticks: the poll that is due, then the quick ones, one a tick.
  calls = 0;
  for (let i = 0; i < (10 * MINUTE) / SCHEDULER_TICK_MS; i++) {
    await scheduler.tick();
    s.time.add(SCHEDULER_TICK_MS);
  }
  // Then one poll an interval, though a token is lost once more.
  const [quick] = await s.context.db.select().from(triggers).where(eq(triggers.id, trigger.id));
  s.time.add(quick!.nextFireAt!.getTime() - s.time.now().getTime());
  failing = true;
  await scheduler.tick();
  failing = false;
  s.time.add(5 * MINUTE);
  const before = calls;
  for (let i = 0; i < (5 * MINUTE) / SCHEDULER_TICK_MS; i++) {
    await scheduler.tick();
    s.time.add(SCHEDULER_TICK_MS);
  }
  expect(calls - before).toBe(MAX_WALK_PAGES);
  // The due poll and the quick ones, then the call that failed.
  expect(before).toBe((1 + MAX_QUICK_POLLS) * MAX_WALK_PAGES + 1);
});

test("a result the server cut short at its own cap (`hasMore`) is polled again on the next tick, through a runner or over HTTP", async () => {
  const s = await setup();
  await onRunner(s);
  const scheduler = s.scheduler();
  const trigger = await s.watch({ toolId: "tool_runner_mail", action: "list-mail-messages", arguments: { top: 10 } });
  s.during.hasMore = true;
  await scheduler.tick();
  expect(s.runnerCalls).toHaveLength(1);
  s.during.hasMore = false;
  s.time.add(SCHEDULER_TICK_MS);
  await scheduler.tick();
  expect(s.runnerCalls).toHaveLength(2);
  // Not cut short: its interval again.
  s.time.add(SCHEDULER_TICK_MS);
  await scheduler.tick();
  expect(s.runnerCalls).toHaveLength(2);
  // The rest of what the first poll found existed already: a baseline too.
  expect((await s.pollsOf(trigger.id)).map((p) => p.status)).toEqual(["baseline", "baseline"]);

  await call(
    router.agents.update,
    { id: s.clerk.id, name: "Clerk", harnessId: s.harness.id, systemPrompt: "", toolIds: ["tool_runner_mail", s.tool.id] },
    { context: s.context },
  );
  // Taken away by `onRunner` and given back, its tool asks until a person lets it run again.
  await call(router.agents.setToolPermission, { agentId: s.clerk.id, toolId: s.tool.id, action: "list_paged", permission: "run" }, { context: s.context });
  const http = await s.watch({ action: "list_paged", arguments: { top: 10 } });
  s.paging.hasMore = true;
  await scheduler.tick();
  s.paging.hasMore = false;
  s.time.add(SCHEDULER_TICK_MS);
  await scheduler.tick();
  expect(await s.pollsOf(http.id)).toHaveLength(2);
});

/** A server whose result is cut short: `part` gives what each of its calls returns of the mails the query matches, and whether it says there is more. */
const cutting = (s: Awaited<ReturnType<typeof setup>>, part: (matching: Mail[], call: number) => { value: Mail[]; hasMore: boolean }) => {
  const queries: string[] = [];
  const polls: PollCaller = {
    call: async (_tool, _work, _action, args) => {
      queries.push(String(args.filter));
      const matching = s.mailbox.filter((m) => m.receivedDateTime! >= String(args.filter).slice("receivedDateTime ge ".length));
      const { value, hasMore } = part(matching, queries.length);
      return { ok: true, data: { value }, hasMore };
    },
  };
  return { queries, polls };
};

test("a result the server cut short is asked again with the same query, so what it left out still starts its Jobs, and its polls say so", async () => {
  const s = await setup();
  const trigger = await watchPaged(s, 10, { continuation: undefined });
  await s.scheduler().tick();
  s.time.add(5 * MINUTE);
  s.mailbox.push(...mails("new", 12, "2026-11-12T09:02:00.000Z"));
  const { queries, polls } = cutting(s, (matching, call) =>
    call === 1 ? { value: matching.slice(0, 10), hasMore: true } : { value: matching.slice(10), hasMore: false },
  );
  const scheduler = s.scheduler(polls);
  expect(await scheduler.tick()).toHaveLength(10);
  s.time.add(SCHEDULER_TICK_MS);
  expect(await scheduler.tick()).toHaveLength(2);
  expect(queries).toEqual(Array(2).fill("receivedDateTime ge 2026-11-12T08:00:00.000Z"));
  expect((await s.pollsOf(trigger.id)).slice(1).map((p) => [p.status, p.fresh, p.message])).toEqual([
    ["polled", 10, stored("engine.poll.cutShort")],
    ["polled", 2, null],
  ]);
  // Whole: the next query is from when the first of these calls was made.
  s.time.add(5 * MINUTE);
  await scheduler.tick();
  expect(queries.at(-1)).toBe("receivedDateTime ge 2026-11-12T09:05:00.000Z");
});

test("a server that always cuts its result at the same items is asked again a few times, then polled at its interval with the watermark moved", async () => {
  const s = await setup();
  const trigger = await watchPaged(s, 10, { continuation: undefined });
  await s.scheduler().tick();
  s.time.add(5 * MINUTE);
  s.mailbox.push(...mails("new", 12, "2026-11-12T09:02:00.000Z"));
  const { queries, polls } = cutting(s, (matching) => ({ value: matching.slice(0, 10), hasMore: matching.length > 10 }));
  const scheduler = s.scheduler(polls);
  for (let i = 0; i < 10; i++) {
    await scheduler.tick();
    s.time.add(SCHEDULER_TICK_MS);
  }
  expect(queries).toEqual(Array(1 + MAX_CUT_SHORT).fill("receivedDateTime ge 2026-11-12T08:00:00.000Z"));
  const cut = (await s.pollsOf(trigger.id)).slice(1);
  expect(cut.map((p) => p.message)).toEqual(cut.map(() => stored("engine.poll.cutShort")));
  s.time.add(5 * MINUTE);
  await scheduler.tick();
  expect(queries.at(-1)).toBe("receivedDateTime ge 2026-11-12T09:05:00.000Z");
  expect(await s.jobsOf(trigger.id)).toHaveLength(10);
});

test("a first poll the server cut short stays a baseline until its rest is read: what existed starts no Job", async () => {
  const s = await setup();
  const trigger = await watchPaged(s, 10, { continuation: undefined });
  s.mailbox.push(...mails("old", 12, "2026-11-12T08:30:00.000Z"));
  const { polls } = cutting(s, (matching, call) => ({ value: call === 1 ? matching.slice(0, 10) : matching, hasMore: call === 1 }));
  const scheduler = s.scheduler(polls);
  await scheduler.tick();
  s.time.add(SCHEDULER_TICK_MS);
  expect(await scheduler.tick()).toEqual([]);
  expect((await s.itemsOf(trigger.id)).map((i) => i.status)).toEqual(Array(12).fill("baseline"));
  s.mailbox.push(...mails("new", 1, "2026-11-12T09:02:00.000Z"));
  s.time.add(5 * MINUTE);
  expect(await scheduler.tick()).toHaveLength(1);
});

test("a first poll the server always cuts short fails after a few polls, then at its interval, and starts no Job for what it left out", async () => {
  const s = await setup();
  const trigger = await watchPaged(s, 10, { continuation: undefined, arguments: {} });
  s.mailbox.push(...mails("old", 25, "2026-11-12T08:30:00.000Z"));
  // The latest 10, whatever was read before.
  const polls: PollCaller = {
    call: async () => ({ ok: true, data: { value: s.mailbox.slice(-10) }, hasMore: s.mailbox.length > 10 }),
  };
  const scheduler = s.scheduler(polls);
  const started: string[] = [];
  for (let i = 0; i < 10; i++) {
    started.push(...(await scheduler.tick()));
    s.time.add(SCHEDULER_TICK_MS);
  }
  const failed = { status: "failed", message: stored("engine.poll.firstCutShort", { lastPoll: "{{lastPoll}}" }) };
  expect(await s.pollsOf(trigger.id)).toMatchObject([
    { status: "baseline", found: 10, fresh: 10, message: stored("engine.poll.cutShort") },
    { status: "baseline", found: 10, fresh: 0 },
    { ...failed, found: 10, fresh: 0 },
  ]);
  // The newest ones read, older ones come into view: recorded, and the trigger still fails.
  s.mailbox.splice(-10);
  s.time.add(5 * MINUTE);
  started.push(...(await scheduler.tick()));
  s.time.add(SCHEDULER_TICK_MS);
  started.push(...(await scheduler.tick()));
  expect((await s.pollsOf(trigger.id)).slice(3)).toMatchObject([{ ...failed, found: 10, fresh: 10 }]);
  // Whole at last: the rest is the baseline's too, and only what comes later starts a Job.
  s.mailbox.splice(-10);
  s.time.add(5 * MINUTE);
  started.push(...(await scheduler.tick()));
  expect((await s.pollsOf(trigger.id)).at(-1)).toMatchObject({ status: "baseline", found: 5, fresh: 5, message: null });
  expect((await s.itemsOf(trigger.id)).map((i) => i.status)).toEqual(Array(25).fill("baseline"));
  expect(started).toEqual([]);
  s.mailbox.push(...mails("new", 1, s.time.now().toISOString()));
  s.time.add(5 * MINUTE);
  expect(await scheduler.tick()).toHaveLength(1);
});

test("a first poll that failed for being cut short asks next for what came since its last items, so one with `{{lastPoll}}` recovers", async () => {
  const s = await setup();
  const trigger = await watchPaged(s, 10, { continuation: undefined });
  s.mailbox.push(...mails("old", 25, "2026-11-12T08:30:00.000Z"));
  const { queries, polls } = cutting(s, (matching) => ({ value: matching.slice(-10), hasMore: matching.length > 10 }));
  const scheduler = s.scheduler(polls);
  for (let i = 0; i < MAX_CUT_SHORT; i++) {
    await scheduler.tick();
    s.time.add(SCHEDULER_TICK_MS);
  }
  expect((await s.pollsOf(trigger.id)).at(-1)).toMatchObject({ status: "failed" });
  s.time.add(5 * MINUTE);
  await scheduler.tick();
  expect(queries).toEqual([...Array(MAX_CUT_SHORT).fill("receivedDateTime ge 2026-11-12T08:00:00.000Z"), "receivedDateTime ge 2026-11-12T09:00:00.000Z"]);
  expect((await s.pollsOf(trigger.id)).at(-1)).toMatchObject({ status: "baseline", message: null });
  s.mailbox.push(...mails("new", 1, s.time.now().toISOString()));
  s.time.add(5 * MINUTE);
  expect(await scheduler.tick()).toHaveLength(1);
  expect((await s.jobsOf(trigger.id)).map((j) => j.cause)).toMatchObject([{ itemId: "new01" }]);
});

test("a poll without a continuation reads one call's result, its next link left alone", async () => {
  const s = await setup();
  const scheduler = s.scheduler();
  const trigger = await s.watch({ action: "list_paged", arguments: { filter: "receivedDateTime ge {{lastPoll}}", top: 2 } });
  s.mailbox.push(...mails("m", 5, "2026-11-12T08:30:00.000Z"));
  await s.context.db
    .update(triggers)
    .set({ createdAt: new Date("2026-11-12T08:00:00Z") })
    .where(eq(triggers.id, trigger.id));
  await scheduler.tick();
  expect(s.calls).toHaveLength(1);
  expect((await s.pollsOf(trigger.id))[0]).toMatchObject({ status: "baseline", found: 2 });
  expect((await call(router.triggers.get, { id: trigger.id }, { context: s.context })).config).not.toHaveProperty("continuation");
  s.time.add(SCHEDULER_TICK_MS);
  await scheduler.tick();
  expect(s.calls).toHaveLength(1);
});

test("a walk whose continuation changes starts over from its first page with its own query, so nothing unread falls before a moved watermark", async () => {
  const s = await setup();
  const scheduler = s.scheduler();
  const trigger = await watchPaged(s);
  await scheduler.tick();
  s.time.add(5 * MINUTE);
  s.mailbox.push(...mails("new", 12, "2026-11-12T09:02:00.000Z"));
  s.paging.failAt = "tok-10";
  await scheduler.tick();
  s.paging.failAt = undefined;
  const config = trigger.config as Extract<TriggerConfig, { kind: "poll" }>;
  await call(
    router.triggers.update,
    { id: trigger.id, config: { ...config, continuation: { ...config.continuation!, argument: "skip" } } },
    { context: s.context },
  );
  s.time.add(5 * MINUTE);
  expect(await scheduler.tick()).toHaveLength(2);
  // The walk's own `{{lastPoll}}` (its baseline found nothing: the trigger's creation), not its start.
  expect(s.calls.slice(-2)).toEqual([
    { filter: "receivedDateTime ge 2026-11-12T08:00:00.000Z", top: 10 },
    { filter: "receivedDateTime ge 2026-11-12T08:00:00.000Z", top: 10, skip: "tok-10" },
  ]);
  expect(await s.itemsOf(trigger.id)).toHaveLength(12);
});

test("Jobs started by a walk's earlier pages go on when a later page throws", async () => {
  const s = await setup();
  const trigger = await watchPaged(s);
  await s.scheduler().tick();
  s.time.add(5 * MINUTE);
  s.mailbox.push(...mails("new", 12, "2026-11-12T09:02:00.000Z"));
  const throwing: PollCaller = {
    call: async (tool, work, action, args) => {
      if (args.skiptoken) throw new Error("database gone");
      return s.caller.call(tool, work, action, args);
    },
  };
  expect(await s.scheduler(throwing).tick()).toHaveLength(10);
  expect((await s.pollsOf(trigger.id)).at(-1)).toMatchObject({ status: "failed" });
});

test("a workspace-disabled poll action is skipped and reported without a call", async () => {
  const s = await setup();
  const scheduler = s.scheduler();
  const trigger = await s.watch();
  await scheduler.tick();
  const before = s.calls.length;
  await call(router.tools.setActionEnabled, { toolId: s.tool.id, action: "list_mail", enabled: false }, { context: s.context });
  s.time.add(5 * MINUTE);
  await scheduler.tick();
  expect(s.calls).toHaveLength(before);
  expect((await s.pollsOf(trigger.id)).at(-1)).toMatchObject({ status: "skipped", message: expect.stringMatching(/disabled/) });
});

test("a poll whose call hangs holds back neither the runs its tick fired nor the next tick, and is never called again while it hangs", async () => {
  const s = await setup();
  const trigger = await s.watch();
  await call(
    router.triggers.create,
    {
      agentId: s.clerk.id,
      name: "Hourly",
      instructions: "Report the hour.",
      concurrency: "parallel",
      config: { kind: "schedule", cron: "0 * * * *", timezone: "UTC" },
    },
    { context: s.context },
  );
  // Every call hangs until the test lets it go.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let calls = 0;
  const hanging: PollCaller = {
    call: async (...args) => {
      calls++;
      await held;
      return s.caller.call(...args);
    },
  };
  const scheduler = s.scheduler(hanging);
  const timers = vi.spyOn(globalThis, "setInterval");
  onTestFinished(async () => {
    timers.mockRestore();
    release();
    await scheduler.stop();
  });
  // 10:00:10: the schedule's 10:00 and the poll are due at the first tick.
  s.time.add(60 * MINUTE + 10_000);
  scheduler.start();
  await vi.waitFor(() => expect(calls).toBe(1));
  await vi.waitFor(() => expect(s.adapter.starts).toHaveLength(1));
  // The next tick, at 11:00:10, fires the schedule again; the poll, due again, waits for its walk.
  s.time.add(60 * MINUTE);
  const next = timers.mock.calls.find(([, ms]) => ms === SCHEDULER_TICK_MS)![0] as () => void;
  // Again until it fires: a tick still finishing the first start skips it, as the interval would.
  // Not once it has: another tick under way when the poll is let go would claim it.
  await vi.waitFor(() => {
    if (s.adapter.starts.length < 2) next();
    expect(s.adapter.starts).toHaveLength(2);
  });
  // That tick counts as completed (`/api/health`) while the walk still hangs.
  await vi.waitFor(() => expect(scheduler.sinceTick()).toBe(0));
  expect(calls).toBe(1);
  release();
  await scheduler.stop();
  expect((await s.pollsOf(trigger.id)).map((p) => p.status)).toEqual(["baseline"]);
});

test("a runner tool moved while its poll's call was under way records nothing of that call's result: its state starts over on the new runner", async () => {
  const s = await setup();
  await onRunner(s);
  const t = await s.watch({ toolId: "tool_runner_mail", action: "list-mail-messages", arguments: { top: 10 } });
  s.mailbox.push({ id: "m1", subject: "Hello", receivedDateTime: "2026-11-12T08:00:00Z" });
  // The tool is re-pointed (as `runners.move` does: a new permission revision) before the old runner answers.
  s.during.call = () =>
    s.context.db
      .update(tools)
      .set({ permissionRevision: sql`${tools.permissionRevision} + 1` })
      .where(eq(tools.id, "tool_runner_mail"));
  await s.scheduler().tick();
  expect((await s.pollsOf(t.id)).map((p) => [p.status, p.message])).toEqual([["skipped", stored("engine.poll.changed")]]);
  expect(await s.itemsOf(t.id)).toEqual([]);
});

test("a poll claimed before its tool was re-pointed calls nothing: its cursor and watermark were the former server's", async () => {
  const s = await setup();
  await onRunner(s);
  const a = await s.watch({ toolId: "tool_runner_mail", action: "list-mail-messages", arguments: { top: 10 } });
  const b = await s.watch({ toolId: "tool_runner_mail", action: "list-mail-messages", arguments: { top: 5 } });
  // While the first poll's call is under way, the tool is re-pointed (as `runners.move` does): the second, claimed with it, waits behind.
  s.during.call = async () => {
    s.during.call = undefined;
    await s.context.db
      .update(tools)
      .set({ permissionRevision: sql`${tools.permissionRevision} + 1` })
      .where(eq(tools.id, "tool_runner_mail"));
  };
  await s.scheduler().tick();
  expect(s.runnerCalls).toHaveLength(1);
  const messages = [...(await s.pollsOf(a.id)), ...(await s.pollsOf(b.id))].map((p) => [p.status, p.message]);
  expect(messages).toEqual([
    ["skipped", stored("engine.poll.changed")],
    ["skipped", stored("engine.poll.changed")],
  ]);
});

/** The poll's tool signed in through OAuth, as its callback leaves it, and a poll trigger past its baseline with one item waiting (one Job an hour). */
async function signedIn(config: Parameters<Awaited<ReturnType<typeof setup>>["watch"]>[0] = {}) {
  const s = await setup();
  const signIn = (values: Partial<typeof tools.$inferInsert> = {}) =>
    s.context.db
      .update(tools)
      .set({ auth: "oauth", oauthStatus: "connected", signedInAt: s.time.now(), connectedBy: s.context.ownerId, ...values })
      .where(eq(tools.id, s.tool.id));
  await signIn();
  s.time.add(MINUTE);
  /** What each poll's call gives, and what happens while it is under way. */
  const during: { call?: () => Promise<unknown> } = {};
  const scheduler = s.scheduler({
    call: async (_tool, _work, action, args) => {
      s.calls.push({ action, ...args });
      await during.call?.();
      return { ok: true, data: { value: [...s.mailbox] }, hasMore: false };
    },
  });
  const trigger = await s.watch(config, { rateCap: 1 });
  s.mailbox.push({ id: "m1", subject: "Hello" });
  await scheduler.tick();
  s.time.add(5 * MINUTE);
  s.mailbox.push({ id: "m2", subject: "Invoice" }, { id: "m3", subject: "Contract" });
  await scheduler.tick();
  const statuses = async () => Object.fromEntries((await s.itemsOf(trigger.id)).map((i) => [i.itemId, i.status]));
  const row = async () => (await s.context.db.select().from(triggers).where(eq(triggers.id, trigger.id)))[0]!;
  expect(await statuses()).toEqual({ m1: "baseline", m2: "started", m3: "deferred" });
  s.time.add(5 * MINUTE);
  return { ...s, signIn, during, scheduler, trigger, statuses, row };
}

test.each([
  ["ended", { oauthStatus: "authorize" as const, connectedBy: null }],
  ["replaced by another", {}],
])("a poll whose tool's sign-in is %s while its call is under way records nothing, and drops its waiting items", async (_, values) => {
  const s = await signedIn();
  s.mailbox.push({ id: "m4", subject: "The last account's" });
  s.during.call = () => s.signIn(values);
  await s.scheduler.tick();
  expect(await s.statuses()).toEqual({ m1: "baseline", m2: "started", m3: "refused" });
  expect((await s.pollsOf(s.trigger.id)).at(-1)).toMatchObject({ status: "skipped", message: stored("engine.poll.signIn"), found: 0 });
  expect(await s.jobsOf(s.trigger.id)).toHaveLength(1);
});

test("a poll whose tool's tokens were only refreshed during its call records what it found", async () => {
  const s = await signedIn();
  s.mailbox.push({ id: "m4", subject: "Hi" });
  s.during.call = () => s.context.db.update(tools).set({ oauthSealed: "refreshed" }).where(eq(tools.id, s.tool.id));
  await s.scheduler.tick();
  expect(await s.statuses()).toMatchObject({ m3: "deferred", m4: "deferred" });
});

test("a new sign-in on a poll's tool starts it from the present: no page token, waiting item or older item of the last account's goes on", async () => {
  const s = await signedIn();
  const cursor = { lastPoll: s.time.now().toISOString(), startedAt: s.time.now().toISOString(), token: "tok-old" };
  await s.context.db.update(triggers).set({ pollCursor: cursor }).where(eq(triggers.id, s.trigger.id));
  s.time.add(1000);
  await s.signIn();
  s.time.add(1000);
  s.mailbox.splice(0, 9, { id: "n1", subject: "There before" });
  const before = s.calls.length;
  await s.scheduler.tick();
  expect(s.calls).toHaveLength(before + 1);
  expect(JSON.stringify(s.calls.at(-1))).not.toContain("tok-old");
  expect(await s.statuses()).toEqual({ m1: "baseline", m2: "started", m3: "refused", n1: "baseline" });
  expect((await s.row()).lastCheckedAt).toEqual(s.time.now());
  // From then on as any poll: the hour's cap over, what comes next starts a Job.
  s.time.add(61 * MINUTE);
  s.mailbox.push({ id: "n2", subject: "New" });
  await s.scheduler.tick();
  expect(await s.statuses()).toMatchObject({ n1: "baseline", n2: "started" });
});

test("an item found with the last account starts no Job once its tool is signed in anew, before the next poll too", async () => {
  const s = await signedIn();
  await s.context.db
    .update(triggers)
    .set({ nextFireAt: new Date(s.time.now().getTime() + 1000 * MINUTE) })
    .where(eq(triggers.id, s.trigger.id));
  await s.signIn();
  s.time.add(61 * MINUTE);
  await s.scheduler.tick();
  expect(await s.statuses()).toMatchObject({ m3: "refused" });
  expect(await s.jobsOf(s.trigger.id)).toHaveLength(1);
});

test("a poll trigger of a shared account goes on where it was, whoever saves it or takes it over", async () => {
  const s = await signedIn();
  const cursor = { lastPoll: s.time.now().toISOString(), startedAt: s.time.now().toISOString(), token: "tok-old" };
  await s.context.db.update(triggers).set({ pollCursor: cursor }).where(eq(triggers.id, s.trigger.id));
  const sam = { ...(await personContext(s.context, "sam", "member")), now: s.time.now };
  await call(router.triggers.update, { id: s.trigger.id, name: "Mail" }, { context: sam });
  expect(await s.row()).toMatchObject({ ownerId: s.context.ownerId, pollCursor: cursor, lastCheckedAt: expect.any(Date) as Date });
  await call(router.triggers.update, { id: s.trigger.id, takeOver: true }, { context: sam });
  expect(await s.row()).toMatchObject({ ownerId: "sam", pollCursor: cursor, lastCheckedAt: expect.any(Date) as Date });
  expect(await s.statuses()).toMatchObject({ m3: "deferred" });
  // What came meanwhile is new to it: nothing starts over.
  s.time.add(61 * MINUTE);
  s.mailbox.push({ id: "m4", subject: "Meanwhile" });
  await s.scheduler.tick();
  expect(await s.statuses()).toEqual({ m1: "baseline", m2: "started", m3: "started", m4: "deferred" });
});
