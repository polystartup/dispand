import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, directorySkills, pageVersions, proposals, teamPermissions, teams } from "../db/schema.ts";
import { approvalPermissions, mayReceive, type Received } from "../questions/receive.ts";
import { ensureBuiltinTeams } from "../workspace/permissions.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { proposalView } from "../platform/proposals.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, ownerContext, personContext, runnerWithClis, stemOf } from "../runners/test-support.ts";
import { lawFirmMarket } from "../plugins/test-support.ts";
import { KEPT_VERSIONS } from "./versions.ts";

// `pages_build`: an agent makes a page only of an artifact it showed, only once a person approved it, and the page is
// exactly the code that person was shown.

const CODE = `<button id="go">Count</button><script>document.getElementById("go").addEventListener("click", () => {});</script>`;

async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const stem = await stemOf(context, harness.id);
  const start = async (): Promise<JobIdentity> => ({
    runId: (await call(router.jobs.start, { triggerId: stem.triggerId }, { context })).runId,
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    agentId: stem.agentId,
  });
  const job = await start();
  const tool = (name: string, input: unknown, by = job) => callPlatformTool(context, by, name, input);
  const show = async (code: string, format = "html", by = job) => {
    const shown = await tool("artifact_show", { title: "Stock", format, code }, by);
    expect(shown, JSON.stringify(shown)).toMatchObject({ ok: true });
    return (shown as { output: { artifactId: string } }).output.artifactId;
  };
  const propose = (artifactId: string, powers?: object) =>
    tool("propose", {
      outcome: "A stock page",
      difference: "Everyone sees it.",
      items: [{ tool: "pages_build", input: { artifactId, title: "Stock", ...(powers && { powers }) } }],
    });
  return { context, harness, job, start, tool, show, propose };
}

test("pages build › a page is made of the artifact its person approved, for the whole workspace, and is pinned for them", async () => {
  const s = await setup();
  const artifactId = await s.show(CODE);
  const input = { artifactId, title: "Stock" };
  expect(await s.tool("pages_build", input)).toMatchObject({ ok: false, error: expect.stringContaining("approval") });
  const proposed = await s.propose(artifactId);
  expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true });
  const { proposalId } = (proposed as { output: { proposalId: string } }).output;
  await approveAs(s.context.db, proposalId, s.context.ownerId);
  const told: unknown[] = [];
  const unsubscribe = s.context.engine.events.subscribe(s.job.runId, (event) => told.push(event));
  const applied = await s.tool("proposal_apply", { proposalId });
  unsubscribe();
  // The open chat reads its card again, which then opens the page.
  expect(told).toContainEqual({ type: "question", question: expect.objectContaining({ proposalId }) });
  expect(applied).toMatchObject({ ok: true, output: { items: [{ tool: "pages_build", outcome: "made", id: expect.stringMatching(/^page_/) }] } });
  const id = (applied as { output: { items: { id: string }[] } }).output.items[0]!.id;
  expect(await call(router.pages.get, { id }, { context: s.context })).toMatchObject({ title: "Stock", built: { version: 1, code: CODE } });
  expect((await call(router.pages.list, undefined, { context: s.context })).find((p) => p.id === id)).toMatchObject({
    built: true,
    pinnedAt: expect.any(Date),
  });
  // The card in the chat opens it from the item.
  expect((await proposalView(s.context.db, s.context.ownerId, proposalId))!.items[0]).toMatchObject({ used: true, createdId: id });
  // Once: the same call again takes a new approval.
  expect(await s.tool("pages_build", input)).toMatchObject({ ok: false });

  await call(router.pages.rename, { id, title: "Stock by warehouse" }, { context: s.context });
  await call(router.pages.delete, { id }, { context: s.context });
  const rows = await s.context.db
    .select({ action: audit.action, actor: audit.actor, details: audit.details })
    .from(audit)
    .where(and(eq(audit.resourceType, "page"), eq(audit.resourceId, id)))
    .orderBy(audit.at, audit.id);
  const person = { type: "user", userId: s.context.ownerId };
  expect(rows).toEqual([
    { action: "platform.call", actor: { type: "job", runId: s.job.runId }, details: { tool: "pages_build", proposalId, item: 0 } },
    { action: "page.renamed", actor: person, details: {} },
    { action: "page.deleted", actor: person, details: {} },
  ]);
});

test("pages build › a change is the page's next version, for everyone: its name and its pins stay", async () => {
  const s = await setup();
  /** Proposes `code` for the page `pageId`, or a new one, and applies it once approved. */
  const build = async (code: string, changes?: { pageId: string; version: number }, meanwhile?: (proposalId: string) => Promise<unknown>) => {
    const input = { artifactId: await s.show(code), title: "Renamed by the agent", changes };
    const proposed = await s.tool("propose", { outcome: "A page", difference: "Everyone sees it.", items: [{ tool: "pages_build", input }] });
    if (!proposed.ok) return proposed.error;
    const { proposalId } = proposed.output as { proposalId: string };
    await meanwhile?.(proposalId);
    await approveAs(s.context.db, proposalId, s.context.ownerId);
    const applied = await s.tool("proposal_apply", { proposalId });
    return applied.ok ? (applied.output as { items: { id?: string; error?: string }[] }).items[0]! : applied.error;
  };
  const { id } = (await build("<p>One</p>")) as { id: string };
  await call(router.pages.rename, { id, title: "Stock" }, { context: s.context });
  await call(router.pages.setPinned, { id, pinned: false }, { context: s.context });
  expect(await s.tool("pages_list", {})).toEqual({ ok: true, output: [{ id, title: "Stock", version: 1 }] });
  expect(await s.tool("pages_get", { id })).toEqual({ ok: true, output: { id, title: "Stock", version: 1, code: "<p>One</p>", powers: {} } });

  await build("<p>Two</p>", { pageId: id, version: 1 }, async (proposalId) =>
    // The card names the page as it is now.
    expect(await proposalView(s.context.db, s.context.ownerId, proposalId)).toMatchObject({ names: { [id]: { kind: "page", name: "Stock" } } }),
  );
  expect(await call(router.pages.get, { id }, { context: s.context })).toMatchObject({ title: "Stock", built: { version: 2, code: "<p>Two</p>" } });
  expect(await call(router.pages.list, undefined, { context: s.context })).toEqual([expect.objectContaining({ id, title: "Stock", pinnedAt: null })]);

  // Approved against version 2, when another change is in: that one isn't undone.
  expect(JSON.stringify(await build("<p>Late</p>", { pageId: id, version: 2 }, () => build("<p>Three</p>", { pageId: id, version: 2 })))).toContain(
    "The page changed since",
  );
  expect(await call(router.pages.get, { id }, { context: s.context })).toMatchObject({ built: { version: 3, code: "<p>Three</p>" } });

  // Made from a version that isn't the page's any more: refused before anyone is asked.
  expect(await build("<p>Stale</p>", { pageId: id, version: 2 })).toContain("The page changed since");

  // Its latest versions are kept, and no more.
  await s.context.db
    .insert(pageVersions)
    .values(Array.from({ length: KEPT_VERSIONS - 1 }, (_, i) => ({ pageId: id, version: i + 4, code: "", powers: {}, approvedBy: s.context.ownerId })));
  await build("<p>Last</p>", { pageId: id, version: KEPT_VERSIONS + 2 });
  const kept = await s.context.db.select({ version: pageVersions.version }).from(pageVersions).where(eq(pageVersions.pageId, id)).orderBy(pageVersions.version);
  expect(kept.map((v) => v.version)).toEqual(Array.from({ length: KEPT_VERSIONS }, (_, i) => i + 4));

  // A person's own page of widgets is no page an agent reads or changes; nor is one that is gone.
  const own = await call(router.pages.create, { title: "Mine" }, { context: s.context });
  for (const other of [own.id, "page_gone"]) {
    expect(await build("<p>No</p>", { pageId: other, version: 1 })).toContain("no page an agent built");
    expect(await s.tool("pages_get", { id: other })).toMatchObject({ ok: false });
  }
  const gone = () => call(router.pages.delete, { id }, { context: s.context });
  expect(JSON.stringify(await build("<p>No</p>", { pageId: id, version: KEPT_VERSIONS + 3 }, gone))).toContain("The page was deleted since");
});

test("pages build › only whoever decides is given the code, and only while it waits", async () => {
  const s = await setup();
  const { proposalId } = ((await s.propose(await s.show(CODE))) as { output: { proposalId: string } }).output;
  const seen = async (reader: string | JobIdentity) => (await proposalView(s.context.db, reader, proposalId))!.items[0]!;
  await s.context.db.update(proposals).set({ status: "asked" }).where(eq(proposals.id, proposalId));
  expect(await seen(s.context.ownerId)).toMatchObject({ code: CODE });
  // The agent wrote it: its own reads don't carry it again.
  expect(await seen(s.job)).not.toHaveProperty("code");
  await approveAs(s.context.db, proposalId, s.context.ownerId);
  expect(await seen(s.context.ownerId)).not.toHaveProperty("code");
});

test("pages build › the addresses a page would invite are shown to a manager deciding, never to the Job", async () => {
  const s = await setup();
  const people = [{ email: "ana@example.com", role: "member" }];
  const { proposalId } = ((await s.propose(await s.show(CODE), { invitePeople: { people } })) as { output: { proposalId: string } }).output;
  const seen = async (reader: string | JobIdentity) => (await proposalView(s.context.db, reader, proposalId))!.items[0]!;
  expect(await seen(s.context.ownerId)).toMatchObject({ input: { powers: { invitePeople: { people } } } });
  expect(await seen(s.job)).toMatchObject({ input: { powers: { invitePeople: { people: [{ email: "", role: "member" }] } } } });
});

test("pages build › a page's Approval goes only to someone who holds every permission its powers name", async () => {
  const s = await setup();
  const { proposalId } = ((await s.propose(await s.show(CODE), { readAudit: true, stopJobs: true })) as { output: { proposalId: string } }).output;
  // As the Approval of the proposal reads it: its run, the proposal, an Approval's payload.
  // A run every manager reads, not the owner's own chat.
  const agent = await call(router.agents.create, { name: "Desk", harnessId: s.harness.id, systemPrompt: "" }, { context: s.context });
  const press = { agentId: agent.id, name: "Press", instructions: "Help.", config: { kind: "manual", placement: "button" } } as const;
  const trigger = await call(router.triggers.create, press, { context: s.context });
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: s.context });
  const q = { runId, proposalId, payload: { kind: "permission", toolName: "propose" } } as Received;
  expect(await approvalPermissions(s.context.db, q)).toEqual(["audit"]);
  await s.context.db.delete(teams).where(eq(teams.workspaceId, s.context.workspaceId));
  await ensureBuiltinTeams(s.context.db, s.context.workspaceId);
  await personContext(s.context, "mia", "manager");
  expect(await mayReceive(s.context.db, "mia", q)).toBe(true);
  const [managers] = await s.context.db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.workspaceId, s.context.workspaceId), eq(teams.builtin, "managers")));
  await s.context.db.delete(teamPermissions).where(and(eq(teamPermissions.teamId, managers!.id), eq(teamPermissions.permission, "audit")));
  expect(await mayReceive(s.context.db, "mia", q)).toBe(false);
  expect(await mayReceive(s.context.db, s.context.ownerId, q)).toBe(true);
});

test("pages build › a page that installs plugins is proposed only as plugins_preview read them, and its card names each entry's marketplace and commit", async () => {
  const s = await setup();
  Object.assign(s.context, { gitFileUrls: true });
  const fx = lawFirmMarket();
  try {
    const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: s.context });
    const entry = { marketplaceId: market.id, entryName: "law-firm" };
    const { reviewed } = await call(router.plugins.preview, entry, { context: s.context });
    const artifactId = await s.show(CODE);
    const offer = (p: object) => s.propose(artifactId, { installPlugins: { plugins: [{ ...entry, reviewed, skills: ["legal-research"], ...p }] } });
    expect(await offer({ entryName: "other" })).toMatchObject({ ok: false, error: expect.stringContaining("no marketplace") });
    expect(await offer({ skills: ["nope"] })).toMatchObject({ ok: false, error: expect.stringContaining("nope") });
    expect(await offer({ reviewed: "x".repeat(64) })).toMatchObject({ ok: false, error: expect.stringContaining("changed since") });
    // From a repository the skill directory found: a Job's install item shows its files, a page's card never does.
    const listed = { workspaceId: s.context.workspaceId, skillId: "acme/law-firm/legal-research", name: "legal-research", page: "https://skills.example/x" };
    await s.context.db.insert(directorySkills).values({ ...listed, repository: fx.repo.url, installs: 1, audits: [] });
    expect(await offer({})).toMatchObject({ ok: false, error: expect.stringContaining("skill directory") });
    await s.context.db.delete(directorySkills).where(eq(directorySkills.workspaceId, s.context.workspaceId));
    const proposed = await offer({});
    expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true });
    const view = await proposalView(s.context.db, s.context.ownerId, (proposed as { output: { proposalId: string } }).output.proposalId);
    expect(view!.items[0]!.shown).toMatchObject({
      plugins: [{ ...entry, marketplace: fx.repo.url, sha: expect.stringMatching(/^[0-9a-f]{40}$/), skills: ["legal-research"] }],
    });
    expect(view!.consequences.map((c) => c.kind)).toContain("access");
  } finally {
    fx.remove();
  }
});

test("pages build › a page may do what its approved card said, on tables of its workspace", async () => {
  const s = await setup();
  const artifactId = await s.show(CODE);
  const { id: tableId } = await call(router.tables.create, { name: "Warehouses" }, { context: s.context });
  expect(await s.propose(artifactId, { read: ["table_gone"] })).toMatchObject({ ok: false, error: expect.stringContaining("table_gone") });
  expect(await s.propose(artifactId, { erase: "all" })).toMatchObject({ ok: false });
  const powers = { read: [tableId] };
  const { proposalId } = ((await s.propose(artifactId, powers)) as { output: { proposalId: string } }).output;
  // The card reads the tables by name.
  expect(await proposalView(s.context.db, s.context.ownerId, proposalId)).toMatchObject({
    items: [{ input: { powers } }],
    names: { [tableId]: { kind: "table", name: "Warehouses" } },
  });
  await approveAs(s.context.db, proposalId, s.context.ownerId);
  const applied = (await s.tool("proposal_apply", { proposalId })) as { output: { items: { id: string }[] } };
  const { id } = applied.output.items[0]!;
  expect(await call(router.pages.use, { id, version: 1, call: "tables_list", input: {} }, { context: s.context })).toEqual([
    expect.objectContaining({ id: tableId }),
  ]);
});

test("pages build › the card names the agents a page's changes start, as the server found them", async () => {
  const s = await setup();
  const artifactId = await s.show(CODE);
  const table = async (name: string) => {
    const { id } = await call(router.tables.create, { name }, { context: s.context });
    await call(router.tables.setPrimitive, { id, primitive: true }, { context: s.context });
    return id;
  };
  const [orders, clients] = [await table("Orders"), await table("Clients")];
  const on = (tableId: string, operations: ("created" | "updated")[]) =>
    call(
      router.triggers.create,
      { agentId: s.job.agentId, name: `${tableId} ${operations.join()}`, instructions: "Look at it.", config: { kind: "primitive", tableId, operations } },
      { context: s.context },
    );
  await on(orders, ["created"]);
  const off = await on(clients, ["updated"]);
  await call(router.triggers.update, { id: off.id, enabled: false }, { context: s.context });
  const shown = async (powers: object) => {
    const proposed = await s.propose(artifactId, powers);
    expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true });
    const view = await proposalView(s.context.db, s.context.ownerId, (proposed as { output: { proposalId: string } }).output.proposalId);
    return { shown: view!.items[0]!.shown, names: view!.names, consequences: view!.consequences.map((c) => c.kind) };
  };
  const starts = [{ agentId: s.job.agentId, tableIds: [orders] }];
  const named = { [s.job.agentId]: expect.objectContaining({ kind: "agent" }), [orders]: expect.objectContaining({ name: "Orders" }) };
  expect(await shown({ addRows: [orders] })).toMatchObject({ shown: { starts }, names: named, consequences: ["information"] });
  // Through "all" too, where the powers name no table. Turned off, a trigger starts nothing.
  expect(await shown({ addRows: "all", changeRows: "all" })).toMatchObject({ shown: { starts }, names: named });
  // A change its trigger doesn't wait for, another table, a read.
  for (const powers of [{ changeRows: [orders] }, { addRows: [clients] }, { read: "all" }, { createTables: true }])
    expect(await shown(powers)).toMatchObject({ shown: undefined });
  expect((await shown({ deleteTables: "all" })).consequences).toEqual(["information", "loss"]);
});

test("pages build › a page names the buttons and workflows it starts, none that opens a chat", async () => {
  const s = await setup();
  const artifactId = await s.show(CODE);
  const trigger = (placement: "button" | "chat") =>
    call(
      router.triggers.create,
      { agentId: s.job.agentId, name: "Reorder", instructions: "Reorder what is low.", config: { kind: "manual", placement } },
      { context: s.context },
    );
  const button = await trigger("button");
  const workflow = await call(router.workflows.create, { name: "Count" }, { context: s.context });
  const powers = { startAgents: [button.id], startWorkflows: [workflow.id] };
  const proposed = await s.propose(artifactId, powers);
  expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true });
  expect(await proposalView(s.context.db, s.context.ownerId, (proposed as { output: { proposalId: string } }).output.proposalId)).toMatchObject({
    names: {
      [button.id]: { kind: "trigger", name: "Reorder", detail: { key: "agent.ofAgent" } },
      [workflow.id]: { kind: "workflow", name: "Count" },
    },
    consequences: [{ kind: "information" }, { kind: "running" }],
  });
  const chat = await trigger("chat");
  for (const [wrong, why] of [
    [{ startAgents: [chat.id] }, "no button of an agent"],
    [{ startAgents: ["trigger_gone"] }, "no button of an agent"],
    [{ startWorkflows: ["wf_gone"] }, "no workflow a page can start"],
  ] as const)
    expect(await s.propose(artifactId, wrong)).toMatchObject({ ok: false, error: expect.stringContaining(why) });
  // Each is named: what can cost money is never "all".
  expect(await s.propose(artifactId, { startAgents: "all" })).toMatchObject({ ok: false });
});

test("pages build › a page names the workspace triggers it turns on and off, by id or agent, never a private one", async () => {
  const s = await setup();
  const artifactId = await s.show(CODE);
  const trigger = (name: string, access?: "private") =>
    call(
      router.triggers.create,
      { agentId: s.job.agentId, name, instructions: "Reorder what is low.", config: { kind: "manual", placement: "button" }, ...(access ? { access } : {}) },
      { context: s.context },
    );
  const open = await trigger("Reorder");
  const own = await trigger("Mine", "private");
  const proposed = await s.propose(artifactId, { switchTriggers: { triggers: [open.id], agents: [s.job.agentId] } });
  expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true });
  expect(await proposalView(s.context.db, s.context.ownerId, (proposed as { output: { proposalId: string } }).output.proposalId)).toMatchObject({
    names: { [open.id]: { kind: "trigger", name: "Reorder", detail: { key: "agent.ofAgent" } }, [s.job.agentId]: { kind: "agent" } },
  });
  for (const [wrong, why] of [
    [{ triggers: [own.id] }, "no trigger of this workspace open to everyone"],
    [{ triggers: ["trigger_gone"] }, "no trigger of this workspace open to everyone"],
    [{ agents: ["agent_gone"] }, "no agent of this workspace open to everyone"],
  ] as const)
    expect(await s.propose(artifactId, { switchTriggers: wrong })).toMatchObject({ ok: false, error: expect.stringContaining(why) });
  // Something to turn on and off: by id, by agent, or both.
  expect(await s.propose(artifactId, { switchTriggers: {} })).toMatchObject({ ok: false });
});

test("pages build › a page asks people and teams of its workspace, and the card names a team as one", async () => {
  const s = await setup();
  const artifactId = await s.show(CODE);
  const { id: tableId } = await call(router.tables.create, { name: "Expenses" }, { context: s.context });
  const team = await call(router.workspace.createTeam, { name: "Finance", people: [] }, { context: s.context });
  const ask = (to: string[]) => ({ read: [tableId], askApproval: { to, changes: { changeRows: [tableId] } } });
  expect(await s.propose(artifactId, ask(["team_gone"]))).toMatchObject({ ok: false, error: expect.stringContaining("no team of this workspace") });
  expect(await s.propose(artifactId, ask(["usr_gone"]))).toMatchObject({ ok: false, error: expect.stringContaining("doesn't approve") });
  const { proposalId } = ((await s.propose(artifactId, ask([s.context.ownerId, team.id]))) as { output: { proposalId: string } }).output;
  expect(await proposalView(s.context.db, s.context.ownerId, proposalId)).toMatchObject({
    names: { [team.id]: { kind: "team", name: "Finance" }, [s.context.ownerId]: { kind: "person" } },
  });
});

test("pages build › deleting rows names the tables whose cells it clears", async () => {
  const s = await setup();
  const artifactId = await s.show(CODE);
  const { id: clients } = await call(router.tables.create, { name: "Clients" }, { context: s.context });
  const { id: orders } = await call(router.tables.create, { name: "Orders" }, { context: s.context });
  await call(router.fields.create, { tableId: orders, name: "Client", type: "reference", referencesTableId: clients }, { context: s.context });
  expect(await s.propose(artifactId, { deleteRows: [clients] })).toMatchObject({
    ok: false,
    error: expect.stringContaining("clears the cells of another table"),
  });
  expect(await s.propose(artifactId, { deleteRows: [clients, orders] })).toMatchObject({ ok: true });
  expect(await s.propose(artifactId, { deleteRows: [orders] })).toMatchObject({ ok: true });
});

test("pages build › a page is proposed alone, so its card always shows what it may do", async () => {
  const s = await setup();
  const artifactId = await s.show(CODE);
  for (const tool of ["pages_build", "mcp__job__pages_build"])
    expect(
      await s.tool("propose", {
        outcome: "A stock page and its table",
        difference: "Everyone sees it.",
        items: [
          { tool: "tables_create", input: { name: "Warehouses" } },
          { tool, input: { artifactId, title: "Stock", powers: { read: "all" } } },
        ],
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("a proposal of its own") });
});

test("pages build › refuses another Job's artifact, an image, and a handler that would never run", async () => {
  const s = await setup();
  expect(await s.propose("art_missing")).toMatchObject({ ok: false, error: expect.stringContaining("names no artifact of this Job") });
  const other = await s.start();
  expect(await s.propose(await s.show(CODE, "html", other))).toMatchObject({ ok: false, error: expect.stringContaining("names no artifact of this Job") });
  expect(await s.propose(await s.show("<svg></svg>", "svg"))).toMatchObject({ ok: false, error: expect.stringContaining("html artifact") });
  expect(await s.propose(await s.show(`<button class="a" onclick="go()">Go</button>`))).toMatchObject({
    ok: false,
    error: expect.stringContaining("addEventListener"),
  });
  expect(await s.propose(await s.show(`<form id="f"></form><script>f.addEventListener("submit", save)</script>`))).toMatchObject({
    ok: false,
    error: expect.stringContaining("submit never fires"),
  });
  // In a script's string it is text, which the page's policy never runs.
  expect(await s.propose(await s.show(`<p></p><script>document.body.innerHTML = '<img onerror="go()">'</script>`))).toMatchObject({ ok: true });
});
