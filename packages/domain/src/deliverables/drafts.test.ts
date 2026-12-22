import { eq } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import { audit, deliverables, deliverableVersions, tools } from "../db/schema.ts";
import { jobIdentity, ownerContext } from "../runners/test-support.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { createDeliverable, deliverableOfDraft, HOLD_MS, readDeliverable, saveDeliverable, sendDeliverable } from "./drafts.ts";
import { fakeMailbox } from "./fake-mailbox.ts";

afterEach(() => stopTelemetry());

const SECRET = "SENTINEL-BODY";
const draft = { to: ["client@example.com"], cc: [], bcc: [], subject: "Re: Invoice 114", body: `Hello, ${SECRET} one.` };
const later = (ms: number) => new Date(Date.now() + ms);

async function setup() {
  const context = await ownerContext();
  const job = await jobIdentity(context);
  await context.db.insert(tools).values({ id: "tool_mail", workspaceId: context.workspaceId, name: "Gmail", kind: "http" });
  const fake = fakeMailbox();
  const made = await createDeliverable({ db: context.db, mailbox: fake.mailbox }, job, { toolId: "tool_mail", edit: draft, threadId: null });
  if (!made.ok) throw new Error(made.refusal);
  const me = { type: "user" as const, userId: context.ownerId };
  return { context, job, fake, me, id: made.deliverable.id, draftId: made.deliverable.draftId };
}

test("a save names the version it edits: a draft changed since, by another save or in the mail app, is refused and recorded, never replaced", async () => {
  const { context, fake, me, id, draftId } = await setup();
  const saved = await saveDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, {
    base: 1,
    edit: { ...draft, body: "Second." },
  });
  expect(saved).toMatchObject({ ok: true, version: { number: 2, madeBy: "user", userId: me.userId } });
  // Another tab still on version 1.
  expect(
    await saveDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, {
      base: 1,
      edit: { ...draft, body: "Stale tab." },
    }),
  ).toMatchObject({
    ok: false,
    refusal: "changed",
    latest: { number: 2 },
  });
  // An edit in the mail app: found at the save's check, recorded as version 3, and the save refused.
  fake.edit(draftId, { body: "Edited in Gmail." });
  expect(
    await saveDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, {
      base: 2,
      edit: { ...draft, body: "Mine." },
    }),
  ).toMatchObject({
    ok: false,
    refusal: "changed",
    latest: { number: 3, madeBy: "mailbox" },
  });
  expect(fake.drafts.get(draftId)!.content.body).toBe("Edited in Gmail.");
  // On the latest version, it goes.
  expect(
    await saveDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, {
      base: 3,
      edit: { ...draft, body: "Mine." },
    }),
  ).toMatchObject({
    ok: true,
    version: { number: 4 },
  });
  expect(fake.drafts.get(draftId)!.content.body).toBe("Mine.");
  // Reading back what was written is no change.
  const read = await readDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id);
  expect(read!.versions.map((v) => [v.number, v.madeBy])).toEqual([
    [4, "user"],
    [3, "mailbox"],
    [2, "user"],
    [1, "job"],
  ]);
});

test("a send sends exactly the version named, and refuses one the draft moved past since the confirmation", async () => {
  const { context, fake, me, id, draftId } = await setup();
  fake.edit(draftId, { body: "Changed in Gmail after the confirmation opened." });
  expect(await sendDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, 1)).toMatchObject({
    ok: false,
    refusal: "changed",
    latest: { number: 2 },
  });
  expect(fake.sent).toHaveLength(0);
  const sent = await sendDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, 2);
  expect(sent.ok).toBe(true);
  expect(fake.sent.map((m) => m.content.body)).toEqual(["Changed in Gmail after the confirmation opened."]);
  const [row] = await context.db.select().from(deliverables).where(eq(deliverables.id, id));
  expect(row).toMatchObject({ state: "sent", hold: null });
  // Sent: nothing more is saved or sent.
  expect(await sendDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, 2)).toMatchObject({
    ok: false,
    refusal: "notDraft",
  });
  expect(await saveDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, { base: 2, edit: draft })).toMatchObject(
    { ok: false, refusal: "notDraft" },
  );
});

test("a send whose answer is lost is never sent again: it holds every save and send until it is found sent", async () => {
  const { context, fake, me, id } = await setup();
  fake.next("lost", { on: "send" });
  expect(await sendDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, 1)).toMatchObject({
    ok: false,
    refusal: "unconfirmed",
  });
  expect(fake.sent).toHaveLength(1);
  // Meanwhile a second press, a save, or an agent's save wait.
  expect(await sendDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, 1)).toMatchObject({
    ok: false,
    refusal: "held",
  });
  expect(
    await saveDeliverable(
      { db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId },
      id,
      { type: "job", runId: "run_x" },
      { base: 1, edit: draft },
    ),
  ).toMatchObject({
    ok: false,
    refusal: "held",
  });
  expect((await readDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id))!.stale).toBe("held");
  // Once it can no longer land, the read finds it sent.
  const read = await readDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId, now: later(HOLD_MS + 1000) }, id);
  expect(read!.deliverable).toMatchObject({ state: "sent", hold: null });
  expect(fake.sent).toHaveLength(1);
  expect(fake.state.calls.filter((c) => c === "send")).toHaveLength(1);
});

test("a send whose answer is lost and that never landed asks for a new confirmation; a lost save is recognized by its content", async () => {
  const { context, fake, me, id, draftId } = await setup();
  fake.next("unknown", { on: "send" });
  expect(await sendDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, 1)).toMatchObject({
    ok: false,
    refusal: "unconfirmed",
  });
  expect(fake.sent).toHaveLength(0);
  const read = await readDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId, now: later(HOLD_MS + 1000) }, id);
  expect(read!.deliverable).toMatchObject({ state: "draft", hold: null });
  // A save whose answer was lost, which landed: recorded as that save, by its maker.
  fake.next("lost", { on: "update" });
  expect(
    await saveDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId, now: later(HOLD_MS + 2000) }, id, me, {
      base: 1,
      edit: { ...draft, body: "Landed." },
    }),
  ).toMatchObject({
    ok: false,
    refusal: "unconfirmed",
  });
  expect(fake.drafts.get(draftId)!.content.body).toBe("Landed.");
  const settled = await readDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId, now: later(3 * HOLD_MS) }, id);
  expect(settled!.versions[0]).toMatchObject({ number: 2, madeBy: "user", userId: me.userId });
});

test("a draft sent or deleted in the mail app, a tool signed in as another account, and a refused send", async () => {
  const { context, fake, me, id, draftId } = await setup();
  fake.state.account = "someone.else@example.com";
  expect(
    await saveDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, { base: 1, edit: { ...draft, body: "x" } }),
  ).toMatchObject({
    ok: false,
    refusal: "otherAccount",
  });
  expect((await readDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id))!.stale).toBe("otherAccount");
  fake.state.account = "Office@firm.example";
  fake.next("refused", { reason: "recipient", on: "send" });
  expect(await sendDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, 1)).toMatchObject({
    ok: false,
    refusal: "refused",
    reason: "recipient",
  });
  // A refusal releases the turn: the draft is still a draft.
  expect((await readDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id))!.deliverable).toMatchObject({
    state: "draft",
    hold: null,
  });
  fake.next("signIn", { on: "read" });
  expect(
    await saveDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, { base: 1, edit: { ...draft, body: "x" } }),
  ).toMatchObject({
    ok: false,
    refusal: "signIn",
  });
  fake.next("unreachable", { on: "read" });
  expect((await readDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id))!.stale).toBe("unreachable");
  fake.sendFromApp(draftId);
  expect((await readDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id))!.deliverable).toMatchObject({
    state: "sentElsewhere",
  });
  // The tool removed: read-only, from what was kept.
  expect((await readDeliverable({ db: context.db, mailbox: null }, id))!.stale).toBe("noTool");
});

test("a deliverable's draft is found by its id in its workspace only", async () => {
  const { context, draftId } = await setup();
  expect(await deliverableOfDraft(context.db, context.workspaceId, draftId)).toMatchObject({ draftId });
  expect(await deliverableOfDraft(context.db, "ws_other", draftId)).toBeNull();
});

test("Audit rows and telemetry hold ids, versions and counts: never the mail's content or an address", async () => {
  const t = await captureTelemetry();
  const { context, fake, me, id, draftId } = await setup();
  fake.edit(draftId, { body: `${SECRET} in Gmail.` });
  await saveDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, {
    base: 1,
    edit: { ...draft, body: `${SECRET} two.` },
  });
  await saveDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, {
    base: 2,
    edit: { ...draft, body: `${SECRET} three.` },
  });
  await sendDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, 3);
  const rows = await context.db.select().from(audit).where(eq(audit.resourceType, "deliverable"));
  expect(rows.map((r) => [r.action, r.result, r.details])).toEqual([
    ["deliverable.created", "ok", { toolId: "tool_mail", version: 1 }],
    ["deliverable.changed", "ok", { toolId: "tool_mail", version: 2, outcome: "edited" }],
    ["deliverable.saved", "ok", { toolId: "tool_mail", version: 3 }],
    ["deliverable.sent", "ok", { toolId: "tool_mail", version: 3, recipients: 1 }],
  ]);
  const everything = (await t.all()) + JSON.stringify(rows);
  for (const leak of [SECRET, "client@example.com", "office@firm.example", "Invoice 114"]) expect(everything).not.toContain(leak);
  expect((await t.metrics()).filter((m) => m.name === "dispand.deliverable.acts").map((m) => m.attributes)).toContainEqual({
    "dispand.deliverable.op": "save",
    "dispand.result": "changed",
  });
  // The versions keep the content, for the people who may read the run.
  expect((await context.db.select().from(deliverableVersions).where(eq(deliverableVersions.deliverableId, id))).map((v) => v.content?.body)).toContain(
    `${SECRET} three.`,
  );
});

test("a held write is settled only in the draft's own mailbox: signed in as another account, it stays held", async () => {
  const { context, fake, me, id } = await setup();
  fake.next("unknown", { on: "send" });
  expect(await sendDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, 1)).toMatchObject({
    ok: false,
    refusal: "unconfirmed",
  });
  // Another account's mailbox has no such draft: read there, it would look gone.
  fake.state.account = "someone.else@example.com";
  const read = await readDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId, now: later(HOLD_MS + 1000) }, id);
  expect(read).toMatchObject({ stale: "otherAccount", deliverable: { state: "draft", hold: { kind: "send" } } });
  expect(fake.state.calls).not.toContain("findSent");
});

test("a send the mailbox took, whose recording fails, keeps its hold: never offered to be sent again", async () => {
  const { context, fake, me, id } = await setup();
  const transaction = context.db.transaction.bind(context.db);
  let n = 0;
  const spy = vi
    .spyOn(context.db, "transaction")
    .mockImplementation(((run: never) => (++n === 2 ? Promise.reject(new Error("db down")) : transaction(run))) as never);
  await expect(sendDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, 1)).rejects.toThrow("db down");
  spy.mockRestore();
  expect(fake.sent).toHaveLength(1);
  expect(await sendDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId }, id, me, 1)).toMatchObject({
    ok: false,
    refusal: "held",
  });
  const settled = await readDeliverable({ db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId, now: later(HOLD_MS + 1000) }, id);
  expect(settled!.deliverable).toMatchObject({ state: "sent", hold: null });
  expect(fake.sent).toHaveLength(1);
});

test("what a save or send refuses before writing: no change, a refused write, a formatted draft, an unknown id, content removed", async () => {
  const { context, fake, me, id, draftId } = await setup();
  const on = { db: context.db, mailbox: fake.mailbox, signer: async () => context.ownerId };
  expect(await saveDeliverable(on, id, me, { base: 1, edit: draft })).toMatchObject({ ok: false, refusal: "unchanged" });
  // The mailbox refuses the write: nothing recorded as saved, the turn released.
  fake.next("refused", { reason: "invalid", on: "update" });
  expect(await saveDeliverable(on, id, me, { base: 1, edit: { ...draft, body: "Refused." } })).toMatchObject({
    ok: false,
    refusal: "refused",
    reason: "invalid",
  });
  expect((await readDeliverable(on, id))!.deliverable.hold).toBeNull();
  expect(await saveDeliverable(on, "dl_none", me, { base: 1, edit: draft })).toMatchObject({ ok: false, refusal: "notDraft" });
  expect(await sendDeliverable(on, "dl_none", me, 1)).toMatchObject({ ok: false, refusal: "notDraft" });
  // Formatted in the mail app: read-only here.
  fake.drafts.set(draftId, { revision: "m_html", content: { ...fake.drafts.get(draftId)!.content, html: true } });
  expect(await saveDeliverable(on, id, me, { base: 2, edit: { ...draft, body: "x" } })).toMatchObject({ ok: false, refusal: "notEditable" });
  expect(await sendDeliverable(on, id, me, 2)).toMatchObject({ ok: false, refusal: "notEditable" });
  // Past the content period, a version keeps no content: nothing to save over or send.
  await context.db.update(deliverableVersions).set({ content: null }).where(eq(deliverableVersions.deliverableId, id));
  expect(await sendDeliverable(on, id, me, 2)).toMatchObject({ ok: false, refusal: "removed" });
  expect(await saveDeliverable(on, id, me, { base: 2, edit: draft })).toMatchObject({ ok: false, refusal: "removed" });
  expect(fake.sent).toHaveLength(0);
});

test("only the person who signed the mailbox's tool in saves and sends, read at the act; a Job saves its own", async () => {
  const { context, fake, me, id } = await setup();
  const on = (signer: string | null) => ({ db: context.db, mailbox: fake.mailbox, signer: async () => signer });
  const edit = { ...draft, body: "Edited." };
  expect(await saveDeliverable(on("someone_else"), id, me, { base: 1, edit })).toMatchObject({ ok: false, refusal: "notSender" });
  expect(await sendDeliverable(on("someone_else"), id, me, 1)).toMatchObject({ ok: false, refusal: "notSender" });
  // A tool signed in before the signer was recorded has none: nobody sends from it until it is signed in again.
  expect(await sendDeliverable(on(null), id, me, 1)).toMatchObject({ ok: false, refusal: "notSender" });
  expect(await sendDeliverable({ db: context.db, mailbox: fake.mailbox }, id, me, 1)).toMatchObject({ ok: false, refusal: "notSender" });
  expect(fake.state.calls).not.toContain("update");
  expect(fake.sent).toHaveLength(0);
  // The tool removed: that is what a person hears, not that they don't sign it.
  expect(await sendDeliverable({ db: context.db, mailbox: null }, id, me, 1)).toMatchObject({ ok: false, refusal: "noTool" });
  expect(await saveDeliverable(on(null), id, { type: "job", runId: "run_x" }, { base: 1, edit })).toMatchObject({ ok: true });
  expect(await sendDeliverable(on(context.ownerId), id, me, 2)).toMatchObject({ ok: true });
});
