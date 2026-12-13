import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, directorySkills, proposals, runs } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, onCloudSession, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import type { SkillsDirectory } from "../plugins/skills-directory.ts";
import { callPlatformTool, type JobIdentity } from "./call.ts";
import { proposalView, takeItem } from "./proposals.ts";
import { STEERING_TOOL_ON_CLI } from "./steered.ts";

// Community skill search (`skills_search`): it sends only the words its person approved, to the
// directory the server names; what comes back steers the Job; a CLI Job can't run steered yet, so
// it is refused this and the marketplace reads; the server setting turns the directory off.

const BASE = "https://skills.example";

/** A directory with one audited skill for "code review", recording each URL asked. */
function fakeDirectory(): SkillsDirectory & { asked: string[] } {
  const asked: string[] = [];
  const routes: Record<string, unknown> = {
    "/api/search?q=code+review": { skills: [{ id: "acme/skills/code-review", name: "code-review", source: "acme/skills", installs: 5000 }] },
    "/api/v1/skills/audit/acme/skills/code-review": { audits: [{ provider: "Socket", status: "pass" }] },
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
  const stem = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context });
  const job: JobIdentity = {
    runId: (await call(router.jobs.start, { triggerId: stem.triggerId }, { context })).runId,
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    agentId: stem.agentId,
  };
  const tool = (name: string, input: unknown) => callPlatformTool(context, job, name, input);
  /** Its session as a cloud harness runs it: the only one that can run steered today. */
  const onCloud = () => onCloudSession(context.db, job.runId);
  const approved = async (items: unknown[]) => {
    const proposed = (await tool("propose", { outcome: "Set it up", difference: "It works once approved.", items })) as {
      ok: true;
      output: { proposalId: string };
    };
    expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true });
    await approveAs(context.db, proposed.output.proposalId, context.ownerId);
    return proposed.output.proposalId;
  };
  const steered = async () => (await context.db.select({ at: runs.steeredAt }).from(runs).where(eq(runs.id, job.runId)))[0]!.at !== null;
  const rows = (action: "job.steered" | "platform.call") =>
    context.db
      .select({ result: audit.result, details: audit.details })
      .from(audit)
      .where(and(eq(audit.action, action), eq(audit.workspaceId, context.workspaceId)));
  return { context, job, tool, onCloud, approved, steered, rows };
}

const search = { queries: ["code review"] };

test("skills search › runs only with the words its person approved, and its results steer the Job", async () => {
  const dir = fakeDirectory();
  const s = await setup(dir);
  await s.onCloud();
  // Unapproved: refused, and nothing is sent.
  expect(await s.tool("skills_search", search)).toMatchObject({ ok: false, error: expect.stringContaining("approval") });
  const id = await s.approved([{ tool: "skills_search", input: search }]);
  // The card shows the words and where they go.
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items[0]).toMatchObject({ input: search, shown: { directory: BASE } });
  // A search is approved on its own: never beside another item, whose output it could name.
  expect(
    await s.tool("propose", {
      outcome: "Set it up",
      difference: "It works once approved.",
      items: [
        { tool: "tables_create", input: { name: "Clients" } },
        { tool: "skills_search", input: { queries: [{ $item: 0 }] } },
      ],
    }),
  ).toMatchObject({ ok: false, error: expect.stringContaining("proposal of its own") });
  // Nothing the card can't show: an invisible character is refused.
  expect(
    await s.tool("propose", {
      outcome: "Set it up",
      difference: "It works once approved.",
      items: [{ tool: "skills_search", input: { queries: ["code\u200breview"] } }],
    }),
  ).toMatchObject({ ok: false });
  expect(
    await s.tool("propose", {
      outcome: "Set it up",
      difference: "It works once approved.",
      items: [{ tool: "skills_search", input: { queries: ["code\ufe0freview"] } }],
    }),
  ).toMatchObject({ ok: false });
  for (const hidden of ["cafe\u0301", "code\u2800review", "\uff43\uff4f\uff44\uff45 review"])
    expect(
      await s.tool("propose", {
        outcome: "Set it up",
        difference: "It works once approved.",
        items: [{ tool: "skills_search", input: { queries: [hidden] } }],
      }),
    ).toMatchObject({ ok: false });
  // Other words than the approved ones: refused, and nothing is sent.
  expect(await s.tool("skills_search", { queries: ["code review", "secrets"] })).toMatchObject({ ok: false });
  expect(dir.asked).toEqual([]);
  expect(await s.steered()).toBe(false);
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
  expect(calls.find((r) => r.result === "ok")?.details).toEqual({ tool: "skills_search", proposalId: id, item: 0, queries: 1, found: 1 });
  expect(JSON.stringify(calls)).not.toContain("code review");
  // Once only.
  dir.asked.length = 0;
  expect(await s.tool("skills_search", search)).toMatchObject({ ok: false });
  expect(dir.asked).toEqual([]);
  // Through proposal_apply too, the results come back with the item.
  const again = await s.approved([{ tool: "skills_search", input: search }]);
  expect(await s.tool("proposal_apply", { proposalId: again })).toMatchObject({
    ok: true,
    output: {
      items: [{ tool: "skills_search", outcome: "made", output: { queries: [{ query: "code review" }] } }],
      // A search sets nothing up.
      setup: { made: false, ready: false },
    },
  });
});

test("skills search › an approved search goes only to the directory its person read: a setting changed since needs a new approval", async () => {
  const dir = fakeDirectory();
  const s = await setup(dir);
  await s.onCloud();
  const id = await s.approved([{ tool: "skills_search", input: search }]);
  await s.approved([{ tool: "skills_search", input: search }]);
  s.context.skillsDirectory = { ...dir, url: "https://elsewhere.example" };
  // Through proposal_apply, and called directly as the platform skill says: refused, and nothing is sent.
  expect(await s.tool("proposal_apply", { proposalId: id })).toMatchObject({
    ok: true,
    output: { items: [{ tool: "skills_search", outcome: "refused", error: expect.stringContaining("changed since") }] },
  });
  expect(await s.tool("skills_search", search)).toMatchObject({ ok: false, error: expect.stringContaining("changed since") });
  expect(dir.asked).toEqual([]);
});

test("skills search › one cut off between its claim and its result fails once no search could still run, and is never sent again", async () => {
  const dir = fakeDirectory();
  const s = await setup(dir);
  await s.onCloud();
  const id = await s.approved([{ tool: "skills_search", input: search }]);
  // Taken, then its process went before the outcome was written.
  expect(await takeItem(s.context.db, s.job, "skills_search", search, { proposalId: id, index: 0 })).toMatchObject({ proposalId: id });
  const apply = () => s.tool("proposal_apply", { proposalId: id });
  // Still within a search's time: another call may be running it.
  expect(await apply()).toMatchObject({ ok: true, output: { items: [{ outcome: "being made" }] } });
  const [row] = await s.context.db.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, id));
  const claimed = new Date(Date.now() - 10 * 60_000).toISOString();
  await s.context.db
    .update(proposals)
    .set({ items: row!.items.map((item) => ({ ...item, usedAt: claimed })) })
    .where(eq(proposals.id, id));
  // Past it: failed, on the card too, and nothing goes out, through apply or directly.
  expect(await apply()).toMatchObject({
    ok: true,
    output: { items: [{ tool: "skills_search", outcome: "refused before", error: expect.stringContaining("may have reached") }] },
  });
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items[0]).toMatchObject({ used: true, pending: false, failed: true });
  expect(await s.tool("skills_search", search)).toMatchObject({ ok: false });
  expect(dir.asked).toEqual([]);
});

test("skills search › one held up between its claim and its send never sends, so a cut-off search can't go out later", async () => {
  const dir = fakeDirectory();
  const s = await setup(dir);
  await s.onCloud();
  const id = await s.approved([{ tool: "skills_search", input: search }]);
  // Each transaction (the claim, then marking the Job steered) takes two minutes.
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());
  const transaction = s.context.db.transaction.bind(s.context.db);
  const slow = vi.spyOn(s.context.db, "transaction").mockImplementation(async (...args: Parameters<typeof transaction>) => {
    const done = await transaction(...args);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    return done;
  });
  onTestFinished(() => slow.mockRestore());
  expect(await s.tool("proposal_apply", { proposalId: id })).toMatchObject({
    ok: true,
    output: { items: [{ tool: "skills_search", outcome: "refused", error: expect.stringContaining("held up") }] },
  });
  expect(dir.asked).toEqual([]);
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items[0]).toMatchObject({ used: true, pending: false, failed: true });
});

test("skills search › a CLI Job is refused the search and the marketplace reads, before anything is fetched, taken or steered", async () => {
  const dir = fakeDirectory();
  const s = await setup(dir);
  await s.approved([{ tool: "skills_search", input: search }]);
  for (const [name, input] of [
    ["skills_search", search],
    ["plugins_discover", {}],
    ["plugins_preview", { marketplaceId: "m_none", entryName: "x" }],
  ] as const)
    expect(await s.tool(name, input), name).toEqual({ ok: false, error: STEERING_TOOL_ON_CLI });
  expect(dir.asked).toEqual([]);
  expect(await s.steered()).toBe(false);
  // The approved item wasn't used up: on a cloud harness it runs.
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

test("skills search › with the directory turned off, it can't be proposed or called", async () => {
  const s = await setup(null);
  await s.onCloud();
  expect(
    await s.tool("propose", { outcome: "Set it up", difference: "It works once approved.", items: [{ tool: "skills_search", input: search }] }),
  ).toMatchObject({
    ok: false,
    error: expect.stringContaining("turned off"),
  });
  expect(await s.tool("skills_search", search)).toMatchObject({ ok: false });
  expect(await s.steered()).toBe(false);
});
