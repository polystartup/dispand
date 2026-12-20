import { createRunner, inScope, pair, SYSTEM } from "@dispand/domain";
import { jobIdentity, launchedStep, ownerContext, recordScopes } from "@dispand/domain/test-support";
import { expect, test } from "vitest";
import { handlePackage } from "./packages.ts";

async function paired() {
  const { db, ownerId, organizationId, workspaceId } = await ownerContext();
  const { pairingCode } = await createRunner(db, ownerId, "Workstation", { organizationId, workspaceId });
  const { token } = await pair(db, pairingCode);
  return { db, token };
}

const get = (id: string, token?: string) =>
  new Request(`http://localhost/runner/packages/${id}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });

test("a runner's package request needs its token, and a package no session on it holds, or one asked without a session, is 404", async () => {
  const { db, token } = await paired();
  expect((await handlePackage(get("skillpkg_x"), db, "skillpkg_x")).status).toBe(401);
  expect((await handlePackage(get("skillpkg_x", "nope"), db, "skillpkg_x")).status).toBe(401);
  expect((await handlePackage(get("skillpkg_x", token), db, "skillpkg_x")).status).toBe(404);
  expect((await handlePackage(get("skillpkg_x?session=ses_x", token), db, "skillpkg_x")).status).toBe(404);
});

test("a runner's package request runs in the runner's scope on the guarded db, whatever scope it comes in", async () => {
  const { db, ownerId, organizationId, workspaceId } = await ownerContext();
  const { pairingCode } = await createRunner(db, ownerId, "Workstation", { organizationId, workspaceId });
  const { token } = await pair(db, pairingCode);
  const recorder = await recordScopes(db);
  expect((await inScope({ workspaceId: "ws_other" }, () => handlePackage(get("skillpkg_x?session=ses_x", token), recorder.db, "skillpkg_x"))).status).toBe(404);
  expect(recorder.statements[0]!.scope).toBe(SYSTEM);
  expect(recorder.statements.length).toBeGreaterThan(1);
  for (const { scope } of recorder.statements.slice(1)) expect(scope).toEqual({ organizationId, workspaceId });
});

test("a community package goes only to the session the request names, once that session was started steered", async () => {
  const context = await ownerContext();
  const { db, ownerId, organizationId, workspaceId } = context;
  const { runnerId, pairingCode } = await createRunner(db, ownerId, "Workstation", { organizationId, workspaceId });
  const { token } = await pair(db, pairingCode);
  const { runId, agentId } = await jobIdentity(context);
  const { id: stepId, sessionId } = await launchedStep(db, runId);
  // Its agent's harness and its session are on this runner.
  await db.execute(`update harnesses set runner_id = '${runnerId}'`);
  await db.execute(`update step_runs set runner_id = '${runnerId}' where id = '${stepId}'`);
  await db.execute(
    `insert into skill_packages (id, owner_id, workspace_id, name, description, community) values ('skillpkg_c', '${ownerId}', '${workspaceId}', 'review-code', '', true)`,
  );
  await db.execute(`insert into agent_skills (agent_id, package_id) values ('${agentId}', 'skillpkg_c')`);
  // Its Job's snapshot holds it, as one made once the agent had it would.
  await db.execute(
    `update runs set snapshot = jsonb_set(snapshot, '{skills}', (snapshot->'skills') || '[{"packageId":"skillpkg_c","name":"review-code"}]') where id = '${runId}'`,
  );
  const status = async (query: string) => (await handlePackage(get(`skillpkg_c${query}`, token), db, "skillpkg_c")).status;
  expect(await status("")).toBe(404);
  expect(await status("?session=ses_other")).toBe(404);
  expect(await status(`?session=${sessionId}`)).toBe(409);
  await db.execute(`update step_runs set start = start || '{"steered":true}' where id = '${stepId}'`);
  expect(await status(`?session=${sessionId}`)).toBe(200);
});
