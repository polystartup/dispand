import { call } from "@orpc/server";
import { desc, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { z } from "zod";
import { audit } from "../db/schema.ts";
import { PLATFORM_TOOLS } from "../platform/tools.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { AUDIT_DOWNLOAD } from "./list.ts";
import { recordAudit } from "./record.ts";
import { captureTelemetry } from "../telemetry/testing.ts";

type Owner = Awaited<ReturnType<typeof ownerContext>>;
/** A row by a person, about them. */
const by = (context: Pick<Owner, "db" | "workspaceId">, userId: string) =>
  recordAudit(context.db, {
    workspaceId: context.workspaceId,
    ownerId: userId,
    actor: { type: "user", userId },
    action: "profile.updated",
    resource: { type: "user", id: userId },
  });
const downloads = ({ db }: Pick<Owner, "db">) => db.select().from(audit).where(eq(audit.action, "audit.downloaded")).orderBy(desc(audit.at));

test("audit.list filters by person: what they did themselves, in this workspace, not a Job's rows recorded for them", async () => {
  const owner = await ownerContext();
  await personContext(owner, "pat", "member");
  const { a, b } = await secondWorkspace(owner);
  await by(a, owner.ownerId);
  await by(a, "pat");
  await by(b, "pat");
  const { workspaceId } = owner;
  await recordAudit(owner.db, { workspaceId, ownerId: "pat", actor: { type: "job", runId: "run_1" }, action: "job.created", resource: { type: "job" } });
  const of = async (userId: string) => (await call(router.audit.list, { userId }, { context: a })).rows.map((r) => [r.actor, r.workspaceId]);
  expect(await of("pat")).toEqual([[{ type: "user", userId: "pat" }, workspaceId]]);
  expect(await of(owner.ownerId)).toEqual([[{ type: "user", userId: owner.ownerId }, workspaceId]]);
  expect(await of("nobody")).toEqual([]);
});

test("the agents' audit_list takes no person: its schema has none, and one given is dropped", () => {
  const { input } = PLATFORM_TOOLS.find((t) => t.name === "audit_list")!;
  const { properties } = z.toJSONSchema(input) as { properties: object };
  expect(Object.keys(properties).sort()).toEqual(["action", "actorType", "agentId", "cursor", "from", "jobId", "resourceId", "resourceType", "result", "to"]);
  expect(input.parse({ jobId: "run_1", userId: "pat" })).toEqual({ jobId: "run_1" });
});

test("audit.download gives the page's columns of the rows the filter matches, newest first, and records how many", async () => {
  const captured = await captureTelemetry();
  onTestFinished(captured.stop);
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "manager");
  const { workspaceId, ownerId } = owner;
  const { agentId } = await jobIdentity(owner);
  await by(owner, ownerId);
  await by(owner, "pat");
  const row = { workspaceId, ownerId, resource: { type: "trigger", id: "trg_1" }, action: "job.skipped" } as const;
  await recordAudit(owner.db, { ...row, actor: { type: "agent", agentId }, result: "refused", details: { triggerName: "Kept out" } });
  await recordAudit(owner.db, { ...row, actor: { type: "scheduler" } });
  await owner.db.update(audit).set({ traceId: "0af7651916cd43dd8448eb211c80319c" }).where(eq(audit.resourceId, "pat"));
  const listed = (await call(router.audit.list, {}, { context: pat })).rows;

  const all = await call(router.audit.download, {}, { context: pat });
  expect(all.more).toBe(false);
  expect(all.rows.map((r) => r.at)).toEqual(listed.map((r) => r.at));
  expect(all.rows[0]!.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
  const skipped = { action: "job.skipped", resourceType: "trigger", resourceId: "trg_1" };
  expect(all.rows.slice(0, 3).map(({ at: _at, ...rest }) => rest)).toEqual([
    { ...skipped, actorType: "scheduler", actorName: null, result: "ok", traceId: null },
    { ...skipped, actorType: "agent", actorName: listed[1]!.agentName, result: "refused", traceId: null },
    {
      ...{ actorType: "user", actorName: "pat", action: "profile.updated", resourceType: "user", resourceId: "pat", result: "ok" },
      traceId: "0af7651916cd43dd8448eb211c80319c",
    },
  ]);
  expect(listed[1]!.agentName).toEqual(expect.any(String));

  const one = await call(router.audit.download, { userId: "pat", action: "profile.updated" }, { context: pat });
  expect(one.rows.map((r) => r.actorName)).toEqual(["pat"]);
  // The count and nothing of the filter.
  expect((await downloads(owner)).map((r) => [r.workspaceId, r.ownerId, r.actor, r.resourceType, r.resourceId, r.details])).toEqual(
    [1, all.rows.length].map((items) => [workspaceId, "pat", { type: "user", userId: "pat" }, "workspace", workspaceId, { items }]),
  );
  expect(await captured.all()).not.toContain("Kept out");
});

test("audit.download stops at its limit and says that more matched", async () => {
  const owner = await ownerContext();
  const { workspaceId } = owner;
  await owner.db.execute(sql`insert into audit (id, workspace_id, actor, action, resource_type, result, details, at)
    select 'aud_' || lpad(n::text, 6, '0'), ${workspaceId}, '{"type":"scheduler"}', 'job.skipped', 'trigger', 'ok', '{}', now() - interval '1 day' + n * interval '1 ms'
    from generate_series(1, ${AUDIT_DOWNLOAD}::int) n`);
  const full = await call(router.audit.download, {}, { context: owner });
  expect([full.rows.length, full.more]).toEqual([10_000, false]);
  // The download's own row is one more: the oldest is left out.
  const cut = await call(router.audit.download, {}, { context: owner });
  expect([cut.rows.length, cut.more, cut.rows[0]!.action]).toEqual([10_000, true, "audit.downloaded"]);
  expect(cut.rows.at(-1)!.at).toBe(full.rows.at(-2)!.at);
  expect((await downloads(owner)).map((r) => r.details)).toEqual([{ items: 10_000 }, { items: 10_000 }]);
});

test("audit.download is a manager's: refused to a member, a Job and anyone signed out, with no row; another person's private memory stays out", async () => {
  const owner = await ownerContext();
  const eve = await personContext(owner, "eve", "member");
  const memory = { action: "memory.written", resource: { type: "memory", id: "mem_1" }, details: { scope: "person" } } as const;
  await recordAudit(owner.db, { ...memory, workspaceId: owner.workspaceId, ownerId: "eve", actor: { type: "user", userId: "eve" } });
  const download = (context: Owner) => call(router.audit.download, {}, { context });
  await expect(download(eve)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(download({ ...owner, job: await jobIdentity(owner) } as Owner)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(download({ ...owner, headers: new Headers() })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(await downloads(owner)).toEqual([]);
  expect((await download(owner)).rows.map((r) => r.action)).not.toContain("memory.written");
});

test("audit.download records itself only when it gave at least one row", async () => {
  const owner = await ownerContext();
  await by(owner, owner.ownerId);
  const download = (userId: string) => call(router.audit.download, { userId }, { context: owner });
  expect(await download("nobody")).toEqual({ rows: [], more: false });
  expect(await downloads(owner)).toEqual([]);
  const { rows } = await download(owner.ownerId);
  expect(rows.length).toBeGreaterThan(0);
  expect((await downloads(owner)).map((r) => r.details)).toEqual([{ items: rows.length }]);
});
