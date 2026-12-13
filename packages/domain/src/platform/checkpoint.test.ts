import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { callPlatformTool, type JobIdentity } from "./call.ts";
import { proposalView } from "./proposals.ts";

// We decided only a person's Stem proposes a change to the workspace's checkpoint, and the write
// applies it only as that person approved it, while they manage the workspace.

/** Mia manages the workspace: her Stem has a chat going, and so has Builder, another agent with `configure` she started. */
async function setup() {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "manager");
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const job = async (triggerId: string, agentId: string): Promise<JobIdentity> => ({
    runId: (await call(router.jobs.start, { triggerId }, { context: mia })).runId,
    ownerId: "mia",
    workspaceId: owner.workspaceId,
    agentId,
  });
  const assistant = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context: mia });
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

test("checkpoint › another agent with configure can't propose or make it", async () => {
  const s = await setup();
  expect(await s.tool(s.other, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [change] })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/not a write you can propose/),
  });
  expect(await s.tool(s.other, "workspace_set_checkpoint", change.input)).toMatchObject({ ok: false, error: expect.stringMatching(/may not use/) });
  // Nor through the procedure, even with an item approved by a manager and a manager behind it.
  await expect(s.write(s.other, change.input, "mia")).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await s.checkpoint()).toBe(100);
});

test("checkpoint › a manager's Stem without an approved item can't change it", async () => {
  const s = await setup();
  expect(await s.tool(s.stem, "workspace_set_checkpoint", change.input)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/needs the owner's approval/),
  });
  // Its person manages, but no item of theirs is being made.
  await expect(s.write(s.stem, change.input)).rejects.toMatchObject({ code: "FORBIDDEN" });
  // An item someone else approved is not its person's approval.
  await s.approved(s.stem, [change], s.owner.ownerId);
  expect(await s.tool(s.stem, "workspace_set_checkpoint", change.input)).toMatchObject({ ok: false });
  await expect(s.write(s.stem, change.input, s.owner.ownerId)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await s.checkpoint()).toBe(100);
});

test("checkpoint › an approval by someone who no longer manages applies nothing", async () => {
  const s = await setup();
  await s.approved(s.stem, [change]);
  await s.owner.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "mia"));
  expect(await s.tool(s.stem, "workspace_set_checkpoint", change.input)).toMatchObject({ ok: false });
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
