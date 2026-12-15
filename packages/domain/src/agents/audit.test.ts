import { call } from "@orpc/server";
import { asc, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext, runnerWithClis, stemOf } from "../runners/test-support.ts";

test("an edit of an agent is in the Audit: who and which agent, a person's Stem not named, and which kinds of settings changed, never their content", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const fields = { name: "Writer", harnessId: harness.id, systemPrompt: "Be brief." };
  const agent = await call(router.agents.create, fields, { context });
  const edited = { ...fields, id: agent.id, systemPrompt: "Write about the secret merger." };
  await call(router.agents.update, edited, { context });
  const job = await jobIdentity(context, agent.id);
  await call(router.agents.update, edited, { context: { ...context, job } });
  const stem = await call(router.agents.get, { id: (await stemOf(context, harness.id)).agentId }, { context });
  await call(
    router.agents.update,
    { id: stem.id, name: stem.name, harnessId: stem.harnessId, systemPrompt: "Mine.", skillPackageIds: stem.skills.map((s) => s.packageId), toolIds: [] },
    { context },
  );

  const rows = await context.db.select().from(audit).where(eq(audit.action, "agent.updated")).orderBy(asc(audit.at), asc(audit.id));
  expect(rows.map((r) => [r.actor, r.resourceId, r.jobId, r.details])).toEqual([
    [{ type: "user", userId: context.ownerId }, agent.id, null, { instructions: "changed" }],
    [{ type: "job", runId: job.runId }, agent.id, job.runId, {}],
    [{ type: "user", userId: context.ownerId }, null, null, { instructions: "changed" }],
  ]);
});
