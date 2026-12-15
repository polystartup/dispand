import { call } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, ownerContext, personContext, runnerWithClis, stemOf } from "../runners/test-support.ts";
import { callPlatformTool, type JobIdentity } from "./call.ts";
import { proposalView } from "./proposals.ts";

// Any agent with `configure` proposes a change to the workspace's checkpoint, and the write applies
// it only as someone who manages the workspace then approved it (`spending-gate.test.ts` too).

/** Mia manages the workspace: her Stem has a chat going, and so has Builder, another agent with `configure` she started. */
async function setup() {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "manager");
  await personContext(owner, "lea", "member");
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const job = async (triggerId: string, agentId: string): Promise<JobIdentity> => ({
    runId: (await call(router.jobs.start, { triggerId }, { context: mia })).runId,
    ownerId: "mia",
    workspaceId: owner.workspaceId,
    agentId,
  });
  const assistant = await stemOf(mia, harness.id);
  const stem = await job(assistant.triggerId, assistant.agentId);
  const builder = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context: mia });
  const trigger = await call(
    router.triggers.create,
    { agentId: builder.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: mia },
  );
  const other = await job(trigger.id, builder.id);
  const tool = (as: JobIdentity, name: string, input: unknown) => callPlatformTool(owner, as, name, input);
  /** A proposal of `as`'s, approved by `by`: its id. */
  const approved = async (as: JobIdentity, items: unknown[], by = "mia") => {
    const made = await tool(as, "propose", { outcome: "Set it up", difference: "It works once approved.", items });
    expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
    const id = (made as { output: { proposalId: string } }).output.proposalId;
    await approveAs(owner.db, id, by);
    return id;
  };
  const checkpoint = async () => (await call(router.workspace.checkpoint, undefined, { context: owner })).checkpoint;
  /** The procedure as a Job's call reaches it, with the approver of the item it makes. */
  const write = (as: JobIdentity, input: unknown, approvedBy?: string) =>
    call(router.workspace.setCheckpoint, input as never, {
      context: { ...owner, job: as, approvedBy, headers: new Headers(), resHeaders: new Headers() } as never,
    });
  return { owner, mia, stem, other, tool, approved, checkpoint, write };
}

const change = { tool: "workspace_set_checkpoint", input: { checkpoint: 500, before: 100 } };

test("checkpoint › without an item a manager approved, no agent changes it", async () => {
  const s = await setup();
  for (const job of [s.stem, s.other]) {
    expect(await s.tool(job, "workspace_set_checkpoint", change.input)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/needs the owner's approval/),
    });
    // Its person manages, but no item is being made; nor is a member's approval enough, whoever started the Job.
    await expect(s.write(job, change.input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(s.write(job, change.input, "lea")).rejects.toMatchObject({ code: "FORBIDDEN" });
  }
  expect(await s.checkpoint()).toBe(100);
});

test("checkpoint › any agent with configure changes it as a manager approved it, whoever started its Job", async () => {
  const s = await setup();
  await s.approved(s.other, [change], s.owner.ownerId);
  expect(await s.tool(s.other, "workspace_set_checkpoint", change.input)).toMatchObject({ ok: true, output: { checkpoint: 500 } });
  expect(await s.checkpoint()).toBe(500);
});

test("checkpoint › an approval by someone who no longer manages applies nothing", async () => {
  const s = await setup();
  await s.approved(s.stem, [change]);
  await s.owner.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "mia"));
  expect(await s.tool(s.stem, "workspace_set_checkpoint", change.input)).toMatchObject({ ok: false });
  expect(await s.checkpoint()).toBe(100);
});

test("checkpoint › a role lost while the write waits for its row refuses it", async () => {
  const s = await setup();
  // Stands for another transaction that takes the role as the write gets its lock: a check read before the write would miss it.
  // As the tables' owner (`security definer`): the write's own scope, the workspace's, changes no role under row-level security.
  await s.owner.db.execute(
    sql`create function lose_role() returns trigger language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$ begin update public.workspace_members set role = 'member' where user_id = 'mia' and workspace_id = new.workspace_id; return new; end $$`,
  );
  // Of this test's workspace alone: the next tests share the database.
  await s.owner.db.execute(
    sql.raw(
      `create trigger lose_role before insert or update on workspace_settings for each row when (new.workspace_id = '${s.owner.workspaceId}') execute function lose_role()`,
    ),
  );
  try {
    await expect(s.write(s.stem, change.input, "mia")).rejects.toMatchObject({ code: "FORBIDDEN" });
  } finally {
    await s.owner.db.execute(sql`drop function lose_role() cascade`);
  }
  expect(await s.checkpoint()).toBe(100);
});

test("checkpoint › Stem's approved item applies once", async () => {
  const s = await setup();
  await s.approved(s.stem, [change]);
  expect(await s.tool(s.stem, "workspace_set_checkpoint", change.input)).toMatchObject({ ok: true, output: { checkpoint: 500 } });
  expect(await s.checkpoint()).toBe(500);
  await call(router.workspace.setCheckpoint, { checkpoint: 100 }, { context: s.mia });
  expect(await s.tool(s.stem, "workspace_set_checkpoint", change.input)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/needs the owner's approval/),
  });
  expect(await s.checkpoint()).toBe(100);
});

test("checkpoint › the proposal shows the before and after", async () => {
  const s = await setup();
  // Proposed from another value than the checkpoint's, it is refused before anyone is asked.
  expect(
    await s.tool(s.stem, "propose", {
      outcome: "Set it up",
      difference: "It works once approved.",
      items: [{ ...change, input: { checkpoint: 500, before: 80 } }],
    }),
  ).toMatchObject({
    ok: false,
    error: expect.stringMatching(/The checkpoint is 100 now/),
  });
  expect(
    await s.tool(s.stem, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [{ ...change, input: { checkpoint: 500 } }] }),
  ).toMatchObject({ ok: false });
  const id = await s.approved(s.stem, [change]);
  const view = await proposalView(s.owner.db, "mia", id);
  expect(view!.items).toMatchObject([{ tool: "workspace_set_checkpoint", input: { checkpoint: 500, before: 100 }, before: { checkpoint: 100 } }]);
});

test("checkpoint › an approved item whose before has moved applies nothing", async () => {
  const s = await setup();
  await s.approved(s.stem, [change]);
  await call(router.workspace.setCheckpoint, { checkpoint: 200 }, { context: s.mia });
  expect(await s.tool(s.stem, "workspace_set_checkpoint", change.input)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/The checkpoint is 200 now/),
  });
  expect(await s.checkpoint()).toBe(200);
  // From a value other than the default, too: the write compares the row it changes.
  const again = { ...change, input: { checkpoint: 500, before: 200 } };
  await s.approved(s.stem, [again]);
  await call(router.workspace.setCheckpoint, { checkpoint: 300 }, { context: s.mia });
  expect(await s.tool(s.stem, "workspace_set_checkpoint", again.input)).toMatchObject({ ok: false });
  expect(await s.checkpoint()).toBe(300);
  // A person's own change needs no before.
  await call(router.workspace.setCheckpoint, { checkpoint: 400 }, { context: s.mia });
  expect(await s.checkpoint()).toBe(400);
});
