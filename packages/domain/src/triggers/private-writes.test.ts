import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { router } from "../rpc/router.ts";
import { privateMail } from "./test-support-private.ts";

// Who writes a trigger that uses a private account.

test("a colleague edits a trigger its owner opened to the workspace, its poll's query included, and it reads on with the owner's account; the owner alone is told so", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"), { access: "workspace" });
  const config = { ...s.poll("mail"), arguments: { query: "from:bank" } };
  const told = await s.update(s.sam, id, { config });
  expect(told).toMatchObject({ config });
  expect(await s.row(id)).toMatchObject({ access: "workspace", privateOpenedBy: "pat", enabled: true });
  await s.scheduler.tick();
  expect(await s.lastPoll(id)).toMatchObject({ status: "baseline" });
  const of = async (context: typeof s.owner) => (await call(router.triggers.get, { id }, { context })).information;
  expect(await of(s.pat)).toMatchObject({ key: "triggers.sharedUse" });
  for (const context of [s.sam, s.mia]) expect(await of(context)).toBeUndefined();
  // Another account is another use, and hers to point at none of Pat's.
  await s.update(s.sam, id, { config: s.poll("shared") });
  expect(await s.row(id)).toMatchObject({ privateOpenedBy: null });
  expect(await of(s.pat)).toBeUndefined();
});
