import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { eq } from "drizzle-orm";
import { type JobCause, runs, triggers, workspaceMembers } from "../db/schema.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { router } from "./router.ts";

const forbidden = { code: "FORBIDDEN" };

test("levels › a member reads the workspace's settings and can't change them; a manager changes all but the files limit", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "member");
  const mia = await personContext(owner, "mia", "manager");
  await expect(call(router.workspace.checkpoint, undefined, { context: pat })).resolves.toMatchObject({ checkpoint: expect.any(Number) });
  await expect(call(router.workspace.strictPermissions, undefined, { context: pat })).resolves.toMatchObject({ strict: false });
  await expect(call(router.workspace.setCheckpoint, { checkpoint: 5 }, { context: pat })).rejects.toMatchObject(forbidden);
  await expect(call(router.workspace.setStrictPermissions, { strict: true }, { context: pat })).rejects.toMatchObject(forbidden);
  await call(router.workspace.setCheckpoint, { checkpoint: 5 }, { context: mia });
  await call(router.workspace.setStrictPermissions, { strict: true }, { context: mia });
  expect(await call(router.workspace.checkpoint, undefined, { context: pat })).toEqual({ checkpoint: 5 });
  // The files limit is the organization's: its owner's only.
  await expect(call(router.workspace.setFilesLimit, { mib: 10 }, { context: mia })).rejects.toMatchObject(forbidden);
  await expect(call(router.workspace.setFilesLimit, { mib: 10 }, { context: owner })).resolves.toEqual({ mib: 10 });
});

test("levels › the Audit is a manager's to read; each person's devices are theirs", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "member");
  const mia = await personContext(owner, "mia", "manager");
  await expect(call(router.audit.list, {}, { context: pat })).rejects.toMatchObject(forbidden);
  await expect(call(router.audit.list, {}, { context: mia })).resolves.toMatchObject({ rows: expect.any(Array) });
  const subscription = {
    endpoint: "https://push.example.com/pat",
    keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" },
    language: "en" as const,
  };
  await call(router.push.subscribe, subscription, { context: pat });
  expect((await call(router.push.list, undefined, { context: owner })).devices).toEqual([]);
});

test("levels › a Job has its person's rights, read at each call: it reads the Audit only while that person manages", async () => {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Auditor", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context: owner });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: owner },
  );
  const mia = await personContext(owner, "mia", "manager");
  const pat = await personContext(owner, "pat", "member");
  const jobOf = async (person: typeof mia) => ({
    runId: (await call(router.jobs.start, { triggerId: trigger.id }, { context: person })).runId,
    ownerId: person.ownerId,
    workspaceId: owner.workspaceId,
    agentId: agent.id,
  });
  const asManager = await jobOf(mia);
  const asMember = await jobOf(pat);
  const read = (job: Awaited<ReturnType<typeof jobOf>>) => call(router.audit.list, {}, { context: { ...owner, job } });
  await expect(read(asManager)).resolves.toMatchObject({ rows: expect.any(Array) });
  await expect(read(asMember)).rejects.toMatchObject(forbidden);
  // Demoted, the person's Jobs lose the right at their next call.
  await owner.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "mia"));
  await expect(read(asManager)).rejects.toMatchObject(forbidden);
});

/** Each way a Job starts, as its cause records it, and whether it acts for the person on it. A new kind must say which. */
const ACTS_FOR_ITS_PERSON: Record<JobCause["kind"], [JobCause, boolean]> = {
  user: [{ kind: "user", depth: 0 }, true],
  stem: [{ kind: "stem", pluginId: "plugin_x", depth: 0 }, true],
  schedule: [{ kind: "schedule", scheduledFor: new Date(0).toISOString(), depth: 0 }, false],
  poll: [{ kind: "poll", triggerId: "trigger_x", itemId: "1", depth: 0 }, false],
  webhook: [{ kind: "webhook", triggerId: "trigger_x", itemId: "key:1", depth: 0 }, false],
  event: [{ kind: "event", eventId: "evt_x", depth: 1 }, false],
  consult: [{ kind: "consult", questionId: "q_x", jobId: "run_x", depth: 1 }, false],
  page: [{ kind: "page", pageId: "page_x", depth: 0 }, false],
  notes: [{ kind: "notes", pluginId: "plugin_x", depth: 0 }, false],
};

test.each(["Stem", "Auditor"])(
  "levels › a Job of %s has a manager's rights only when that manager started it themselves, whoever made the agent",
  async (name) => {
    const owner = await ownerContext();
    const { runnerId } = await runnerWithClis(owner);
    const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
    const agentId =
      name === "Stem"
        ? (await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context: owner })).agentId
        : (await call(router.agents.create, { name, harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context: owner })).id;
    const mia = await personContext(owner, "mia", "manager");
    const pat = await personContext(owner, "pat", "member");
    // By hand from a button, and from a chat.
    for (const placement of ["button", "chat"] as const) {
      const trigger = await call(
        router.triggers.create,
        { agentId, name: placement, instructions: "Work.", config: { kind: "manual", placement } },
        { context: owner },
      );
      const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: owner });
      const read = () =>
        call(router.audit.list, {}, { context: { ...owner, job: { runId, ownerId: owner.ownerId, workspaceId: owner.workspaceId, agentId } } }).then(
          () => true,
          (err: unknown) => {
            expect(err).toMatchObject(forbidden);
            return false;
          },
        );
      const by = (ownerId: string | null) => owner.db.update(runs).set({ ownerId }).where(eq(runs.id, runId));
      expect(await read()).toBe(true);
      for (const [cause, acts] of Object.values(ACTS_FOR_ITS_PERSON)) {
        await owner.db.update(runs).set({ cause }).where(eq(runs.id, runId));
        // The agent's creator is the organization's owner throughout: their rights never stand in for the person's.
        await by(mia.ownerId);
        expect([cause.kind, await read()]).toEqual([cause.kind, acts]);
        await by(pat.ownerId);
        expect([cause.kind, await read()]).toEqual([cause.kind, false]);
        // Its person is gone: it acts for no one.
        await by(null);
        expect([cause.kind, await read()]).toEqual([cause.kind, false]);
      }
    }
  },
);

test("levels › a member's schedule on a manager's Stem never acts as the manager", async () => {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const { agentId } = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context: owner });
  const pat = await personContext(owner, "pat", "member");
  const made = await call(
    router.triggers.create,
    { agentId, name: "Weekly", instructions: "Work.", config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } },
    { context: owner },
  );
  const fires = async (ownerId: string) => {
    const [trigger] = await owner.db.update(triggers).set({ ownerId }).where(eq(triggers.id, made.id)).returning();
    const [runId] = await new Scheduler(owner.db, owner.engine, { now: () => new Date(trigger!.nextFireAt!.getTime() + 30_000) }).tick();
    const [run] = await owner.db.select({ cause: runs.cause }).from(runs).where(eq(runs.id, runId!));
    expect(run!.cause).toMatchObject({ kind: "schedule" });
    const job = { runId: runId!, ownerId, workspaceId: owner.workspaceId, agentId };
    await expect(call(router.audit.list, {}, { context: { ...owner, job } })).rejects.toMatchObject(forbidden);
  };
  await fires(pat.ownerId);
  // Nor does the manager's own.
  await fires(owner.ownerId);
});
