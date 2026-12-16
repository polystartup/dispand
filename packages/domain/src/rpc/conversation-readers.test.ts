import { call } from "@orpc/server";
import { eq, inArray } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { openAttachment } from "../data/files.ts";
import { artifacts, attachments, audit, chatQueue, messages, proposals, questions, runs, spendingCalls, stepRuns } from "../db/schema.ts";
import { inScope } from "../db/scope.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { ALL_TOOLS, callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { PLATFORM_TOOLS, procedureOf, procedurePaths } from "../platform/tools.ts";
import { launchedStep, ownerContext, personContext, recordingHub, runnerWithClis, stemOf } from "../runners/test-support.ts";
import { router } from "./router.ts";

// No reader shows a colleague anything of a private conversation, and sharing one opens that one alone: not its
// person's others, with the same agent or another, nor their private memory, nor what others of them consulted. Every
// procedure and every platform tool is listed here, called or with why it has nothing to show; a new one fails until it is.
// Two ways out aren't procedures: a notification, which names its agent and kind to the addressee alone (`push/sender.ts`),
// and the link back from a person's own sign-in (`conversationPath`, `tools/oauth.ts`).

type Context = Awaited<ReturnType<typeof ownerContext>>;
type Ids = {
  agents: string[];
  runs: string[];
  questions: string[];
  artifacts: string[];
  harnessId: string;
  runnerId: string;
  triggers: string[];
  words: string[];
};

const eachRun = (s: Ids) => s.runs.map((runId) => ({ runId }));
const eachAgent = (s: Ids) => s.agents.map((agentId) => ({ agentId }));
const eachWord = (s: Ids) => s.words.map((query) => ({ query }));
const once = () => [undefined];
const STATES = ["approval", "question", "failed", "paused", "queued", "stopped", "idle", "waiting", "completed", "working"];

/** Every procedure that could tell of a conversation, and any other that takes nothing, with the inputs by which it would. */
const READERS: Record<string, (s: Ids) => unknown[]> = {
  "runs.get": eachRun,
  "runs.stream": eachRun,
  "runs.access": eachRun,
  "runs.moved": eachRun,
  "runs.changed": eachRun,
  "runs.list": (s) => [{}, ...eachAgent(s), ...s.triggers.map((triggerId) => ({ triggerId }))],
  "runs.conversations": (s) => [{}, ...eachRun(s), ...eachWord(s), { query: "Clerk" }, ...STATES.map((state) => ({ states: [state] }))],
  "runs.failures": once,
  "jobs.get": (s) => s.runs.map((id) => ({ id })),
  "jobs.def": eachRun,
  "jobs.consults": eachRun,
  "jobs.list": (s) => [{}, ...eachAgent(s), ...s.triggers.map((triggerId) => ({ triggerId }))],
  "artifacts.get": (s) => s.artifacts.map((id) => ({ id })),
  "search.resources": (s) => [...eachWord(s), { query: "Clerk" }],
  assistantCommands: (s) => s.agents.flatMap((agentId) => [{ agentId }, ...s.runs.map((runId) => ({ agentId, runId }))]),
  "tools.setupReadiness": eachRun,
  "questions.list": (s) => [{ status: "all" }, ...s.agents.map((agentId) => ({ status: "all", agentId }))],
  "questions.notices": () => [{ status: "all" }],
  "questions.count": once,
  "questions.stream": once,
  "memories.list": (s) => [{ scope: "workspace" }, ...s.agents.flatMap((agentId) => ["agent", "person"].map((scope) => ({ scope, agentId })))],
  "memories.mine": once,
  "audit.list": (s) => [
    {},
    ...s.runs.map((jobId) => ({ jobId })),
    ...s.runs.map((resourceId) => ({ resourceType: "job", resourceId })),
    { action: "memory.written" },
  ],
  "audit.daily": () => [{ from: "2020-01-01", to: "2020-01-31", timeZone: "UTC" }],
  "agents.list": once,
  "agents.get": (s) => s.agents.map((id) => ({ id })),
  "agents.chat": eachAgent,
  "agents.changed": eachAgent,
  "agents.assistant": once,
  "agents.cliRules": (s) => s.agents.map((id) => ({ id })),
  "triggers.list": eachAgent,
  "triggers.get": (s) => s.triggers.map((id) => ({ id })),
  "workflows.list": once,
  "harnesses.list": once,
  "harnesses.limits": once,
  "harnesses.get": (s) => [{ id: s.harnessId }],
  "runners.list": once,
  "runners.work": (s) => [{ runnerId: s.runnerId }],
  "spending.workspace": once,
  "spending.month": once,
  "spending.prices": once,
  "spending.job": eachRun,
  "spending.agent": eachAgent,
  "spending.trigger": (s) => s.triggers.map((triggerId) => ({ triggerId })),
  "spending.waits": (s) => [{ subject: { scope: "workspace" } }, ...s.agents.map((agentId) => ({ subject: { scope: "agent", agentId } }))],
  "spending.pastJobLimit": () => [{ subject: { scope: "workspace" }, cents: 1 }],
  "workspace.review": once,
  "system.status": once,
  "pages.home": once,
  "pages.list": once,
  "tables.list": once,
  "tools.list": once,
  "skills.list": once,
  "push.list": once,
  "onboarding.status": once,
};
/** These read something, never of a run: by why. */
const OTHERS: Record<string, string[]> = {
  "a thing of the workspace, named by its own id, that no run writes into": [
    ...["agents.toolAsk", "agents.nativePlugins", "tables.get", "tools.get", "tools.pollable", "skills.get", "skills.readFile", "workflows.get", "pages.get"],
    ...["plugins.list", "plugins.uninstallPreview", "plugins.updatePreview", "plugins.setupPreview", "plugins.conflicts", "plugins.tableChanges"],
    ...["plugins.nativePreview", "marketplaces.list", "tools.catalog", "runners.workspaceSkills", "runners.plugins", "runners.workspacePlugin"],
  ],
  "a table's rows, which an agent writes there for the workspace, or for its person once they approved it": ["rows.list", "rows.get", "rows.stream"],
  "people and settings": [
    ...["auth.setup", "auth.status", "auth.me", "profile.get", "agents.people", "runners.setup", "runners.subscriptions", "audit.traceUrl"],
    ...["workspace.invitations", "workspace.invitation", "workspace.registrationPreview", "workspace.mine", "workspace.managed", "workspace.contacts"],
    ...["workspace.people", "workspace.checkpoint", "workspace.filesLimit", "workspace.strictPermissions"],
    ...["organization.directory", "organization.archived", "organization.retention"],
  ],
  "what a provider or a source outside answers": ["harnesses.models", "harnesses.detect", "plugins.discover", "plugins.preview"],
};
/** The last words of those that change something: who may use one on a run is in `run-controls.test.ts`. */
const CHANGES = new Set(
  [
    "create update delete add remove set rename restore revert accept move write start stop share unshare install uninstall sync refresh sendChat",
    "setChatSelection steerQueued editQueued removeQueued interruptChat acknowledge answer consent mute letGoOn stopJobLimit subscribe unsubscribe",
    "revoke refreshClis installUpdate startEnrollment endSubscription setLimit setToolPermission setNativePlugins removeCliRule ensureAssistant draft",
    "setFile removeFile setUp resetOverride addServer resolveConflict applyTableChange approveNative setScheduleEnabled saveLayout setPrimitive reorder",
    "retype editFiles upload hold authorize installFromCatalog addFromCatalog fillSettings setPollable setActionEnabled invite acceptInvitation",
    "registerInvitation revokeInvitation removePerson setCheckpoint setFilesLimit setStrictPermissions assign unassign removeMember archiveMember",
    "restoreMember transferOwnership setRetention stopJobs dropItems setBudget setJobLimit setTimeZone setPrice topUp",
  ].flatMap((line) => line.split(" ")),
);

/** The tools that are no procedure, with the inputs by which each would tell of a conversation. */
const TOOL_READERS: Record<string, (s: Ids) => unknown[]> = {
  jobs_show: (s) => s.runs.map((id) => ({ id })),
  questions_list: () => [{}],
  questions_get: (s) => s.questions.map((questionId) => ({ questionId })),
  memory_read: (s) =>
    ["workspace", ...s.agents.flatMap((agentId) => ["agent", "person"].map((scope) => ({ scope, agentId })))].map((w) =>
      w === "workspace" ? { scope: w } : (w as object),
    ),
  setup_readiness: () => [{}],
};
const TOOL_CHANGES = ["propose", "proposal_apply", "questions_answer", "memory_add", "memory_update", "memory_remove", "artifact_show", "plugin_decide"];

test("conversation readers › every procedure and tool is listed: called below, or with why it shows nothing of a conversation", () => {
  const rest = procedurePaths(router).filter((path) => !CHANGES.has(path.split(".").at(-1)!));
  expect(rest.sort()).toEqual([...Object.keys(READERS), ...Object.values(OTHERS).flat()].sort());
  const own = ALL_TOOLS.filter((t) => !PLATFORM_TOOLS.includes(t) && !t.spending && !t.steers).map((t) => t.name);
  expect(own.sort()).toEqual([...Object.keys(TOOL_READERS), ...TOOL_CHANGES].sort());
});

/**
 * Ana's three conversations, each with its own word in everything it holds: two with Clerk, one with her Stem. In each
 * she asked, it answered, showed an artifact, asked her to approve a proposal, consulted Expert and kept a file; a
 * message waits. Her private memory with Clerk has a word too. Bo is a member, Mia a manager, with the owner.
 */
async function setup() {
  const base = await ownerContext();
  const { db, workspaceId } = base;
  const engine = new Engine(db, new CliHarnessAdapter(db, recordingHub([]), base.secrets), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const owner: Context = { ...base, engine };
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "CLI", kind: "claude-code", runnerId, permissionMode: "default" }, { context: owner });
  // Every Job below runs at once.
  await call(router.harnesses.setLimit, { id: harness.id, maxWorking: 20 }, { context: owner });
  const ana = await personContext(owner, "ana", "member");
  const bo = await personContext(owner, "bo", "member");
  const mia = await personContext(owner, "mia", "manager");
  const agentOf = async (name: string) => {
    const { id } = await call(
      router.agents.create,
      { name, harnessId: harness.id, systemPrompt: "", bundles: ["configure", "data"], dataTables: "all", selfLearning: ["agent", "data", "workspace"] },
      { context: owner },
    );
    const trigger = async (placement: "chat" | "button") =>
      (await call(router.triggers.create, { agentId: id, name: placement, instructions: "Work.", config: { kind: "manual", placement } }, { context: owner }))
        .id;
    return { id, chat: await trigger("chat"), button: await trigger("button") };
  };
  const [clerk, expert] = [await agentOf("Clerk"), await agentOf("Expert")];
  const stem = await stemOf(ana, harness.id);
  const start = async (person: Context, agentId: string, triggerId: string): Promise<JobIdentity> => {
    const { runId } = await call(router.jobs.start, { triggerId }, { context: person });
    return { runId, ownerId: person.ownerId, workspaceId, agentId };
  };
  const tool = (job: JobIdentity, name: string, input: unknown = {}) => callPlatformTool(owner, job, name, input);

  const memory = "meadow";
  const first = await start(ana, clerk.id, clerk.chat);
  const entry = { path: `${memory}.md`, name: memory, description: memory, type: "fact", body: memory };
  expect(await tool(first, "memory_add", { scope: "person", ...entry })).toMatchObject({ ok: true });

  const conversation = async (word: string, agentId: string, triggerId: string) => {
    const job = await start(ana, agentId, triggerId);
    const consulted = await start(ana, expert.id, expert.button);
    await engine.idle();
    await db.update(runs).set({ conversationId: job.runId }).where(eq(runs.id, consulted.runId));
    const id = (kind: string) => `${kind}_${word}`;
    const file = async (name: string) => {
      const held = await call(router.files.hold, { file: new File([name], `${name}.txt`) }, { context: ana });
      await db.update(attachments).set({ jobId: job.runId }).where(eq(attachments.id, held.id));
      return { id: held.id, name: held.name };
    };
    const [sent, unsent] = [await file(word), await file(`unsent-${word}`)];
    const said = async ({ runId }: JobIdentity, suffix: string, files?: (typeof sent)[]) => {
      const of = { ownerId: "ana", runId, stepRunId: (await launchedStep(db, runId)).id };
      await db.insert(messages).values([
        { ...of, id: id(`asked${suffix}`), role: "user", text: `Is ${word} safe?`, ...(files && { files }) },
        { ...of, id: id(`answered${suffix}`), role: "assistant", text: `Yes, ${word} is.` },
      ]);
      return of;
    };
    const of = await said(job, "", [sent]);
    await said(consulted, "_consulted");
    await db
      .insert(artifacts)
      .values({ ...{ id: id("art"), runId: job.runId, stepRunId: of.stepRunId }, messageId: id("answered"), title: word, format: "html", code: word } as never);
    await db.insert(chatQueue).values({ ...of, id: id("queued"), text: `unsent-${word}`, files: [unsent] });
    const items = [{ tool: "tables_create", input: { name: word } }];
    await db
      .insert(proposals)
      .values({ id: id("prop"), ownerId: "ana", runId: job.runId, agentId, items: items as never, status: "asked" as never, questionId: id("q") });
    const asks = { ...of, addresseeId: "ana", status: "pending" as const };
    await db.insert(questions).values([
      {
        ...asks,
        id: id("q"),
        proposalId: id("prop"),
        placement: "notifications",
        kind: "approval",
        payload: { kind: "permission", toolName: "request_approval", input: { message: word }, canAlwaysAllow: false },
      },
      {
        ...asks,
        id: id("consult"),
        placement: "chat",
        kind: "consult",
        addresseeId: null,
        addresseeAgentId: expert.id,
        consultRunId: consulted.runId,
        payload: { kind: "consult", agentId: expert.id, question: word } as never,
      },
    ]);
    return {
      word,
      job,
      consulted,
      files: [sent.id, unsent.id],
      questions: [id("q"), id("consult")],
      artifact: id("art"),
      ids: [job.runId, consulted.runId, sent.id, unsent.id, id("")],
    };
  };
  const lantern = await conversation("lantern", clerk.id, clerk.chat);
  const all = [lantern, await conversation("nightingale", clerk.id, clerk.chat), await conversation("harbour", stem.agentId, stem.triggerId)];
  const given: Ids = {
    agents: [clerk.id, expert.id, stem.agentId],
    runs: all.flatMap((c) => [c.job.runId, c.consulted.runId]),
    questions: all.flatMap((c) => c.questions),
    artifacts: all.map((c) => c.artifact),
    harnessId: harness.id,
    runnerId,
    triggers: [clerk.chat, clerk.button, expert.chat, expert.button, stem.triggerId],
    words: [...all.map((c) => c.word), memory],
  };
  return { owner, db, engine, ana, bo, mia, clerk, expert, start, tool, all, lantern, memory, given };
}

/** What each reader gives `as`, by its call: what it answers (a stream's first event), or nothing when it refuses. */
async function readBy(s: Awaited<ReturnType<typeof setup>>, as: Context) {
  const read = new Map<string, string>();
  for (const [path, inputs] of Object.entries(READERS))
    for (const input of inputs(s.given)) {
      const name = `${path} ${JSON.stringify(input)}`;
      try {
        const out: unknown = await call(procedureOf(router, path) as never, input as never, { context: as as never });
        if (typeof (out as { next?: unknown } | undefined)?.next === "function") {
          const events = out as AsyncGenerator<unknown>;
          read.set(name, JSON.stringify((await events.next()).value));
          await events.return(undefined);
        } else read.set(name, JSON.stringify(out) ?? "");
      } catch (err) {
        // A wrong input would prove nothing.
        expect((err as { code?: string }).code, `${name}: ${String(err)}`).toMatch(/^(NOT_FOUND|FORBIDDEN)$/);
      }
    }
  for (const id of s.all.flatMap((c) => c.files)) {
    const file = await openAttachment(s.owner.db, s.owner.files, as.ownerId, id);
    if (file) read.set(`file ${id}`, await new Response(file.body as never).text());
  }
  return read;
}

/** What each tool gives the Job `as`. */
async function readByJob(s: Awaited<ReturnType<typeof setup>>, as: JobIdentity) {
  const read = new Map<string, string>();
  const inputs = { ...TOOL_READERS, ...Object.fromEntries(PLATFORM_TOOLS.flatMap((t) => (READERS[t.path] ? [[t.name, READERS[t.path]!]] : []))) };
  for (const [name, of] of Object.entries(inputs))
    for (const input of of(s.given)) {
      const done = await s.tool(as, name, input ?? {});
      expect(JSON.stringify(done), name).not.toContain("Invalid input");
      if (done.ok) read.set(`${name} ${JSON.stringify(input)}`, JSON.stringify(done.output));
    }
  return read;
}

/** The calls whose answer holds one of `texts`. */
const telling = (read: Map<string, string>, texts: string[]) => [...read].filter(([, out]) => texts.some((text) => out.includes(text))).map(([name]) => name);

test(
  "conversation readers › nobody else reads a private conversation by any of them; shared, that one alone opens; no longer shared, none again",
  { timeout: 600_000 },
  async () => {
    const s = await setup();
    const { lantern, all, memory } = s;
    const jobs = [
      await s.start(s.bo, s.clerk.id, s.clerk.chat),
      await s.start(s.bo, s.clerk.id, s.clerk.button),
      await s.start(s.mia, s.clerk.id, s.clerk.button),
      // Ana's own Job in no conversation, whose transcript the workspace reads.
      await s.start(s.ana, s.clerk.id, s.clerk.button),
    ];
    await s.engine.idle();
    const people = [s.bo, s.mia, s.owner];
    const others = all.filter((c) => c !== lantern);

    // Each is there to be found: its person finds every word, with every reader of a run by its id.
    const hers = await readBy(s, s.ana);
    for (const word of s.given.words) expect(telling(hers, [word]), word).not.toEqual([]);
    for (const path of ["runs.get", "runs.stream", "jobs.get"])
      for (const c of all)
        expect(
          telling(hers, [c.word]).filter((name) => name.startsWith(path)),
          `${path} ${c.word}`,
        ).toHaveLength(2);
    for (const c of all) expect(c.files.map((id) => hers.get(`file ${id}`))).toEqual([c.word, `unsent-${c.word}`]);
    // The unsent one too: only here.
    expect(telling(hers, ["unsent-lantern"])).not.toEqual([]);

    /** No word of `hidden`, nor of the private memory, and no id of theirs but in the Audit of those who manage the workspace. */
    const closed = async (hidden: typeof all) => {
      const words = [...hidden.map((c) => c.word), memory, ...all.map((c) => `unsent-${c.word}`)];
      const ids = hidden.flatMap((c) => c.ids);
      for (const person of people) {
        const read = await readBy(s, person);
        expect(telling(read, words), person.ownerId).toEqual([]);
        expect(
          telling(read, ids).filter((name) => !name.startsWith("audit.list")),
          person.ownerId,
        ).toEqual([]);
      }
      for (const job of jobs) {
        const read = await readByJob(s, job);
        expect(telling(read, words), `a Job of ${job.ownerId}`).toEqual([]);
        expect(telling(read, ids), `a Job of ${job.ownerId}`).toEqual([]);
      }
    };
    // The commands of a message field, read through the runner its session is on: only its person writes there, shared or not.
    const commands = { agentId: s.clerk.id, runId: lantern.job.runId };
    expect(hers.has(`assistantCommands ${JSON.stringify(commands)}`)).toBe(true);
    const noCommands = async () => {
      for (const person of people) await expect(call(router.assistantCommands, commands, { context: person })).rejects.toMatchObject({ code: "NOT_FOUND" });
    };
    await closed(all);
    await noCommands();

    const { version } = await call(router.runs.share, { runId: lantern.job.runId, version: 0 }, { context: s.ana });
    await closed(others);
    await noCommands();
    for (const person of people) {
      const read = await readBy(s, person);
      for (const path of ["runs.get", "runs.stream", "jobs.get"])
        expect(
          telling(read, [lantern.word]).filter((name) => name.startsWith(path)),
          `${path} as ${person.ownerId}`,
        ).toHaveLength(2);
      expect(lantern.files.map((id) => read.get(`file ${id}`))).toEqual([lantern.word, undefined]);
      expect(telling(read, [lantern.word]).some((name) => name.startsWith("artifacts.get"))).toBe(true);
      expect(telling(read, [lantern.job.runId]).some((name) => name.startsWith("runs.conversations"))).toBe(true);
    }
    // Nor does it read the others itself any more: what it says now, everyone reads.
    const own = await readByJob(s, lantern.job);
    expect(telling(own, [lantern.word])).not.toEqual([]);
    expect(telling(own, [...others.flatMap((c) => [c.word, ...c.ids]), memory])).toEqual([]);

    await call(router.runs.unshare, { runId: lantern.job.runId, version }, { context: s.ana });
    await closed(all);
    // What the sharing itself recorded tells who, when and which, never what.
    const rows = await s.db.select().from(audit).where(eq(audit.resourceId, lantern.job.runId));
    expect(rows.filter((r) => r.action.startsWith("conversation.")).map((r) => r.action)).toEqual(["conversation.shared", "conversation.unshared"]);
    expect(JSON.stringify(rows)).not.toContain(lantern.word);
  },
);

// A read is several statements, and the access check is one of them: between any two, its person may stop sharing and go on.
test(
  "conversation readers › a colleague's read under way when its person stops sharing gives nothing written after, wherever it was",
  { timeout: 600_000 },
  async () => {
    const s = await setup();
    const { ana, bo, db, lantern, owner } = s;
    const { runId } = lantern.job;
    const job = await s.start(bo, s.clerk.id, s.clerk.button);
    await s.engine.idle();

    const its = [runId, lantern.consulted.runId];
    // Both are paused, for what the spending reads and a manager's Inbox tell: the conversation at the workspace's budget, and
    // what it consulted at its limit per Job.
    const pause = (of: string, paused: "budget" | "jobLimit") =>
      db
        .update(stepRuns)
        .set({ pendingAction: { kind: "deliver", paused, need: 1 } as never })
        .where(eq(stepRuns.runId, of));
    await pause(runId, "budget");
    await pause(lantern.consulted.runId, "jobLimit");
    await db.update(runs).set({ jobTriggerId: null, jobTriggerName: null }).where(eq(runs.id, lantern.consulted.runId));
    const spent = async (id: string, of: string) => ({
      ...{ id, runId: of, stepRunId: (await launchedStep(db, of)).id, harnessId: s.given.harnessId, model: "m" },
      ...{ workspaceId: owner.workspaceId, at: new Date(), agentId: s.expert.id, agentName: "Expert", costMicros: 6_000_000 },
      ...{ inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 1 },
    });
    // The agent's other call: the month tells everyone what an agent spent in all, never what one conversation's Job did.
    await db.insert(spendingCalls).values([await spent("call_lantern", lantern.consulted.runId), await spent("call_other", job.runId)]);
    let { version } = await call(router.runs.share, { runId, version: 0 }, { context: ana });
    let late: string[] = [];
    /** Ana stops sharing, then everything her conversation holds says a word it never said while it was shared. */
    const stopAndGoOn = async () => {
      ({ version } = await call(router.runs.unshare, { runId, version }, { context: ana }));
      // A number, as what it spent may tell it too; and the year it last paused.
      const word = String(9_000_000_000 + version);
      const year = 2100 + version;
      late = [word, `"${year}-01-01T`];
      // As she writes them, whatever scope the read she interrupts runs in.
      await inScope({ userId: ana.ownerId, workspaceId: ana.workspaceId }, async () => {
        await db
          .update(spendingCalls)
          .set({ costMicros: Number(word) })
          .where(eq(spendingCalls.id, "call_lantern"));
        await db.insert(audit).values({
          ...{ id: `paused_${version}`, workspaceId: owner.workspaceId, ownerId: "ana", actor: { type: "job", runId }, at: new Date(Date.UTC(year, 0, 1)) },
          ...{ action: "job.paused", resourceType: "job", resourceId: runId, jobId: runId, result: "ok", details: {} },
        });
        await db.update(messages).set({ text: word }).where(inArray(messages.runId, its));
        await db.update(artifacts).set({ title: word, code: word }).where(eq(artifacts.id, lantern.artifact));
        await db.update(runs).set({ error: word }).where(inArray(runs.id, its));
        await db
          .update(stepRuns)
          .set({ outputs: { said: word } })
          .where(inArray(stepRuns.runId, its));
        await db
          .update(proposals)
          .set({ items: [{ tool: "tables_create", input: { name: word } }] as never })
          .where(eq(proposals.runId, runId));
        const [approval, consult] = lantern.questions;
        await db
          .update(questions)
          .set({ payload: { kind: "permission", toolName: "request_approval", input: { message: word }, canAlwaysAllow: false } })
          .where(eq(questions.id, approval!));
        await db
          .update(questions)
          .set({ payload: { kind: "consult", agentId: s.expert.id, question: word }, answer: { kind: "consult", text: word } as never })
          .where(eq(questions.id, consult!));
      });
    };
    // Outside a transaction, each statement is one: what another person does lands between two of them.
    type Query = (...args: unknown[]) => Promise<unknown>;
    const client = (db as unknown as { $client: { query: Query } }).$client;
    const query: Query = client.query.bind(client);
    let left = 0;
    const spy = vi.spyOn(client, "query").mockImplementation(async (...args) => {
      const out = await query(...args);
      if (left > 0 && --left === 0) await stopAndGoOn();
      return out;
    });
    onTestFinished(() => spy.mockRestore());

    const answer = async (read: () => Promise<unknown>) => {
      try {
        return JSON.stringify(await read()) ?? "";
      } catch (err) {
        expect((err as { code?: string }).code, String(err)).toMatch(/^(NOT_FOUND|FORBIDDEN)$/);
        return "";
      }
    };
    /** Each reader, once opened: what it then reads. */
    const readers: Record<string, () => Promise<() => Promise<unknown>>> = {};
    const streamed = (events: unknown) => events as AsyncGenerator<unknown>;
    const reading = (path: string, input: unknown, as: Context) => async () => async () => {
      const out: unknown = await call(procedureOf(router, path) as never, input as never, { context: as as never });
      if (typeof (out as { next?: unknown } | undefined)?.next !== "function") return out;
      try {
        return (await streamed(out).next()).value;
      } finally {
        await streamed(out).return(undefined);
      }
    };
    for (const [path, inputs] of Object.entries(READERS))
      for (const input of inputs(s.given)) readers[`${path} ${JSON.stringify(input)}`] = reading(path, input, bo);
    // The item of a Job at its limit goes to whoever manages the workspace.
    readers["a manager's Inbox"] = reading("questions.notices", { status: "all" }, owner);
    const tools = { ...TOOL_READERS, ...Object.fromEntries(PLATFORM_TOOLS.flatMap((t) => (READERS[t.path] ? [[t.name, READERS[t.path]!]] : []))) };
    for (const [name, inputs] of Object.entries(tools))
      for (const input of inputs(s.given)) readers[`a Job's ${name} ${JSON.stringify(input)}`] = async () => () => s.tool(job, name, input ?? {});
    // An open page: each kind of row, read again as it changes.
    const [step] = await db.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.runId, runId));
    const rows = { run: runId, step: step!.id, message: "asked_lantern", question: lantern.questions[0]! };
    for (const [kind, id] of Object.entries(rows) as [keyof typeof rows, string][])
      readers[`an open page, ${kind}`] = async () => {
        const events = streamed(await call(router.runs.stream, { runId }, { context: bo }));
        await events.next();
        return async () => {
          s.engine.events.publish(runId, { type: "changed", rows: [{ kind, id }] });
          try {
            return (await events.next()).value;
          } finally {
            await events.return(undefined);
          }
        };
      };

    const told: string[] = [];
    const tried: string[] = [];
    const tells = (out: string) => [lantern.word, ...late, ...its].some((text) => out.includes(text));
    for (const [name, open] of Object.entries(readers)) {
      // Only those that tell of it while it is shared have something to keep back.
      const shown = await answer(await open());
      if (!tells(shown)) continue;
      tried.push(name);
      const gave: number[] = [];
      const list = name.startsWith("jobs.list ");
      for (let after = 1; ; after++) {
        const read = await open();
        left = after;
        const out = await answer(read);
        const ended = left > 0;
        left = 0;
        // It sent fewer statements: each gap was tried.
        if (ended) {
          // One that reads a run by its id ends on the check: stopped any sooner, it refuses; the list of Jobs leaves it out.
          // The lists of conversations and of runs read all under one snapshot.
          if (list || /^(?!runs.conversations)[^ ]+ \{"(runId|id)":"(run|art)_/.test(name)) expect(Math.min(...gave), name).toBe(after - 1);
          break;
        }
        if (late.some((text) => out.includes(text))) told.push(`${name}, after ${after}`);
        // A list still answers with what else it holds; anything else that answers at all gave something.
        if (list ? tells(out) : out) gave.push(after);
        ({ version } = await call(router.runs.share, { runId, version }, { context: ana }));
      }
    }
    for (const path of [
      "runs.get",
      "runs.stream",
      "jobs.get",
      "jobs.consults",
      "artifacts.get",
      "runs.conversations",
      "a Job's jobs_get",
      "an open page, question",
      "spending.job",
      "spending.waits",
      "a manager's Inbox",
    ])
      expect(
        tried.some((name) => name.startsWith(path)),
        path,
      ).toBe(true);
    expect(told).toEqual([]);
  },
);
