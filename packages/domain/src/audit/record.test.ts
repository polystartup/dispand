import { randomBytes } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, organizations, user, workspaces } from "../db/schema.ts";
import { createSecretBox } from "../secrets.ts";
import { jobIdentity, ownerContext, testDb } from "../runners/test-support.ts";
import { tracer } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { type AuditEntry, MAX_DETAILS, recordAudit, recordAuditAfter } from "./record.ts";

async function owner() {
  const db = await testDb();
  await db.insert(user).values({ id: "user_1", name: "Ada", email: "ada@example.com" });
  await db.insert(organizations).values({ id: "org_1" });
  await db.insert(workspaces).values({ id: "ws_1", organizationId: "org_1" });
  return db;
}

const entry = (over: Partial<AuditEntry> = {}): AuditEntry => ({
  workspaceId: "ws_1",
  ownerId: "user_1",
  actor: { type: "user", userId: "user_1" },
  agentId: null,
  jobId: "run_1",
  action: "job.created",
  resource: { type: "job", id: "run_1" },
  ...over,
});
const rows = (db: Awaited<ReturnType<typeof owner>>) => db.select().from(audit).orderBy(asc(audit.at));

test("an unknown details key, action, resource or actor is refused, and nothing is written", async () => {
  const db = await owner();
  await expect(recordAudit(db, entry({ details: { prompt: "Write a poem" } as never }))).rejects.toThrow();
  await expect(recordAudit(db, entry({ action: "job.deleted" as never }))).rejects.toThrow();
  await expect(recordAudit(db, entry({ resource: { type: "message" as never, id: "m" } }))).rejects.toThrow();
  await expect(recordAudit(db, entry({ actor: { type: "step", runId: "run_1", stepId: "s" } as never }))).rejects.toThrow();
  // A kind is a code, never words; an id is an id.
  await expect(recordAudit(db, entry({ details: { reason: "The tool said: no" } }))).rejects.toThrow();
  await expect(recordAudit(db, entry({ details: { tableId: "a table name with spaces" } }))).rejects.toThrow();
  expect(await rows(db)).toEqual([]);
});

test("a long name is cut at 200 characters, and the details at 2,000", async () => {
  const db = await owner();
  await recordAudit(db, entry({ details: { agentName: "a".repeat(300) } }));
  const names = {
    agentName: "a".repeat(300),
    harnessName: "h".repeat(300),
    runnerName: "r".repeat(300),
    triggerName: "t".repeat(300),
    toolName: "o".repeat(300),
    tableName: "b".repeat(300),
  };
  await recordAudit(db, entry({ details: { ...names, harnessName: "h".repeat(300) }, jobId: "run_2" }));
  await recordAudit(db, entry({ details: { ...names, agentId: "agent_1", item: 3 }, jobId: "run_3" }));
  const [one, two, three] = await rows(db);
  expect(one!.details).toEqual({ agentName: "a".repeat(200) });
  for (const r of [two!, three!]) {
    expect(JSON.stringify(r.details).length).toBeLessThanOrEqual(MAX_DETAILS);
    for (const value of Object.values(r.details)) if (typeof value === "string") expect(value.length).toBeLessThanOrEqual(200);
  }
  // Keys are dropped from the end, the first ones kept whole.
  expect(three!.details).toMatchObject({ agentId: "agent_1", agentName: "a".repeat(200) });
});

test("a value equal to a secret the process opened is dropped", async () => {
  const db = await owner();
  const box = createSecretBox(randomBytes(32));
  const secret = "sk-audit-sentinel-0123456789";
  expect(box.open(box.seal(secret, "tools:t1:headers"), "tools:t1:headers")).toBe(secret);
  await recordAudit(db, entry({ resource: { type: "job", id: secret }, details: { toolName: secret, agentName: "Writer" } }));
  const [row] = await rows(db);
  expect(row).toMatchObject({ resourceId: null, details: { agentName: "Writer" } });
  expect(JSON.stringify(row)).not.toContain(secret);
});

test("a row carries the trace it was written in, and a Job actor's agent", async () => {
  const db = await owner();
  const telemetry = await captureTelemetry();
  onTestFinished(telemetry.stop);
  let traceId = "";
  await tracer("test").startActiveSpan("work", async (span) => {
    traceId = span.spanContext().traceId;
    await recordAudit(db, entry());
    span.end();
  });
  await recordAudit(db, entry({ jobId: "run_2" }));
  const [inSpan, outside] = await rows(db);
  expect(inSpan!.traceId).toBe(traceId);
  expect(outside!.traceId).toBeNull();
  const points = await telemetry.metrics();
  expect(points).toContainEqual({ name: "dispand.audit.rows", attributes: { "dispand.audit.action": "job.created", "dispand.result": "ok" } });
});

test("a write after the fact never throws: its failure is logged and counted", async () => {
  const db = await owner();
  const telemetry = await captureTelemetry();
  onTestFinished(telemetry.stop);
  const insert = vi.spyOn(db, "insert").mockImplementationOnce(() => {
    throw new Error("insert failed: secret text");
  });
  await expect(recordAuditAfter(db, entry())).resolves.toBeUndefined();
  insert.mockRestore();
  expect(await rows(db)).toEqual([]);
  expect(telemetry.logs().map((r) => r.body)).toContain("audit write failed");
  expect(await telemetry.metrics()).toContainEqual({
    name: "dispand.audit.rows",
    attributes: { "dispand.audit.action": "job.created", "dispand.result": "failed" },
  });
  expect(await telemetry.all()).not.toContain("secret text");
});

test("a Job's row with no workspace gets its run's; an unknown Job is refused", async () => {
  const context = await ownerContext();
  const { runId } = await jobIdentity(context);
  await recordAudit(context.db, {
    ownerId: context.ownerId,
    actor: { type: "job", runId },
    jobId: runId,
    action: "job.turn",
    resource: { type: "job", id: runId },
  });
  const [row] = await context.db.select().from(audit).where(eq(audit.action, "job.turn"));
  expect(row!.workspaceId).toBe(context.workspaceId);
  await expect(
    recordAudit(context.db, {
      ownerId: context.ownerId,
      actor: { type: "job", runId: "run_gone" },
      jobId: "run_gone",
      action: "job.turn",
      resource: { type: "job", id: "run_gone" },
    }),
  ).rejects.toThrow("audit row with no workspace");
});

test("an agent actor files the row under its agent", async () => {
  const db = await owner();
  await recordAudit(
    db,
    entry({ actor: { type: "agent", agentId: "agent_1" }, jobId: null, action: "job.skipped", resource: { type: "trigger", id: "trg_1" } }),
  );
  expect(await rows(db)).toMatchObject([{ actor: { type: "agent", agentId: "agent_1" }, actorAgentId: "agent_1" }]);
  await expect(recordAudit(db, entry({ actor: { type: "agent" } as never }))).rejects.toThrow();
});

test("a Stem's row is written with no person, Job, agent, resource id, trace or amount, whatever its writer passes", async () => {
  const context = await ownerContext();
  const { runId } = await jobIdentity(context);
  const telemetry = await captureTelemetry();
  onTestFinished(telemetry.stop);
  const everything = {
    ownerId: context.ownerId,
    actor: { type: "stem" } as const,
    agentId: "agent_stem",
    resource: { type: "job" as const, id: runId },
    details: {
      reason: "budget",
      scope: "workspace",
      period: "month" as const,
      jobs: 1,
      items: 2,
      limit: 5000,
      spent: 5012,
      subscriptionUse: 12,
      userId: context.ownerId,
      agentId: "agent_stem",
      agentName: "Stem",
      triggerId: "trg_1",
      triggerName: "Morning mail",
    },
  };
  await tracer("test").startActiveSpan("work", async (span) => {
    await recordAudit(context.db, { ...everything, workspaceId: context.workspaceId, jobId: runId, action: "job.paused" });
    // With only its Job given, the row still finds its workspace, and keeps no Job.
    await recordAudit(context.db, { ...everything, jobId: runId, action: "budget.reached" });
    span.end();
  });
  const rows = await context.db.select().from(audit).where(eq(audit.workspaceId, context.workspaceId)).orderBy(asc(audit.id));
  const stem = rows.filter((r) => r.actor.type === "stem");
  expect(stem.map((r) => r.action)).toEqual(["job.paused", "budget.reached"]);
  for (const row of stem) {
    expect(row).toMatchObject({ ownerId: null, actorAgentId: null, jobId: null, resourceType: "job", resourceId: null, traceId: null });
    expect(row.details).toEqual({ reason: "budget", scope: "workspace", period: "month", jobs: 1, items: 2 });
    for (const named of [runId, context.ownerId, "agent_stem", "trg_1", "Morning mail"]) expect(JSON.stringify(row)).not.toContain(named);
  }
});

test("a Stem's actor records only its work, and a person's change to Stem's budget is an ordinary row", async () => {
  const db = await owner();
  for (const action of ["budget.set", "job.created", "budget.jobLimitReached"] as const)
    await expect(recordAudit(db, entry({ actor: { type: "stem" }, action, resource: { type: "budget" } }))).rejects.toThrow();
  const details = { scope: "stem", setting: "budget", period: "day", before: 500, after: 1000 } as const;
  await recordAudit(db, entry({ jobId: null, action: "budget.set", resource: { type: "budget" }, details }));
  expect(await rows(db)).toMatchObject([
    { ownerId: "user_1", actor: { type: "user", userId: "user_1" }, action: "budget.set", resourceType: "budget", details },
  ]);
});
