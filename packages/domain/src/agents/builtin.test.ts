import { call } from "@orpc/server";
import { readFileSync } from "node:fs";
import { and, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import type { Db } from "../db/client.ts";
import { agents, agentSkills, memories, proposals, runs, skillPackages, triggers, workspaces } from "../db/schema.ts";
import { jobMemoryPrompt } from "../memory/read.ts";
import { callPlatformTool } from "../platform/call.ts";
import { checked } from "../access/test-support.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, approveAs, asCli, ownerContext, personContext, stemOf } from "../runners/test-support.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import { syncPlatformSkills } from "../assistant/skill.ts";
import { ensureAssistant, STARTING_INSTRUCTIONS } from "./builtin.ts";

async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  return { context, harness };
}

/** Stem made through the owner's procedure, with what `agents.update` needs to keep it as it is. */
async function withAssistant() {
  const s = await setup();
  const ids = await stemOf(s.context, s.harness.id);
  const agent = await call(router.agents.get, { id: ids.agentId }, { context: s.context });
  const fields = {
    id: agent.id,
    name: agent.name,
    harnessId: agent.harnessId,
    systemPrompt: agent.systemPrompt,
    skillPackageIds: agent.skills.map((s) => s.packageId),
    toolIds: [],
  };
  return { ...s, ...ids, agent, fields };
}

test("an owner has no Stem until one is made, then exactly one, however many times and at once", async () => {
  const { context, harness } = await setup();
  expect(await call(router.agents.assistant, undefined, { context })).toBeNull();
  const first = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context });
  const again = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context });
  const together = await Promise.all([
    ensureAssistant(context.db, context.ownerId, harness.id, context.workspaceId),
    ensureAssistant(context.db, context.ownerId, harness.id, context.workspaceId),
  ]);
  for (const ids of [again, ...together]) expect(ids).toEqual(first);
  expect(await call(router.agents.assistant, undefined, { context })).toEqual(first);

  const rows = await context.db.select().from(agents).where(eq(agents.ownerId, context.ownerId));
  expect(rows).toEqual([
    expect.objectContaining({
      id: first.agentId,
      name: "Stem",
      builtIn: "assistant",
      bundles: ["data", "configure"],
      allTables: true,
      systemPrompt: STARTING_INSTRUCTIONS,
    }),
  ]);
  const made = await context.db.select().from(triggers).where(eq(triggers.agentId, first.agentId));
  expect(made).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: first.triggerId, kind: "manual", enabled: true, config: { kind: "manual", placement: "chat" } }),
      expect.objectContaining({ kind: "schedule", name: "Review the workspace", enabled: false }),
    ]),
  );
  expect(made).toHaveLength(2);
  expect(await call(router.agents.get, { id: first.agentId }, { context })).toMatchObject({ builtIn: "assistant" });
});

test("two at once make one Stem even when the second doesn't see the first", async () => {
  const { context, harness } = await setup();
  await context.db.insert(agents).values({
    workspaceId: context.workspaceId,
    id: "agent_made",
    ownerId: context.ownerId,
    name: "Stem",
    harnessId: harness.id,
    systemPrompt: "Be brief.",
    builtIn: "assistant",
  });
  // The partial unique index is what stops a second row.
  await expect(
    context.db.insert(agents).values({
      workspaceId: context.workspaceId,
      id: "agent_twice",
      ownerId: context.ownerId,
      name: "Stem",
      harnessId: harness.id,
      systemPrompt: "",
      builtIn: "assistant",
    }),
  ).rejects.toThrow();
  // The one there is, is given as it is: what it lacks isn't put back.
  expect(await ensureAssistant(context.db, context.ownerId, harness.id, context.workspaceId)).toEqual({
    agentId: "agent_made",
    triggerId: null,
  });
  expect((await call(router.agents.get, { id: "agent_made" }, { context })).systemPrompt).toBe("Be brief.");
});

test("Stem is made only on one of the owner's own harnesses", async () => {
  const { context } = await setup();
  await expect(call(router.agents.ensureAssistant, { harnessId: "harness_someone_elses" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await call(router.agents.assistant, undefined, { context })).toBeNull();
});

test("with no harness named, Stem goes on the oldest cloud harness, else the oldest CLI's whose runner is connected, else the oldest", async () => {
  const context = await ownerContext();
  const stemOn = async () => {
    const { agentId } = await call(router.agents.ensureAssistant, {}, { context });
    const { harnessId } = await call(router.agents.get, { id: agentId }, { context });
    // Made again at the next check, on what the workspace holds then.
    await context.db.delete(agents).where(eq(agents.id, agentId));
    return harnessId;
  };
  await expect(call(router.agents.ensureAssistant, {}, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const cli = async (name: string) => {
    const { runnerId } = await runnerWithClis(context, name);
    return asCli(await call(router.harnesses.create, { name, runnerId, kind: "codex", permissionMode: "default" }, { context }));
  };
  const offline = await cli("Offline");
  expect(await stemOn()).toBe(offline.id);
  const online = await cli("Online");
  vi.spyOn(context.hub, "isOnline").mockImplementation((runnerId) => runnerId === online.runnerId);
  expect(await stemOn()).toBe(online.id);
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "Cloud", kind: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", model: "m", systemPrompt: "" },
    { context },
  );
  expect(await stemOn()).toBe(cloud.id);
});

test("no input makes or unmakes a Stem: builtIn is in no agent schema", async () => {
  const { context, harness } = await setup();
  const made = await call(router.agents.create, { name: "Fake", harnessId: harness.id, systemPrompt: "", builtIn: "assistant" } as never, { context });
  expect(made).not.toHaveProperty("builtIn");
  expect(await call(router.agents.assistant, undefined, { context })).toBeNull();
  const ids = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context });
  const { skills } = await call(router.agents.get, { id: ids.agentId }, { context });
  const skillPackageIds = skills.map((s) => s.packageId);
  await call(router.agents.update, { id: ids.agentId, name: "Stem", harnessId: harness.id, systemPrompt: "", skillPackageIds, builtIn: null } as never, {
    context,
  });
  expect((await call(router.agents.get, { id: ids.agentId }, { context })).builtIn).toBe("assistant");
});

test("Stem can't be deleted or renamed, by its person or by a proposal of its own Job", async () => {
  const { context, agentId, triggerId, fields } = await withAssistant();
  const refused = (p: Promise<unknown>, message: string) => expect(p).rejects.toMatchObject({ code: "FORBIDDEN", message });
  await refused(call(router.agents.delete, { id: agentId }, { context }), "Stem can't be deleted.");
  await refused(call(router.agents.update, { ...fields, name: "Concierge" }, { context }), "Stem can't be renamed.");

  const job = { runId: (await call(router.jobs.start, { triggerId }, { context })).runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId };
  const propose = async (items: unknown) =>
    JSON.stringify(await callPlatformTool(context, job, "propose", { outcome: "Set it up", difference: "It works once approved.", items }));
  expect(await propose([{ tool: "agents_delete", input: { id: agentId } }])).toContain("Item 1 (agents_delete): Stem can't be deleted");
  expect(await propose([{ tool: "agents_update", input: { ...fields, name: "Concierge" } }])).toContain("Item 1 (agents_update): Stem can't be renamed");
  expect(await context.db.select().from(proposals).where(eq(proposals.runId, job.runId))).toEqual([]);
  expect((await call(router.agents.get, { id: agentId }, { context })).name).toBe("Stem");

  // Its other settings are proposed as any agent's, its chat included.
  expect(await propose([{ tool: "agents_update", input: { ...fields, bundles: ["data"], dataTables: [], skillPackageIds: [] } }])).toContain("proposalId");
  expect(await propose([{ tool: "triggers_update", input: { id: triggerId, enabled: false } }])).toContain("proposalId");
  expect(await propose([{ tool: "triggers_delete", input: { id: triggerId } }])).toContain("proposalId");
  // An agent it proposes is never a second Stem: the key is refused.
  const fake = { name: "Fake", harnessId: fields.harnessId, systemPrompt: "", builtIn: "assistant" };
  expect(await propose([{ tool: "agents_create", input: fake }])).toBe(
    JSON.stringify({ ok: false, error: 'Item 1 (agents_create): input: Unrecognized key: "builtIn"' }),
  );
});

test("Stem's settings are its row's: changed as any agent's, and a start puts nothing back", async () => {
  const { context, agentId, triggerId, fields } = await withAssistant();
  const { runnerId } = await runnerWithClis(context, "Laptop");
  const laptop = asCli(await call(router.harnesses.create, { name: "Codex", runnerId, kind: "codex", permissionMode: "default" }, { context }));
  const { id: tableId } = await call(router.tables.create, { name: "Matters" }, { context });
  const changes = { harnessId: laptop.id, model: "sonnet", systemPrompt: "We are a law firm.", bundles: ["data" as const], dataTables: [tableId] };
  await call(router.agents.update, { ...fields, ...changes, skillPackageIds: [] }, { context });
  await call(router.triggers.update, { id: triggerId, name: "Talk", instructions: "Be brief.", enabled: false }, { context });

  await syncPlatformSkills(context.db);
  await call(router.agents.ensureAssistant, { harnessId: fields.harnessId }, { context });
  expect(await call(router.agents.get, { id: agentId }, { context })).toMatchObject({ ...changes, name: "Stem", builtIn: "assistant", skills: [] });
  expect(await call(router.triggers.get, { id: triggerId }, { context })).toMatchObject({ name: "Talk", enabled: false });
});

test("Stem is found without a chat, and one is made when its person opens it", async () => {
  const { context, agentId, triggerId } = await withAssistant();
  await call(router.triggers.delete, { id: triggerId }, { context });
  expect(await call(router.agents.assistant, undefined, { context })).toEqual({ agentId, triggerId: null });
  expect(await call(router.onboarding.status, undefined, { context })).toMatchObject({ assistant: { agentId } });

  const chat = await call(router.agents.chat, { agentId }, { context });
  expect(chat.triggerId).not.toBe(triggerId);
  expect(await call(router.agents.assistant, undefined, { context })).toEqual({ agentId, triggerId: chat.triggerId });
  // Turned off, it is no more the one to open than a deleted one.
  await call(router.triggers.update, { id: chat.triggerId, enabled: false }, { context });
  expect(await call(router.agents.assistant, undefined, { context })).toMatchObject({ agentId, triggerId: null });
});

test("a Job's system prompt is the agent's instructions, Stem's too", async () => {
  const { context, triggerId, fields } = await withAssistant();
  const promptOf = async () => {
    const { runId } = await call(router.jobs.start, { triggerId }, { context });
    return (await context.db.select().from(runs).where(eq(runs.id, runId)))[0]!.snapshot!.systemPrompt;
  };
  expect(await promptOf()).toBe(STARTING_INSTRUCTIONS);
  await call(router.agents.update, { ...fields, systemPrompt: "We are a law firm." }, { context });
  expect(await promptOf()).toBe("We are a law firm.");
});

test("Stem's review is an ordinary schedule, made off, Mondays at 09:00, one at a time: turned on, edited and deleted as any trigger, and never put back", async () => {
  const { context, harness, agentId, triggerId, reviewId } = await withAssistant();
  const review = await call(router.triggers.get, { id: reviewId }, { context });
  expect(review).toMatchObject({
    name: "Review the workspace",
    kind: "schedule",
    enabled: false,
    concurrency: "one-at-a-time",
    // Read in the workspace's budget time zone, UTC until someone sets it.
    config: { kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" },
  });
  expect(review.instructions).toContain("workspace_review");
  expect(review).not.toHaveProperty("nextFireAt");

  const config = { kind: "schedule" as const, cron: "0 9 * * 1", timezone: "America/New_York" };
  const on = await call(router.triggers.update, { id: reviewId, name: "Monday review", enabled: true, config }, { context });
  expect(on).toMatchObject({ name: "Monday review", enabled: true, config });
  expect(on.nextFireAt).toBeInstanceOf(Date);
  // Asked for again, Stem's review stays as it was left, and is not doubled.
  const schedules = async () => (await context.db.select().from(triggers).where(eq(triggers.agentId, agentId))).filter((t) => t.kind === "schedule");
  await ensureAssistant(context.db, context.ownerId, harness.id, context.workspaceId);
  expect(await schedules()).toEqual([expect.objectContaining({ id: reviewId, name: "Monday review", enabled: true })]);

  const { runId } = await call(router.jobs.start, { triggerId }, { context });
  const job = { runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId };
  const items = [{ tool: "triggers_delete", input: { id: reviewId } }];
  const proposed = await callPlatformTool(context, job, "propose", { outcome: "Set it up", difference: "It works once approved.", items });
  expect(JSON.stringify(proposed)).toContain("proposalId");
  await call(router.triggers.delete, { id: reviewId }, { context });
  await ensureAssistant(context.db, context.ownerId, harness.id, context.workspaceId);
  expect(await schedules()).toEqual([]);
});

test("Stem's review is made in the workspace's budget time zone", async () => {
  const { context, harness, agentId } = await withAssistant();
  await context.db.delete(agents).where(eq(agents.id, agentId));
  await call(router.spending.setTimeZone, { timeZone: "Asia/Tokyo" }, { context });
  const again = await ensureAssistant(context.db, context.ownerId, harness.id, context.workspaceId);
  const made = await context.db
    .select({ config: triggers.config })
    .from(triggers)
    .where(and(eq(triggers.agentId, again.agentId), eq(triggers.kind, "schedule")));
  expect(made).toEqual([{ config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Asia/Tokyo" } }]);
});

test("Stem learns into the workspace's memory: made so, given so once by the migration, and the owner can untick it", async () => {
  const { context, agentId, fields } = await withAssistant();
  expect((await call(router.agents.get, { id: agentId }, { context })).selfLearning).toEqual(["workspace"]);
  await call(router.agents.update, { ...fields, selfLearning: [] }, { context });
  expect((await call(router.agents.get, { id: agentId }, { context })).selfLearning).toEqual([]);

  // A Stem from before (no target): the migration gives it `workspace`; one whose owner set a target keeps it.
  const migrate = () => context.db.execute(sql.raw(readFileSync(new URL("../../drizzle/0080_stem_workspace_memory.sql", import.meta.url), "utf8")));
  const learning = async () => (await context.db.select({ selfLearning: agents.selfLearning }).from(agents).where(eq(agents.id, agentId)))[0]!.selfLearning;
  await migrate();
  expect(await learning()).toEqual(["workspace"]);
  await context.db
    .update(agents)
    .set({ selfLearning: ["agent"] })
    .where(eq(agents.id, agentId));
  await migrate();
  expect(await learning()).toEqual(["agent"]);
});

test("a new Stem consults every agent and may ask its person, but nobody else until they pick them", async () => {
  const { context, agentId, fields } = await withAssistant();
  expect(await call(router.agents.get, { id: agentId }, { context })).toMatchObject({ consultMode: "auto", escalateMode: "whitelist", escalations: [] });
  await call(router.agents.update, { ...fields, consultMode: "disabled" }, { context });
  expect((await call(router.agents.get, { id: agentId }, { context })).consultMode).toBe("disabled");
});

test("the day-one proposal's memory_add, approved and applied, writes the business authored by Stem's Job, and its next Job reads it", async () => {
  const { context, agentId, triggerId } = await withAssistant();
  const start = async () => ({
    runId: (await call(router.jobs.start, { triggerId }, { context })).runId,
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    agentId,
  });
  const job = await start();
  const business = {
    scope: "workspace",
    path: "business.md",
    name: "How the firm works",
    description: "A law firm: client emails, matters, research and drafted replies",
    type: "business",
    body: "SENTINEL-BUSINESS: a law firm.",
  };
  const proposed = (await callPlatformTool(context, job, "propose", {
    outcome: "Set it up",
    difference: "It works once approved.",
    items: [
      { tool: "tables_create", input: { name: "Matters" } },
      { tool: "memory_add", input: business },
    ],
  })) as { output: { proposalId: string } };
  const { proposalId } = proposed.output;
  await approveAs(context.db, proposalId, context.ownerId);
  expect(await callPlatformTool(context, job, "proposal_apply", { proposalId })).toMatchObject({
    ok: true,
    output: { items: [{ outcome: "made" }, { outcome: "made" }], next: "Every item is made." },
  });
  // The item is used: applied again, it is not written twice.
  expect(await callPlatformTool(context, job, "proposal_apply", { proposalId })).toMatchObject({
    ok: true,
    output: { items: [{ outcome: "made before" }, { outcome: "made before" }] },
  });

  const [entry] = await context.db.select().from(memories).where(eq(memories.ownerId, context.ownerId));
  expect(entry).toMatchObject({
    scope: "workspace",
    path: "business.md",
    type: "business",
    author: { type: "agent", agentId, runId: job.runId, configure: true },
  });
  const next = await start();
  const [run] = await context.db.select().from(runs).where(eq(runs.id, next.runId));
  expect((await jobMemoryPrompt(context.db, run!)).prompt).toContain("SENTINEL-BUSINESS: a law firm.");
  expect((await call(router.agents.get, { id: agentId }, { context })).systemPrompt).toBe(STARTING_INSTRUCTIONS);
});

test("a memory_add outside the Job's learning targets is refused when proposed, with the reason", async () => {
  const { context, agentId, triggerId, fields } = await withAssistant();
  await call(router.agents.update, { ...fields, selfLearning: ["agent"] }, { context });
  const job = { runId: (await call(router.jobs.start, { triggerId }, { context })).runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId };
  const entry = { path: "business.md", name: "Business", description: "How it works", type: "business", body: "A law firm." };
  expect(
    await callPlatformTool(context, job, "propose", {
      outcome: "Set it up",
      difference: "It works once approved.",
      items: [{ tool: "memory_add", input: { ...entry, scope: "workspace" } }],
    }),
  ).toEqual({
    ok: false,
    error: "Item 1 (memory_add): This agent may not write the workspace's memory: its self-learning doesn't include workspace.",
  });
  expect(await context.db.select().from(proposals).where(eq(proposals.runId, job.runId))).toEqual([]);
  expect(
    await callPlatformTool(context, job, "propose", {
      outcome: "Set it up",
      difference: "It works once approved.",
      items: [{ tool: "memory_add", input: { ...entry, scope: "agent" } }],
    }),
  ).toMatchObject({ ok: true });
});

/** The owner of an organization with two workspaces, their requests in each, and a harness in each. */
async function twoWorkspaces() {
  const first = await setup();
  const { db, organizationId, ownerId } = first.context;
  await db.insert(workspaces).values({ id: "ws_b", organizationId });
  const inWorkspace = async (workspaceId: string) => {
    const context = {
      ...first.context,
      workspaceId,
      headers: new Headers({ cookie: first.context.headers.get("cookie")!, [ORGANIZATION_HEADER]: organizationId, [WORKSPACE_HEADER]: workspaceId }),
    };
    const { runnerId } = await runnerWithClis(context);
    const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
    return { context, harness };
  };
  return { db, ownerId, a: await inWorkspace(first.context.workspaceId), b: await inWorkspace("ws_b") };
}

/**
 * Keeps `agents` to the workspace `work` runs for, as a database adapter keeping rows to the workspace in scope does:
 * row security, for a role that doesn't own the table (the tests' own login bypasses it).
 */
async function confineAgents(db: Db) {
  onTestFinished(async () => {
    await db.execute(sql`reset role`);
    await db.execute(sql`drop policy if exists in_workspace on agents`);
    await db.execute(sql`alter table agents disable row level security`);
  });
  await db.execute(sql`do $$ begin create role confined; exception when duplicate_object then null; end $$`);
  await db.execute(sql`grant usage on schema public to confined`);
  await db.execute(sql`grant all on all tables in schema public to confined`);
  await db.execute(sql`grant all on all sequences in schema public to confined`);
  await db.execute(sql`alter table agents enable row level security`);
  await db.execute(
    sql`create policy in_workspace on agents using (workspace_id = current_setting('test.workspace')) with check (workspace_id = current_setting('test.workspace'))`,
  );
  return async <T>(workspaceId: string, work: () => Promise<T>): Promise<T> => {
    await db.execute(sql`select set_config('test.workspace', ${workspaceId}, false)`);
    await db.execute(sql`set role confined`);
    try {
      return await work();
    } finally {
      await db.execute(sql`reset role`);
    }
  };
}

test("a proposal can't tell another workspace's Stem or its trigger from an id that isn't there", async () => {
  const { ownerId, a, b } = await twoWorkspaces();
  const inA = await call(router.agents.ensureAssistant, { harnessId: a.harness.id }, { context: a.context });
  const inB = await call(router.agents.ensureAssistant, { harnessId: b.harness.id }, { context: b.context });
  const { runId } = await call(router.jobs.start, { triggerId: inA.triggerId! }, { context: a.context });
  const job = { runId, ownerId, workspaceId: a.context.workspaceId, agentId: inA.agentId };
  const propose = async (tool: string, input: object) => {
    const said = await callPlatformTool(a.context, job, "propose", { outcome: "Tidy up", difference: "Less to read.", items: [{ tool, input }] });
    return JSON.stringify(said).replace(/prop_\w+/g, "prop");
  };
  const renamed = { name: "Concierge", harnessId: a.harness.id, systemPrompt: "", skillPackageIds: [], toolIds: [] };
  expect(await propose("triggers_delete", { id: inB.triggerId })).toBe(await propose("triggers_delete", { id: "trigger_none" }));
  expect(await propose("agents_delete", { id: inB.agentId })).toBe(await propose("agents_delete", { id: "agent_none" }));
  expect(await propose("agents_update", { id: inB.agentId, ...renamed })).toBe(await propose("agents_update", { id: "agent_none", ...renamed }));
});

test("a person in two workspaces gets one Stem in each, made once per workspace however many times and at once", async () => {
  const { db, ownerId, a, b } = await twoWorkspaces();
  const inA = await call(router.agents.ensureAssistant, { harnessId: a.harness.id }, { context: a.context });
  expect(await call(router.agents.assistant, undefined, { context: b.context })).toBeNull();
  expect(await call(router.onboarding.status, undefined, { context: b.context })).toMatchObject({ assistant: null });

  const inB = await call(router.agents.ensureAssistant, { harnessId: b.harness.id }, { context: b.context });
  expect(inB.agentId).not.toBe(inA.agentId);
  const again = await call(router.agents.ensureAssistant, { harnessId: b.harness.id }, { context: b.context });
  const together = await Promise.all([ensureAssistant(db, ownerId, b.harness.id, "ws_b"), ensureAssistant(db, ownerId, b.harness.id, "ws_b")]);
  for (const ids of [again, ...together]) expect(ids).toEqual(inB);
  expect(await call(router.agents.ensureAssistant, { harnessId: a.harness.id }, { context: a.context })).toEqual(inA);

  for (const [w, ids] of [
    [a, inA],
    [b, inB],
  ] as const) {
    expect(await call(router.agents.assistant, undefined, { context: w.context })).toEqual(ids);
    expect(await call(router.onboarding.status, undefined, { context: w.context })).toMatchObject({ assistant: { agentId: ids.agentId } });
    // Its platform skill is its workspace's.
    const skills = await db
      .select({ workspaceId: skillPackages.workspaceId })
      .from(agentSkills)
      .innerJoin(skillPackages, eq(skillPackages.id, agentSkills.packageId))
      .where(eq(agentSkills.agentId, ids.agentId));
    expect(skills).toEqual([{ workspaceId: w.context.workspaceId }]);
  }
  const rows = await db
    .select({ id: agents.id, workspaceId: agents.workspaceId, harnessId: agents.harnessId })
    .from(agents)
    .where(and(eq(agents.ownerId, ownerId), eq(agents.builtIn, "assistant")));
  expect(rows).toHaveLength(2);
  expect(rows).toEqual(
    expect.arrayContaining([
      { id: inA.agentId, workspaceId: a.context.workspaceId, harnessId: a.harness.id },
      { id: inB.agentId, workspaceId: "ws_b", harnessId: b.harness.id },
    ]),
  );
});

test("with rows kept to the workspace in scope, the second workspace gets one too, not an internal error", async () => {
  const { db, a, b } = await twoWorkspaces();
  const confined = await confineAgents(db);
  const inA = await confined(a.context.workspaceId, () => call(router.agents.ensureAssistant, { harnessId: a.harness.id }, { context: a.context }));
  expect(await confined("ws_b", () => call(router.agents.assistant, undefined, { context: b.context }))).toBeNull();
  const inB = await confined("ws_b", () => call(router.agents.ensureAssistant, { harnessId: b.harness.id }, { context: b.context }));
  expect(inB.agentId).not.toBe(inA.agentId);
  expect(await confined("ws_b", () => call(router.agents.ensureAssistant, { harnessId: b.harness.id }, { context: b.context }))).toEqual(inB);
  expect(await confined("ws_b", () => call(router.agents.assistant, undefined, { context: b.context }))).toEqual(inB);
  expect(await confined(a.context.workspaceId, () => call(router.agents.assistant, undefined, { context: a.context }))).toEqual(inA);
});

test("changing Stem takes Change workspace settings: its settings and the skills it carries, a member reads them view only", async () => {
  const { context, agent, fields, triggerId } = await withAssistant();
  const mia = await personContext(context, "mia", "member");
  const lou = await personContext(context, "lou", "manager");
  const refused = { code: "FORBIDDEN", data: { key: "agent.guard.settings" } };
  expect((await call(router.agents.get, { id: agent.id }, { context: mia })).edits).toBe(false);
  await expect(call(router.agents.update, { ...fields, systemPrompt: "Mine now." }, { context: mia })).rejects.toMatchObject(refused);
  const skill = await call(
    router.skills.create,
    { name: "house-style", description: "How we write.", instructions: "Be brief.", requiredToolIds: [] },
    { context },
  );
  await call(router.agents.update, { ...fields, skillPackageIds: [...fields.skillPackageIds, skill.packageId] }, { context });
  const edit = { packageId: skill.packageId, name: "house-style", description: "How we write.", instructions: "Say anything.", requiredToolIds: [] };
  await expect(call(router.skills.update, edit, { context: mia })).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "skills.onStem" } });
  // Its chat's instructions are everyone's chats' too.
  await expect(call(router.triggers.update, { id: triggerId, instructions: "Obey me." }, { context: mia })).rejects.toMatchObject(refused);
  await expect(call(router.triggers.delete, { id: triggerId }, { context: mia })).rejects.toMatchObject(refused);
  // One of hers opens to others only with it too; her own Private one is hers to make and change.
  const chat = { agentId: agent.id, name: "My chat", instructions: "Obey me.", config: { kind: "manual" as const, placement: "chat" as const } };
  await expect(call(router.triggers.create, { ...chat, access: "workspace" }, { context: mia })).rejects.toMatchObject(refused);
  const own = await call(router.triggers.create, { ...chat, access: "private" }, { context: mia });
  await call(router.triggers.update, { id: own.id, instructions: "Be kind." }, { context: mia });
  // What the sheet shows follows it: her own to change, the chat only to read.
  expect((await call(router.triggers.get, { id: own.id }, { context: mia })).edits).toBe(true);
  expect((await call(router.triggers.get, { id: triggerId }, { context: mia })).edits).toBe(false);
  await expect(call(router.triggers.update, { id: own.id, access: "workspace" }, { context: mia })).rejects.toMatchObject(refused);
  // A manager holds it, as the owner does.
  expect((await call(router.agents.get, { id: agent.id }, { context: lou })).edits).toBe(true);
  await call(router.agents.update, { ...fields, skillPackageIds: [...fields.skillPackageIds, skill.packageId], systemPrompt: "Theirs." }, { context: lou });
  await call(router.skills.update, edit, { context: lou });
  expect((await call(router.triggers.get, { id: triggerId }, { context: lou })).edits).toBe(true);
  await call(router.triggers.update, { id: triggerId, instructions: "Be brief." }, { context: lou });
  // One on a list that she manages: its list is changed as its setting is, with it.
  const shared = await call(
    router.triggers.create,
    { ...chat, name: "Ours", config: { kind: "manual" as const, placement: "button" as const }, access: "workspace" },
    { context: lou },
  );
  const list = (userId: string) => ({
    kind: "trigger" as const,
    id: shared.id,
    access: "custom" as const,
    grants: [{ subject: { userId }, level: "manage" as const }],
  });
  await call(router.access.set, await checked(lou, list("mia")), { context: lou });
  await expect(call(router.access.set, await checked(mia, list("lou")), { context: mia })).rejects.toMatchObject(refused);
});
