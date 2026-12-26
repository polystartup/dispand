import { readFile } from "node:fs/promises";
import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { fakeModel, say, use } from "../cloud/test-model.ts";
import { audit, directorySkills, messages, proposals, questions, runs } from "../db/schema.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { router } from "../rpc/router.ts";
import { asCli, onCloudSession, ownerContext, runnerWithClis, stemOf } from "../runners/test-support.ts";
import type { SkillsDirectory } from "../plugins/skills-directory.ts";
import { callPlatformTool, type JobIdentity } from "./call.ts";
import { platformToolCaller } from "./cloud.ts";
import { STEERING_TOOL_ON_CLI } from "./steered.ts";

// Community skill search (`skills_search`): an ordinary call, as we decided, never an item of a proposal. It sends only
// keywords, every one shown in the call's row of the conversation, to the directory the server names; what comes back
// steers the Job; a CLI Job can't run steered yet, so it is refused this and the marketplace reads; the server setting
// turns the directory off.

const BASE = "https://skills.example";

/** A directory with one audited skill for "code review", recording each URL asked. */
function fakeDirectory(): SkillsDirectory & { asked: string[] } {
  const asked: string[] = [];
  const routes: Record<string, unknown> = {
    "/api/search?q=code+review": { skills: [{ id: "acme/skills/code-review", name: "code-review", source: "acme/skills", installs: 5000 }] },
    "/api/v1/skills/audit/acme/skills/code-review": { audits: [{ provider: "Socket", status: "pass" }] },
    "/api/search?q=release+notes": { skills: [] },
  };
  return {
    url: BASE,
    asked,
    fetch: (async (input: string | URL) => {
      asked.push(String(input));
      const body = routes[String(input).slice(BASE.length)];
      return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 });
    }) as typeof fetch,
  };
}

/** Stem's Job on a CLI harness, its directory given or not; `onCloud` makes its session a cloud one. */
async function setup(directory: SkillsDirectory | null = fakeDirectory()) {
  const base = await ownerContext();
  const context: typeof base & { skillsDirectory?: SkillsDirectory } = { ...base, ...(directory ? { skillsDirectory: directory } : {}) };
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const stem = await stemOf(context, harness.id);
  const job: JobIdentity = {
    runId: (await call(router.jobs.start, { triggerId: stem.triggerId }, { context })).runId,
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    agentId: stem.agentId,
  };
  const tool = (name: string, input: unknown) => callPlatformTool(context, job, name, input);
  /** Its session as a cloud harness runs it: the only one that can run steered today. */
  const onCloud = () => onCloudSession(context.db, job.runId);
  const steered = async () => (await context.db.select({ at: runs.steeredAt }).from(runs).where(eq(runs.id, job.runId)))[0]!.at !== null;
  const rows = (action: "job.steered" | "platform.call") =>
    context.db
      .select({ result: audit.result, details: audit.details })
      .from(audit)
      .where(and(eq(audit.action, action), eq(audit.workspaceId, context.workspaceId)));
  return { context, job, tool, onCloud, steered, rows };
}

const search = { queries: ["code review"] };

test("skills search › runs as an ordinary call with keywords only, and its results steer the Job, which searches on", async () => {
  const dir = fakeDirectory();
  const s = await setup(dir);
  await s.onCloud();
  // Nothing the conversation can't show: an invisible character, another spelling, too many words for its row. Nothing is sent.
  for (const hidden of ["code​review", "code️review", "café", "code⠀review", "ｃｏｄｅ review"])
    expect(await s.tool("skills_search", { queries: [hidden] }), hidden).toMatchObject({ ok: false });
  const long = { queries: Array.from({ length: 8 }, (_, i) => `kind of work number ${i}`) };
  expect(await s.tool("skills_search", long)).toMatchObject({ ok: false, error: expect.stringContaining("characters in all") });
  expect(dir.asked).toEqual([]);
  expect(await s.steered()).toBe(false);
  // Never an item of a proposal: it needs no approval.
  expect(
    await s.tool("propose", { outcome: "Set it up", difference: "It works once approved.", items: [{ tool: "skills_search", input: search }] }),
  ).toMatchObject({ ok: false, error: expect.stringContaining("skills_search") });
  const found = await s.tool("skills_search", search);
  expect(found).toMatchObject({
    ok: true,
    output: {
      queries: [{ query: "code review", skills: [{ id: "acme/skills/code-review", repository: "acme/skills", installs: 5000 }] }],
      leftOut: { flagged: 0, unaudited: 0, fewInstalls: 0 },
    },
  });
  expect(dir.asked[0]).toBe(`${BASE}/api/search?q=code+review`);
  // What it read is kept: an install from that repository is a community skill (`plugins/community.ts`).
  expect(await s.context.db.select().from(directorySkills)).toMatchObject([
    { workspaceId: s.context.workspaceId, skillId: "acme/skills/code-review", repository: "github.com/acme/skills", installs: 5000 },
  ]);
  expect(await s.steered()).toBe(true);
  expect(await s.rows("job.steered")).toEqual([expect.objectContaining({ details: expect.objectContaining({ reason: "skill-search" }) })]);
  // Its Audit row counts searches and results: never the words.
  const calls = (await s.rows("platform.call")).filter((r) => (r.details as { tool?: string }).tool === "skills_search");
  expect(calls.find((r) => r.result === "ok")?.details).toEqual({ tool: "skills_search", queries: 1, found: 1 });
  expect(JSON.stringify(calls)).not.toContain("code review");
  // Steered now, it searches again: a read a steered Job calls freely (`platform/steered.ts`).
  dir.asked.length = 0;
  expect(await s.tool("skills_search", search)).toMatchObject({ ok: true });
  expect(dir.asked[0]).toBe(`${BASE}/api/search?q=code+review`);
});

test("skills search › its row in the conversation shows every word it sent", async () => {
  const base = await ownerContext();
  const dir = fakeDirectory();
  const model = fakeModel(use("skills_search", { queries: ["code review", "release notes"] }), say("Found one."));
  const engine = createEngine(base.db, base.hub, base.secrets, base.dataEvents, { tools: platformToolCaller(() => context), client: model.client });
  const context = { ...base, engine, skillsDirectory: dir };
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  const agent = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context });
  // The unpriced model counts at the dearest rates: the configure tools alone would pause the Job at the default limit.
  await call(router.spending.setJobLimit, { scope: "workspace", cents: 100_000 }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Search.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  await vi.waitFor(async () => expect((await context.db.select().from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("succeeded"));
  expect(dir.asked.filter((url) => url.includes("/api/search"))).toEqual([`${BASE}/api/search?q=code+review`, `${BASE}/api/search?q=release+notes`]);
  const rows = await context.db
    .select({ role: messages.role, text: messages.text, args: messages.args })
    .from(messages)
    .where(eq(messages.runId, runId))
    .orderBy(messages.position);
  // In its name and, opened, as what it was given.
  expect(rows).toEqual([
    { role: "tool", text: 'skills_search: "code review", "release notes"', args: [{ name: "queries", value: '[\n  "code review",\n  "release notes"\n]' }] },
    { role: "assistant", text: "Found one.", args: null },
  ]);
  await engine.stop();
});

test("skills search › a CLI Job is refused the search and the marketplace reads, before anything is fetched or steered", async () => {
  const dir = fakeDirectory();
  const s = await setup(dir);
  for (const [name, input] of [
    ["skills_search", search],
    ["plugins_discover", {}],
    ["plugins_preview", { marketplaceId: "m_none", entryName: "x" }],
  ] as const)
    expect(await s.tool(name, input), name).toEqual({ ok: false, error: STEERING_TOOL_ON_CLI });
  expect(dir.asked).toEqual([]);
  expect(await s.steered()).toBe(false);
  // On a cloud harness it runs.
  await s.onCloud();
  expect(await s.tool("skills_search", search)).toMatchObject({ ok: true });
});

test("skills search › reading the owner's marketplaces steers a cloud Job too", async () => {
  const s = await setup();
  await s.onCloud();
  expect(await s.tool("plugins_discover", {})).toMatchObject({ ok: true });
  expect(await s.steered()).toBe(true);
  expect(await s.rows("job.steered")).toEqual([expect.objectContaining({ details: expect.objectContaining({ reason: "plugins-discover" }) })]);
});

test("skills search › with the directory turned off, it is refused before the Job is steered", async () => {
  const s = await setup(null);
  await s.onCloud();
  expect(await s.tool("skills_search", search)).toMatchObject({ ok: false, error: expect.stringContaining("turned off") });
  expect(await s.steered()).toBe(false);
});

test("skills search › 0211 removes every proposal that held a search, whatever its state, and no other", async () => {
  const s = await setup();
  const item = (more: object = {}) => [{ tool: "skills_search", input: search, ...more }];
  const used = { usedAt: "2026-12-17T10:00:00.000Z" };
  const rows = [
    { id: "p_draft", status: "draft" as const, items: item() },
    { id: "p_asked", status: "asked" as const, items: item() },
    { id: "p_approved", status: "approved" as const, items: item() },
    { id: "p_applied", status: "approved" as const, items: item(used) },
    { id: "p_pending", status: "approved" as const, items: item({ ...used, pending: true }) },
    { id: "p_declined", status: "declined" as const, items: item() },
    { id: "p_table", status: "approved" as const, items: [{ tool: "tables_create", input: { name: "Clients" }, ...used }] },
  ];
  await s.context.db.insert(proposals).values(rows.map((r) => ({ ...r, runId: s.job.runId, agentId: s.job.agentId })));
  const approval = (id: string, proposalId: string) => ({
    id,
    runId: s.job.runId,
    placement: "chat" as const,
    kind: "approval" as const,
    payload: { kind: "choice" as const, questions: [] },
    status: "pending" as const,
    proposalId,
  });
  await s.context.db.insert(questions).values([approval("q_search", "p_asked"), approval("q_table", "p_table")]);
  for (const statement of (await readFile(new URL("../../drizzle/0211_skills_search_direct.sql", import.meta.url), "utf8")).split("--> statement-breakpoint"))
    await s.context.db.execute(sql.raw(statement));
  expect((await s.context.db.select({ id: proposals.id }).from(proposals)).map((p) => p.id)).toEqual(["p_table"]);
  // The search's Approval stays, unattached, so its person can still answer it; another proposal's keeps its own.
  expect(await s.context.db.select({ id: questions.id, proposalId: questions.proposalId }).from(questions).orderBy(questions.id)).toEqual([
    { id: "q_search", proposalId: null },
    { id: "q_table", proposalId: "p_table" },
  ]);
});
