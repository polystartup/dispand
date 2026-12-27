import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, audit, proposals } from "../db/schema.ts";
import { previewDraft } from "../plugins/setup-draft.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, ownerContext, personContext, runnerWithClis, stemOf } from "../runners/test-support.ts";
import { callPlatformTool, type JobIdentity, type ToolResult } from "./call.ts";
import { proposalView } from "./proposals.ts";

/** A small firm's setup: a table, an agent on a catalog tool with its trigger, and one that must run code with its own. */
const draft = (over: object = {}) => ({
  business: "Acme Law",
  tables: [{ name: "Clients", primitive: true, fields: [{ name: "Email", type: "text" }] }],
  agents: [
    { name: "Intake", systemPrompt: "Open a client for each new email.", tables: ["Clients"], tools: ["catalog:gmail"] },
    { name: "Builder", harness: "cli", systemPrompt: "Build the client portal.", tables: ["Clients"] },
  ],
  triggers: [
    { name: "New client", agent: "Intake", config: { kind: "primitive", table: "Clients", operations: ["created"] } },
    { name: "Weekly", agent: "Builder", config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } },
  ],
  pages: [{ title: "Clients desk", purpose: "Lawyers see new clients.", powers: { read: ["Clients"] } }],
  ...over,
});

const ask = (d: object) => ({ outcome: "Acme Law's intake", difference: "New clients are opened from email.", draft: d });

/** `person`'s Stem conversation, Stem on a CLI harness or on a model. */
async function stem(cloud = false, person: "owner" | "lea" = "owner") {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = cloud
    ? await call(
        router.harnesses.create,
        { type: "cloud", name: "Model", kind: "openai-compatible", baseUrl: "https://model.example/v1", model: "m", systemPrompt: "" },
        { context: owner },
      )
    : asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const { agentId, triggerId } = await stemOf(owner, harness.id);
  const context = person === "lea" ? await personContext(owner, "lea", "member") : owner;
  const { runId } = await call(router.jobs.start, { triggerId }, { context });
  const job: JobIdentity = { runId, ownerId: context.ownerId, workspaceId: owner.workspaceId, agentId };
  const tool = (input: unknown) => callPlatformTool(context, job, "setup_propose", input);
  return { owner, context, job, harness, tool };
}

const output = (result: ToolResult) => {
  if (!result.ok) throw new Error(result.error);
  return result.output as { proposalId: string; drafted: string[]; pages: { title: string }[]; next: string; managerStep?: { drafted: string[] } };
};

test("a draft becomes the proposal Stem would make for it, on Stem's harness, under the business name; pages come after", async () => {
  const s = await stem();
  const made = output(await s.tool(ask(draft())));
  const [row] = await s.owner.db.select().from(proposals).where(eq(proposals.id, made.proposalId));
  const preview = previewDraft(draft(), () => s.harness.id);
  if ("problems" in preview) throw new Error("bad fixture");
  expect(row).toMatchObject({ plugin: "Acme Law", outcome: "Acme Law's intake", status: "draft", items: preview.items });
  expect(made.drafted).toEqual([]);
  expect(made.pages).toEqual([{ title: "Clients desk", purpose: "Lawyers see new clients.", tables: [], powers: { read: ["Clients"] } }]);
  expect(made.next).toContain("propose each page alone");
  const [recorded] = await s.owner.db.select().from(audit).where(eq(audit.action, "platform.call"));
  expect(recorded).toMatchObject({ resourceType: "proposal", resourceId: made.proposalId });
});

test("a draft's notes are kept with its proposal, for its card, and told to Stem", async () => {
  const s = await stem();
  const notes = ["send_message of Microsoft mail was Off for Intake: set it again"];
  const made = output(await s.tool(ask(draft({ notes }))));
  expect(made).toMatchObject({ notes });
  expect(await proposalView(s.owner.db, s.owner.ownerId, made.proposalId)).toMatchObject({ setupNotes: notes });
  const plain = output(await s.tool(ask(draft())));
  expect(plain).not.toHaveProperty("notes");
  expect(await proposalView(s.owner.db, s.owner.ownerId, plain.proposalId)).not.toHaveProperty("setupNotes");
});

test("with no CLI, an agent that must run code is kept as a draft, and its trigger waits for it", async () => {
  const s = await stem(true);
  const made = output(await s.tool(ask(draft())));
  expect(made.drafted).toEqual(["Builder"]);
  const [row] = await s.owner.db.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, made.proposalId));
  expect(row!.items.map((i) => i.tool)).toEqual([
    "tables_create",
    "fields_create",
    "tables_set_primitive",
    "tools_add_from_catalog",
    "agents_create",
    "agents_draft",
    "triggers_create",
  ]);
  expect(row!.items.find((i) => i.tool === "agents_draft")!.input).toMatchObject({ plugin: "Acme Law", name: "Builder", harness: "cli", tables: ["Clients"] });
  expect(row!.items.filter((i) => i.tool === "triggers_create").map((i) => (i.input as { name: string }).name)).toEqual(["New client"]);
});

test("what the draft can't make here comes back as problems, and nothing is proposed", async () => {
  const s = await stem();
  await call(router.tables.create, { name: "clients" }, { context: s.owner });
  const taken = await s.tool(ask(draft()));
  expect(taken).toMatchObject({ ok: false, error: expect.stringContaining("tables.0.name: The workspace already has a table “Clients”") });
  const unknown = await s.tool(
    ask(draft({ agents: [{ name: "Intake", systemPrompt: "Hi.", tools: ["catalog:no-such-tool"] }], triggers: [], tables: [], pages: [] })),
  );
  expect(unknown).toMatchObject({ ok: false, error: expect.stringContaining("no-such-tool") });
  const community = await s.tool(
    ask(
      draft({ agents: [{ name: "Intake", systemPrompt: "Hi.", communitySkills: [{ repository: "acme/skills", skill: "intake" }] }], triggers: [], pages: [] }),
    ),
  );
  expect(community).toMatchObject({ ok: false, error: expect.stringContaining("skills_search") });
  expect(await s.owner.db.select().from(proposals)).toEqual([]);
});

test("a member's setup leaves the catalog tool for a manager's step, and drafts the agent that needs it", async () => {
  const s = await stem(false, "lea");
  const made = output(await s.tool(ask(draft())));
  expect(made.managerStep?.drafted).toEqual(["Intake"]);
});

test("a draft an AI app wrote with a field its workflow's step doesn't have is still proposed, without it", async () => {
  const s = await stem();
  const def = {
    trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Start" } },
    steps: [{ id: "n_agent", key: "intake", type: "agent", name: "Intake", agentId: "Intake", prompt: "Go.", madeUp: 1 }],
    edges: [{ from: "n_start", to: "n_agent" }],
  };
  const made = output(await s.tool(ask(draft({ workflows: [{ name: "Open a client", def }] }))));
  const [row] = await s.owner.db.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, made.proposalId));
  expect(row!.items.map((i) => i.tool)).toContain("workflows_save");
  expect(JSON.stringify(row!.items)).not.toContain("madeUp");
});

test("an exported agent that can't wait is drafted, approved and made unable to wait", async () => {
  const s = await stem();
  const d = draft({ agents: [{ name: "Intake", systemPrompt: "Open a client.", tables: ["Clients"], canWait: false }], triggers: [], pages: [] });
  const made = output(await s.tool(ask(d)));
  await approveAs(s.owner.db, made.proposalId, s.owner.ownerId);
  expect(await callPlatformTool(s.context, s.job, "proposal_apply", { proposalId: made.proposalId })).toMatchObject({ ok: true });
  expect(await s.owner.db.select({ name: agents.name, canWait: agents.canWait }).from(agents).where(eq(agents.name, "Intake"))).toEqual([
    { name: "Intake", canWait: false },
  ]);
});
