import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { recordAudit } from "../audit/record.ts";
import { audit, plugins, questions, user } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { pluginScanNotice } from "./scan-notices.ts";

type Owner = Awaited<ReturnType<typeof ownerContext>>;

const notices = (context: Owner) => call(router.questions.notices, { status: "all" }, { context });

const plugin = (context: Owner, id = "plugin_1", workspaceId = context.workspaceId) =>
  context.db
    .insert(plugins)
    .values({ id, ownerId: context.ownerId, workspaceId, name: "Forge", description: "", components: { skills: [], mcpServers: [], agents: [] } });

test("a late scan's warnings tell the workspace's managers, naming the plugin and who installed it unscanned; no member hears", async () => {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "member");
  await plugin(owner);
  await owner.db.transaction((tx) =>
    recordAudit(tx, {
      workspaceId: owner.workspaceId,
      ownerId: owner.ownerId,
      actor: { type: "user", userId: owner.ownerId },
      action: "plugin.unscanned",
      resource: { type: "plugin", id: "plugin_1" },
      details: { action: "install" },
    }),
  );
  const id = await pluginScanNotice(owner.db, owner.workspaceId, "plugin_1", "lateWarnings", 2);
  const [{ name }] = (await owner.db.select({ name: user.name }).from(user).where(eq(user.id, owner.ownerId))) as [{ name: string }];

  const [notice] = await notices(owner);
  expect(notice).toMatchObject({
    id,
    status: "pending",
    notice: { kind: "notice", notice: "pluginScan", scan: "lateWarnings", count: 2 },
    plugin: { id: "plugin_1", name: "Forge", by: { name } },
  });
  expect(await call(router.questions.count, undefined, { context: owner })).toEqual({ count: 1 });
  expect(await notices(mia)).toEqual([]);
  expect(await owner.db.select().from(audit).where(eq(audit.action, "question.asked"))).toMatchObject([{ resourceId: id, actor: { type: "scheduler" } }]);

  // Another manager's later unscanned update doesn't rename who this one names.
  const pat = await personContext(owner, "pat", "manager");
  await owner.db.transaction((tx) =>
    recordAudit(tx, {
      workspaceId: owner.workspaceId,
      ownerId: pat.ownerId,
      actor: { type: "user", userId: pat.ownerId },
      action: "plugin.unscanned",
      resource: { type: "plugin", id: "plugin_1" },
      details: { action: "update" },
    }),
  );
  expect((await notices(owner))[0]).toMatchObject({ plugin: { by: { name } } });

  // Acknowledged like any notice, by a person.
  await call(router.questions.acknowledge, { questionId: id! }, { context: owner });
  expect((await notices(owner))[0]).toMatchObject({ status: "answered", answer: { action: "acknowledged" }, answeredBy: { you: true } });
});

test("malware tells once while it waits, never another workspace, and the notice goes with its plugin", async () => {
  const owner = await ownerContext();
  const { a, b } = await secondWorkspace(owner);
  await plugin(owner, "plugin_b", "ws_b");

  // Asked in the wrong workspace: nothing.
  expect(await pluginScanNotice(owner.db, a.workspaceId, "plugin_b", "malware", 1)).toBeNull();
  const id = await pluginScanNotice(owner.db, "ws_b", "plugin_b", "malware", 1);
  expect(id).not.toBeNull();
  expect(await pluginScanNotice(owner.db, "ws_b", "plugin_b", "malware", 3)).toBeNull();

  expect(await notices(a)).toEqual([]);
  await expect(call(router.questions.acknowledge, { questionId: id! }, { context: a })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Nobody to name: the installer is unknown.
  expect(await notices(b)).toMatchObject([{ notice: { notice: "pluginScan", scan: "malware", count: 1 }, plugin: { name: "Forge", by: null } }]);

  await owner.db.delete(plugins).where(eq(plugins.id, "plugin_b"));
  expect(await owner.db.select().from(questions).where(eq(questions.id, id!))).toEqual([]);
});
