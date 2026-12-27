import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { privateMail, type PrivateMail } from "../triggers/test-support-private.ts";

// Tables only managers open, with what is private to someone: what names one is told to nobody but its owner.

const uses = async (s: PrivateMail, context: PrivateMail["pat"]) => {
  const { agents, triggers } = await call(router.tables.uses, { id: s.table.id }, { context });
  return { agents: agents.map((a) => a.id), triggers: triggers.map((t) => t.id) };
};

test("managers only › what names a table is told to a manager without anyone else's private trigger", async () => {
  const s = await privateMail();
  const [theirs, open] = [await s.make(s.pat, s.CONFIGS.table), await s.make(s.pat, s.CONFIGS.table, { access: "workspace" })];
  expect([theirs.access, open.access]).toEqual(["private", "workspace"]);
  expect((await uses(s, s.mia)).triggers).toEqual([open.id]);
  const { uses: answered } = await call(router.tables.setManagersOnly, { id: s.table.id, managersOnly: true }, { context: s.mia });
  expect(answered.triggers.map((t) => t.id)).toEqual([open.id]);
  await s.db.update(workspaceMembers).set({ role: "manager" }).where(eq(workspaceMembers.userId, "pat"));
  expect((await uses(s, s.pat)).triggers.sort()).toEqual([open.id, theirs.id].sort());
});
