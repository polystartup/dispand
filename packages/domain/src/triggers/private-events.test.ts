import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, triggers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { privateMail, type PrivateMail } from "./test-support-private.ts";
import { receiveDelivery } from "./webhooks.ts";

// The event list of a private webhook trigger, and what it filters, are its owner's alone.

const WORD = "orchid";

/** Pat's private webhook trigger, named `WORD`, and a way to send it a delivery, whose event has no name as no signature is checked. */
async function hook(s: PrivateMail) {
  const { id } = await s.make(s.pat, s.CONFIGS.webhook);
  await s.update(s.pat, id, { name: WORD });
  const { path } = await call(router.triggers.replaceUrl, { id }, { context: s.pat });
  const send = (event: string) => {
    const body = JSON.stringify({ type: event });
    const delivery = { body, raw: Buffer.from(body), signatures: {} as never, bytes: 2, contentType: "application/json", key: event };
    return receiveDelivery(s.db, s.owner.secrets, { secret: path.replace("/hooks/", ""), ...delivery }, s.time.now());
  };
  const only = (...events: string[]) => s.update(s.pat, id, { config: { kind: "webhook", events } });
  const told = async (action: "job.skipped" | "webhook.received") =>
    (
      await s.db
        .select()
        .from(audit)
        .where(and(eq(audit.action, action), eq(audit.resourceId, id)))
    ).map((r) => (r.details as { triggerName?: string }).triggerName);
  return { id, send, only, told };
}

test("deliveries a new event list of a private trigger leaves out are recorded without its name", async () => {
  const s = await privateMail();
  const h = await hook(s);
  expect((await h.send("spam")).result).toBe("stored");
  await h.only("wanted");
  expect(await s.itemsOf(h.id)).toEqual({ "key:spam": "refused" });
  expect(await h.told("job.skipped")).toEqual(["Private trigger"]);
});

test("opening a private trigger forgets the events it filtered while private, whose deliveries the Audit records as a private trigger's", async () => {
  const s = await privateMail();
  const h = await hook(s);
  await h.only("wanted");
  expect((await h.send(WORD)).result).toBe("filtered");
  expect(await h.told("webhook.received")).toEqual(["Private trigger"]);
  const filtered = async (context: PrivateMail["pat"]) => (await call(router.triggers.get, { id: h.id }, { context })).webhookFiltered!.map((f) => f.count);
  expect(await filtered(s.pat)).toEqual([1]);
  await s.update(s.pat, h.id, { access: "workspace" });
  expect(await filtered(s.sam)).toEqual([]);
  expect((await s.db.select().from(triggers).where(eq(triggers.id, h.id)))[0]!.webhookFiltered).toEqual({});
});
