import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { runs, toolSignIns, user, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { MINUTE, privateMail, type PrivateMail } from "./test-support-private.ts";
import { receiveDelivery } from "./webhooks.ts";

// A private trigger whose owner left: it stops, and stays for a manager to delete.

const place = (s: PrivateMail) => ({ organizationId: s.owner.organizationId, workspaceId: s.owner.workspaceId });

test("a private trigger stops as its owner leaves the workspace, whatever fires it, and stays; back, it goes on", async () => {
  const s = await privateMail();
  const made = {
    schedule: await s.make(s.pat, s.CONFIGS.schedule),
    poll: await s.make(s.pat, s.poll("mail")),
    shared: await s.make(s.pat, s.poll("shared"), { access: "private" }),
    webhook: await s.make(s.pat, s.CONFIGS.webhook),
    table: await s.make(s.pat, s.CONFIGS.table),
  };
  const ids = Object.values(made).map((t) => t.id);
  const { path } = await call(router.triggers.replaceUrl, { id: made.webhook.id }, { context: s.pat });
  const deliver = () => {
    const body = { body: "{}", raw: Buffer.from("{}"), signatures: {} as never, bytes: 2, contentType: "application/json", key: null };
    return receiveDelivery(s.db, s.owner.secrets, { secret: path.replace("/hooks/", ""), ...body }, s.time.now());
  };
  // One delivery waits as Pat leaves.
  expect(await deliver()).toMatchObject({ result: "stored" });
  await call(router.workspace.removePerson, { ...place(s), userId: "pat" }, { context: s.owner });
  expect(await s.db.select().from(toolSignIns)).toMatchObject([{ userId: "pat", oauthSealed: null, oauthStatus: "authorize" }]);

  expect(await deliver()).toMatchObject({ result: "not-found" });
  s.mailbox.push({ id: "m1" });
  await call(router.rows.create, { tableId: s.table.id, values: {} }, { context: s.owner });
  for (let i = 0; i < 3; i++) {
    s.time.add(10 * MINUTE);
    expect(await s.scheduler.tick()).toEqual([]);
  }
  expect(s.calls).toEqual([]);
  expect(await s.db.select().from(runs)).toEqual([]);
  expect(Object.values(await s.itemsOf(made.webhook.id))).toEqual(["refused"]);
  // They are there still, for who manages the workspace, naming nobody who left.
  const told = await call(router.triggers.closed, undefined, { context: s.mia });
  expect(told.map((t) => t.id).sort()).toEqual([...ids].sort());
  expect(told.map((t) => t.owner)).toEqual(ids.map(() => null));
  await call(router.triggers.delete, { id: made.poll.id }, { context: s.mia });

  await s.db.insert(workspaceMembers).values({ workspaceId: s.owner.workspaceId, userId: "pat", role: "member" });
  s.time.add(10 * MINUTE);
  await s.scheduler.tick();
  expect((await s.jobsOf(made.schedule.id)).map((r) => r.ownerId)).toEqual(["pat"]);
});

test("a workspace trigger goes on once its owner left, with no private account; a deleted person's private one stays, and starts nothing", async () => {
  const s = await privateMail();
  const open = await s.make(s.pat, s.CONFIGS.schedule, { access: "workspace" });
  const own = await s.make(s.pat, s.CONFIGS.schedule);
  const job = await s.fire("schedule", own.id);
  await call(router.workspace.removePerson, { ...place(s), userId: "pat" }, { context: s.owner });
  expect(await s.fire("schedule", open.id)).toBeDefined();
  await s.db.delete(user).where(eq(user.id, "pat"));
  // Their private conversations go with them, a trigger's Jobs too.
  expect(await s.db.select().from(runs).where(eq(runs.id, job.id))).toEqual([]);
  expect(await s.row(own.id)).toMatchObject({ ownerId: null, privateOpenedBy: null, access: "private" });
  s.time.add(10 * MINUTE);
  await s.scheduler.tick();
  expect(await s.jobsOf(own.id)).toEqual([]);
  // Nobody becomes its owner by saving it, a manager neither.
  for (const context of [s.sam, s.mia]) await expect(s.update(context, own.id, { takeOver: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await call(router.triggers.delete, { id: own.id }, { context: s.mia });
  expect(await s.row(own.id)).toBeUndefined();
});
