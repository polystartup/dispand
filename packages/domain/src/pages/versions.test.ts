import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, pageVersions } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, runnerWithClis, secondWorkspace } from "../runners/test-support.ts";
import { buildPage } from "./build.ts";
import { addVersion, KEPT_VERSIONS } from "./versions.ts";

// The versions of a page agents built: any member reads them, and makes an earlier one the page again, for everyone.

async function setup() {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const agent = await call(
    router.agents.create,
    { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["data"], dataTables: "all" },
    { context: owner },
  );
  const orders = await call(router.tables.create, { name: "Orders" }, { context: owner });
  await call(router.tables.setPrimitive, { id: orders.id, primitive: true }, { context: owner });
  const by = { agentId: agent.id, approvedBy: owner.ownerId };
  const powers = { addRows: [orders.id], read: [orders.id] };
  const { id } = await owner.db.transaction((tx) => buildPage(tx, { workspaceId: owner.workspaceId, title: "Orders", code: "<p>One</p>", powers, ...by }));
  await owner.db.transaction((tx) => addVersion(tx, owner.workspaceId, { pageId: id, version: 2, code: "<p>Two</p>", powers: {}, ...by }));
  const pat = await personContext(owner, "pat", "member");
  return { owner, pat, agent, orders, id, powers };
}

test("pages versions › a member goes back to a version, told what it may do; it is the page for everyone, approved by them", async () => {
  const s = await setup();
  await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "New order", instructions: "Look.", config: { kind: "primitive", tableId: s.orders.id, operations: ["created"] } },
    { context: s.owner },
  );
  const { versions, names } = await call(router.pages.versions, { id: s.id }, { context: s.pat });
  const ownerName = versions[0]!.approvedBy;
  expect(ownerName).toBeTruthy();
  expect(versions).toMatchObject([
    { version: 2, createdAt: expect.any(Date), page: { input: { powers: {} }, shown: { starts: [] } } },
    // What its changes start is what they start today, not when it was approved.
    { version: 1, approvedBy: ownerName, page: { input: { powers: s.powers }, shown: { starts: [{ agentId: s.agent.id, tableIds: [s.orders.id] }] } } },
  ]);
  expect(names).toMatchObject({ [s.orders.id]: { kind: "table", name: "Orders" }, [s.agent.id]: { kind: "agent", name: "Builder" } });
  // Its code isn't sent: it runs once it is the page.
  expect(JSON.stringify(versions)).not.toContain("<p>");

  expect(await call(router.pages.restore, { id: s.id, version: 1, latest: 2 }, { context: s.pat })).toEqual({ version: 3 });
  expect(await call(router.pages.get, { id: s.id }, { context: s.owner })).toMatchObject({ title: "Orders", built: { version: 3, code: "<p>One</p>" } });
  expect(await call(router.pages.use, { id: s.id, version: 3, call: "tables_list", input: {} }, { context: s.owner })).toHaveLength(1);
  const after = await call(router.pages.versions, { id: s.id }, { context: s.owner });
  expect(after.versions.map((v) => v.version)).toEqual([3, 2, 1]);
  expect(after.versions[0]!.approvedBy).not.toBe(ownerName);
  expect(
    await s.owner.db
      .select({ actor: audit.actor, details: audit.details })
      .from(audit)
      .where(and(eq(audit.action, "page.restored"), eq(audit.resourceId, s.id))),
  ).toEqual([{ actor: { type: "user", userId: s.pat.ownerId }, details: {} }]);

  // Chosen while another version came in: nothing is replaced unseen.
  await expect(call(router.pages.restore, { id: s.id, version: 2, latest: 2 }, { context: s.pat })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(call(router.pages.restore, { id: s.id, version: 9, latest: 3 }, { context: s.pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("pages versions › going back keeps the last versions and no more, and another workspace or a person's own page has none", async () => {
  const s = await setup();
  await s.owner.db
    .insert(pageVersions)
    .values(Array.from({ length: KEPT_VERSIONS - 2 }, (_, i) => ({ pageId: s.id, version: i + 3, code: "", powers: {}, approvedBy: s.owner.ownerId })));
  // The oldest one, dropped as its copy comes in.
  await call(router.pages.restore, { id: s.id, version: 1, latest: KEPT_VERSIONS }, { context: s.owner });
  const { versions } = await call(router.pages.versions, { id: s.id }, { context: s.owner });
  expect(versions.map((v) => v.version)).toEqual(Array.from({ length: KEPT_VERSIONS }, (_, i) => KEPT_VERSIONS + 1 - i));
  expect(await call(router.pages.get, { id: s.id }, { context: s.owner })).toMatchObject({ built: { code: "<p>One</p>" } });

  const own = await call(router.pages.create, { title: "Mine" }, { context: s.pat });
  const { b: elsewhere } = await secondWorkspace(s.owner);
  for (const [id, context] of [
    [own.id, s.pat],
    [s.id, elsewhere],
  ] as const) {
    await expect(call(router.pages.versions, { id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(call(router.pages.restore, { id, version: 1, latest: 1 }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
});

test("pages versions › a page says when a table it names was deleted", async () => {
  const s = await setup();
  await call(router.pages.restore, { id: s.id, version: 1, latest: 2 }, { context: s.pat });
  const gone = async () => (await call(router.pages.get, { id: s.id }, { context: s.pat })).built!.tableGone;
  expect(await gone()).toBe(false);
  await call(router.tables.delete, { id: s.orders.id }, { context: s.owner });
  expect(await gone()).toBe(true);
});

test("pages versions › only a manager brings back a version that uses manager rights", async () => {
  const s = await setup();
  const by = { agentId: s.agent.id, approvedBy: s.owner.ownerId };
  await s.owner.db.transaction((tx) =>
    addVersion(tx, s.owner.workspaceId, { pageId: s.id, version: 3, code: "<p>Three</p>", powers: { stopAnyJobs: true }, ...by }),
  );
  await s.owner.db.transaction((tx) => addVersion(tx, s.owner.workspaceId, { pageId: s.id, version: 4, code: "<p>Four</p>", powers: {}, ...by }));
  await expect(call(router.pages.restore, { id: s.id, version: 3, latest: 4 }, { context: s.pat })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "pages.managersOnly" },
  });
  const mia = await personContext(s.owner, "mia", "manager");
  expect(await call(router.pages.restore, { id: s.id, version: 3, latest: 4 }, { context: mia })).toEqual({ version: 5 });
  // Its page says so, for the bar a manager sees.
  expect(await call(router.pages.get, { id: s.id }, { context: mia })).toMatchObject({ built: { version: 5, manager: true, closed: true } });
});
