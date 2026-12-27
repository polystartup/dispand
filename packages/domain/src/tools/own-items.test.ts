import { call } from "@orpc/server";
import { asc, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { audit, pollItems, runs, tools, triggers } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { catalogEntry } from "./catalog.ts";
import { InstalledTools } from "./executor.ts";
import { pollCaller, recordOwnItems } from "./poll.ts";
import { startFakeMcp } from "./test-server.ts";

type File = { id: string; name: string; createdTime: string };
const MINUTE = 60_000;

/**
 * Google Drive's poll preset on a fake Drive whose `search_files` answers `createdTime > '<time>'`,
 * a trigger on it, and each Job's summary written back to that Drive with `create_file`.
 */
async function setup() {
  const drive: File[] = [];
  const server = await startFakeMcp([
    {
      name: "search_files",
      annotations: { readOnlyHint: true },
      call: (args) => {
        const since = /createdTime > '([^']+)'/.exec(String(args.query))?.[1] ?? "";
        const files = drive.filter((f) => f.createdTime > since);
        // As Google answers: no `files` at all when nothing matches.
        return { content: [{ type: "text", text: JSON.stringify(files.length ? { files } : {}) }] };
      },
    },
    { name: "create_file", call: () => ({ content: [{ type: "text", text: "{}" }] }) },
  ]);
  onTestFinished(() => server.close());
  // After the trigger's creation, which the database stamps: with no item yet, the first `{{lastPoll}}`.
  let now = new Date(Math.ceil(Date.now() / MINUTE) * MINUTE + MINUTE);
  const time = { now: () => now, add: (ms: number) => (now = new Date(now.getTime() + ms)) };
  const context = { ...(await ownerContext()), now: time.now };
  const created = await call(router.tools.create, { name: "Google Drive", url: server.url, transport: "streamable-http", headers: {} }, { context });
  // The catalog's entry, on the fake's address.
  await context.db.update(tools).set({ catalogId: "google-drive" }).where(eq(tools.id, created.id));
  const [tool] = await context.db.select().from(tools).where(eq(tools.id, created.id));
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Summarizer", harnessId: harness.id, systemPrompt: "", toolIds: [tool!.id] }, { context });
  const engine = new Engine(context.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  const preset = catalogEntry("google-drive")!.poll!;
  const trigger = await call(
    router.triggers.create,
    {
      agentId: agent.id,
      name: "New files",
      instructions: "Summarize this file into a new Drive file.",
      config: { kind: "poll", toolId: tool!.id, ...preset, interval: 300 },
    },
    { context },
  );
  const scheduler = new Scheduler(context.db, engine, {
    now: time.now,
    polls: pollCaller(new InstalledTools(context.db, context.secrets, context.tools), { call: async () => ({}) as never }),
  });
  const add = (id: string) => drive.push({ id, name: id, createdTime: time.now().toISOString() });
  /** What a Job's create_file does: a new file in the Drive, its id in the result. */
  const summarize = async (runId: string, n: number) => {
    // Written while the Job runs, after the poll that started it.
    const file = { id: `summary-${n}`, name: `Summary ${n}`, createdTime: new Date(time.now().getTime() + 30_000).toISOString() };
    drive.push(file);
    await recordOwnItems(context.db, runId, tool!, "create_file", { ok: true, result: { text: JSON.stringify(file), isError: false } });
  };
  const items = async () =>
    (await context.db.select().from(pollItems).where(eq(pollItems.triggerId, trigger.id)).orderBy(asc(pollItems.itemId))).map((i) => [i.itemId, i.status]);
  const jobs = () => context.db.select().from(runs).where(eq(runs.triggerId, trigger.id));
  return { context, tool: tool!, time, scheduler, add, summarize, items, jobs, trigger };
}

test("a Drive poll's Jobs don't start themselves again with the files they write, and every file a person adds still starts one", async () => {
  const s = await setup();
  await s.scheduler.tick();
  let made = 0;
  for (let round = 1; round <= 5; round++) {
    s.time.add(5 * MINUTE);
    // A person's file in the first round, and another, beside a summary, in the fourth.
    if (round === 1) s.add("human-1");
    if (round === 4) s.add("human-2");
    for (const runId of await s.scheduler.tick()) await s.summarize(runId, ++made);
  }
  expect(await s.jobs()).toHaveLength(2);
  expect(await s.items()).toEqual([
    ["human-1", "started"],
    ["human-2", "started"],
    ["summary-1", "own"],
    ["summary-2", "own"],
  ]);
});

test("only a Job that this trigger's item started records its file, and only for an action that makes one", async () => {
  const s = await setup();
  await s.scheduler.tick();
  s.time.add(5 * MINUTE);
  s.add("human-1");
  const [runId] = await s.scheduler.tick();
  const result = { ok: true as const, result: { text: JSON.stringify({ id: "x" }), isError: false } };
  // Another Job (a chat, another trigger's), another action, or a failed call records nothing.
  await recordOwnItems(s.context.db, "run_elsewhere", s.tool, "create_file", result);
  await recordOwnItems(s.context.db, runId!, s.tool, "update_file", result);
  await recordOwnItems(s.context.db, runId!, s.tool, "create_file", { ok: true, result: { text: JSON.stringify({ id: "y" }), isError: true } });
  await recordOwnItems(s.context.db, runId!, s.tool, "create_file", { ok: false });
  expect(await s.items()).toEqual([["human-1", "started"]]);
  // What the call returned as structured content counts too.
  await recordOwnItems(s.context.db, runId!, s.tool, "copy_file", { ok: true, result: { text: "", structured: { id: "copy-1" }, isError: false } });
  expect(await s.items()).toEqual([
    ["copy-1", "own"],
    ["human-1", "started"],
  ]);
  // A Job's many files never push the poll's own items out of its history.
  for (let n = 0; n < 20; n++)
    await recordOwnItems(s.context.db, runId!, s.tool, "create_file", { ok: true, result: { text: JSON.stringify({ id: `made-${n}` }), isError: false } });
  // Recorded after the poll, as a running Job's are (the fixed clock is ahead of the database's).
  await s.context.db
    .update(pollItems)
    .set({ firstSeen: s.time.add(MINUTE) })
    .where(eq(pollItems.status, "own"));
  const view = await call(router.triggers.get, { id: s.trigger.id }, { context: s.context });
  expect(view.lastPolls[0]!.items).toMatchObject([{ itemId: "human-1", status: "started" }]);
});

test("a poll keyed by anything but the preset's file id records no file of its Jobs", async () => {
  const s = await setup();
  const [row] = await s.context.db.select().from(triggers).where(eq(triggers.id, s.trigger.id));
  const config = row!.config;
  if (config.kind !== "poll") throw new Error("a poll trigger");
  // Keyed by name, a person's file of the same name would be skipped.
  await s.context.db
    .update(triggers)
    .set({ config: { ...config, idPath: "name" } })
    .where(eq(triggers.id, s.trigger.id));
  await s.scheduler.tick();
  s.time.add(5 * MINUTE);
  s.add("human-1");
  const [runId] = await s.scheduler.tick();
  await recordOwnItems(s.context.db, runId!, s.tool, "create_file", {
    ok: true,
    result: { text: JSON.stringify({ id: "f", name: "Report" }), isError: false },
  });
  expect(await s.items()).toEqual([["human-1", "started"]]);
});

test("a file a private trigger's Job made is recorded without the trigger's name", async () => {
  const s = await setup();
  await s.scheduler.tick();
  s.time.add(5 * MINUTE);
  s.add("human-1");
  const [runId] = await s.scheduler.tick();
  await s.context.db.update(triggers).set({ access: "private" }).where(eq(triggers.id, s.trigger.id));
  await s.summarize(runId!, 1);
  const [row] = await s.context.db.select().from(audit).where(eq(audit.action, "job.skipped"));
  expect(row!.details).toMatchObject({ triggerId: s.trigger.id, triggerName: "Private trigger", reason: "own" });
});
