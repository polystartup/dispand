import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { AuditDetails, AuditResult } from "../audit/model.ts";
import type { Db, Tx } from "../db/client.ts";
import { type DeliverableHold, deliverables, deliverableVersions, runs } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { meter, recordError, tracer } from "../telemetry/index.ts";
import type { Out } from "../engine/views.ts";
import { closeReview, latestOf } from "./reviews.ts";
import { contentHash, type DraftContent, type DraftEdit, editable, edited, recipientCount } from "./model.ts";
import { type Mailbox, MailboxError, type ReadDraft } from "./provider.ts";

// A deliverable is Dispand's record of one mail draft an agent prepared for review: the draft lives in the mailbox,
// and each version Dispand saved or found there is kept, immutable. Every save and send names the version it acts on
// and is checked at use against what the mailbox holds then; a change found is recorded as a version of its own and
// refused, never replaced. Saves, sends and the versions reads record go one at a time per deliverable: each reads
// and checks on the deliverable's row, locked. A write's turn is recorded on that row (`hold`) before the mailbox is
// called, so an answer lost to a timeout or a restart keeps it: no other save or send lands until what the mailbox
// shows settles it, and a send whose outcome is unknown is never sent again unasked.

/**
 * How long a write whose answer was lost may still land. shortcut: a guess, not measured; size it on a real mailbox
 * (Gmail's API answers in seconds, its retries end within minutes) before deliverables leave the prototype.
 */
export const HOLD_MS = 5 * 60_000;

export type Maker = DeliverableHold["by"];
export type Deliverable = typeof deliverables.$inferSelect;
export type Version = typeof deliverableVersions.$inferSelect;

/** Why an act did nothing. `changed`: the draft isn't at the version named; `latest` is the one it is at now. */
export type Refusal =
  | { refusal: "changed"; latest: Version }
  | { refusal: "held" | "unconfirmed" | "notDraft" | "noTool" | "otherAccount" | "notEditable" | "removed" | "unchanged" | "notSender" }
  | { refusal: "signIn" | "unreachable" }
  | { refusal: "refused"; reason?: string };

export type Outcome<T> = ({ ok: true } & T) | ({ ok: false } & Refusal);

const traces = tracer("deliverables");
const counts = meter("deliverables");

/** Runs one act on a deliverable in its span, and counts how it ended: never content, an address or the mailbox's words. */
export async function act<T extends { ok: boolean }>(op: string, deliverableId: string | null, run: () => Promise<T>): Promise<T> {
  return traces.startActiveSpan(
    `deliverable.${op}`,
    { attributes: { "dispand.deliverable.op": op, ...(deliverableId ? { "dispand.deliverable.id": deliverableId } : {}) } },
    async (span) => {
      let result = "error";
      try {
        const out = await run();
        result = out.ok ? "ok" : (out as unknown as Refusal).refusal;
        return out;
      } catch (error) {
        recordError(span, error instanceof Error ? error.name : "Error");
        throw error;
      } finally {
        span.setAttribute("dispand.result", result);
        span.end();
        counts.counter("dispand.deliverable.acts").add(1, { "dispand.deliverable.op": op, "dispand.result": result });
      }
    },
  );
}

/** A mailbox call in its span, its failure counted by kind. */
async function call<T>(name: string, run: () => Promise<T>): Promise<T> {
  return traces.startActiveSpan(`deliverable.mailbox.${name}`, async (span) => {
    let result = "ok";
    try {
      return await run();
    } catch (error) {
      result = error instanceof MailboxError ? error.failure : "error";
      recordError(span, error instanceof Error ? error.name : "Error");
      throw error;
    } finally {
      span.setAttribute("dispand.result", result);
      span.end();
      counts.counter("dispand.deliverable.mailbox_calls").add(1, { "dispand.deliverable.call": name, "dispand.result": result });
    }
  });
}

const fail = (error: unknown): { ok: false } & Refusal => {
  if (!(error instanceof MailboxError)) throw error;
  if (error.failure === "refused") return { ok: false, refusal: "refused", ...(error.reason ? { reason: error.reason } : {}) };
  // A read that got no answer changed nothing: `unknown` is a write's, handled where it is made.
  return { ok: false, refusal: error.failure === "unknown" ? "unreachable" : error.failure };
};

/**
 * Where an act runs: the database, the deliverable's mailbox (null once its tool is gone), and the time it is read at.
 * `signer`: who signed the mailbox's tool in now (`mailbox.ts`), the only person who may save or send through it; read
 * on the deliverable's turn, so a sign-in changed since the person opened the draft is the one that counts.
 */
export type On = { db: Db; mailbox: Mailbox | null; signer?: () => Promise<string | null>; now?: Date; out?: Out[] };

/** `out`: where a review request it closes is published from, once its transaction committed (`Engine.settled`). */
type Placed = { deliverable: Deliverable; latest: Version; workspaceId: string; ownerId: string | null; out?: Out[] };

async function audit(
  tx: Tx | Db,
  at: Pick<Placed, "deliverable" | "workspaceId" | "ownerId">,
  by: Maker | "mailbox",
  [action, details, result]: ["created" | "saved" | "changed" | "sent" | "sendUnconfirmed", AuditDetails, AuditResult?],
) {
  await recordAudit(tx, {
    workspaceId: at.workspaceId,
    ownerId: by !== "mailbox" && by.type === "user" ? by.userId : at.ownerId,
    actor: by === "mailbox" ? { type: "scheduler" } : by.type === "user" ? { type: "user", userId: by.userId } : { type: "job", runId: by.runId },
    jobId: at.deliverable.runId,
    action: `deliverable.${action}`,
    resource: { type: "deliverable", id: at.deliverable.id },
    ...(result ? { result } : {}),
    details: { ...(at.deliverable.toolId ? { toolId: at.deliverable.toolId } : {}), ...details },
  });
}

/** The deliverable on its turn: its row locked for the transaction, its latest version, and the run's workspace and person. */
function locked<T>({ db, out }: Pick<On, "db" | "out">, deliverableId: string, run: (tx: Tx, at: Placed) => Promise<T>): Promise<T | null> {
  return db.transaction(async (tx) => {
    const [found] = await tx
      .select({ deliverable: deliverables, workspaceId: runs.workspaceId, ownerId: runs.ownerId })
      .from(deliverables)
      .innerJoin(runs, eq(runs.id, deliverables.runId))
      .where(eq(deliverables.id, deliverableId))
      .for("update", { of: deliverables });
    if (!found) return null;
    return run(tx, { ...found, latest: await latestOf(tx, deliverableId), ...(out ? { out } : {}) });
  });
}

async function addVersion(tx: Tx, at: Placed, values: { revision: string; content: DraftContent; by: Maker | "mailbox" }): Promise<Version> {
  const [made] = await tx
    .insert(deliverableVersions)
    .values({
      id: newId("dv"),
      deliverableId: at.deliverable.id,
      number: at.latest.number + 1,
      revision: values.revision,
      hash: contentHash(values.content),
      madeBy: values.by === "mailbox" ? "mailbox" : values.by.type,
      userId: values.by !== "mailbox" && values.by.type === "user" ? values.by.userId : null,
      content: values.content,
    })
    .returning();
  at.latest = made!;
  return made!;
}

/** The draft as read, recorded as a version when it isn't the latest one: an edit made in the mail app. */
async function found(tx: Tx, at: Placed, read: ReadDraft): Promise<Version> {
  if (read.revision === at.latest.revision && contentHash(read.content) === at.latest.hash) return at.latest;
  const made = await addVersion(tx, at, { revision: read.revision, content: read.content, by: "mailbox" });
  await audit(tx, at, "mailbox", ["changed", { version: made.number, outcome: "edited" }]);
  return made;
}

/** The draft is gone from the mailbox: sent from the mail app, when the mailbox can tell, else deleted. */
async function gone(tx: Tx, mailbox: Mailbox, at: Placed): Promise<void> {
  const last = at.latest.content ? { revision: at.latest.revision, content: at.latest.content } : null;
  const sent = last ? await call("sentFromDraft", () => mailbox.sentFromDraft(at.deliverable.draftId, last)) : null;
  const [row] = await tx
    .update(deliverables)
    .set({ state: sent ? "sentElsewhere" : "gone", sentAt: sent?.at ?? null, hold: null })
    .where(eq(deliverables.id, at.deliverable.id))
    .returning();
  at.deliverable = row!;
  await audit(tx, at, "mailbox", ["changed", { version: at.latest.number, outcome: sent ? "sent-elsewhere" : "gone" }]);
  await closeReview(tx, at.deliverable.id, at.out);
}

/** Reads the mailbox and records what changed there: a new version, or the draft gone. False once it is gone. */
async function refresh(tx: Tx, mailbox: Mailbox, at: Placed): Promise<boolean> {
  const read = await call("read", () => mailbox.read(at.deliverable.draftId));
  if (!read) {
    await gone(tx, mailbox, at);
    return false;
  }
  await found(tx, at, read);
  return true;
}

const release = async (tx: Tx | Db, at: Pick<Placed, "deliverable">) => {
  await tx.update(deliverables).set({ hold: null }).where(eq(deliverables.id, at.deliverable.id));
  at.deliverable = { ...at.deliverable, hold: null };
};

/**
 * Settles a write whose answer was lost, once it can no longer land: from what the mailbox shows. A send found in the
 * sent mail was sent; a save whose content the draft holds landed; anything else is the mailbox's own version. Before
 * that, the deliverable stays held. Returns false while it is.
 */
async function settle(tx: Tx, mailbox: Mailbox, at: Placed, now: Date): Promise<boolean> {
  const hold = at.deliverable.hold;
  if (!hold) return true;
  if (new Date(hold.until) > now) return false;
  if (hold.kind === "send") {
    const sent = await call("findSent", () => mailbox.findSent(hold.mark!));
    if (sent) {
      const [row] = await tx.update(deliverables).set({ state: "sent", sentAt: sent.at, hold: null }).where(eq(deliverables.id, at.deliverable.id)).returning();
      at.deliverable = row!;
      await audit(tx, at, hold.by, [
        "sent",
        {
          version: hold.version,
          recipients: at.latest.content ? recipientCount(at.latest.content) : 0,
          outcome: "settled",
        },
      ]);
      await closeReview(tx, at.deliverable.id, at.out);
      return true;
    }
  }
  const read = await call("read", () => mailbox.read(at.deliverable.draftId));
  if (!read) await gone(tx, mailbox, at);
  else if (hold.kind === "save" && hold.content && contentHash(read.content) === hold.hash) {
    const made = await addVersion(tx, at, { revision: read.revision, content: read.content, by: hold.by });
    await audit(tx, at, hold.by, ["saved", { version: made.number, outcome: "settled" }]);
  } else await found(tx, at, read);
  await release(tx, at);
  return true;
}

/** Whether `userId` signed the mailbox's tool in: a person saves to and sends from a mailbox only as its signer. */
const signs = async (signer: On["signer"], userId: string) => !!signer && (await signer()) === userId;

/** Whether the mailbox is signed in as the draft's account now. */
const sameAccount = async (mailbox: Mailbox, at: Placed) =>
  (await call("account", () => mailbox.account())).toLowerCase() === at.deliverable.account.toLowerCase();

/**
 * Checks, on the deliverable's turn, that a save or a send may go: no write under way, still a draft, its tool still
 * there and signed in as the draft's mailbox; then reads the draft and records any change. Returns the refusal, or
 * the latest version as the mailbox has it now.
 */
async function ready(tx: Tx, mailbox: Mailbox | null, at: Placed, now: Date): Promise<({ ok: false } & Refusal) | { ok: true; latest: Version }> {
  if (!mailbox || !at.deliverable.toolId) return { ok: false, refusal: "noTool" };
  // The account first: a hold is settled, and a draft found gone, only in the draft's own mailbox.
  if (!(await sameAccount(mailbox, at))) return { ok: false, refusal: "otherAccount" };
  if (at.deliverable.hold && !(await settle(tx, mailbox, at, now))) return { ok: false, refusal: "held" };
  if (at.deliverable.state !== "draft") return { ok: false, refusal: "notDraft" };
  if (!(await refresh(tx, mailbox, at))) return { ok: false, refusal: "notDraft" };
  return { ok: true, latest: at.latest };
}

/** Takes the deliverable's turn for a write: recorded, and committed, before the mailbox is called. */
async function hold(tx: Tx, at: Placed, value: Omit<DeliverableHold, "until">, now: Date): Promise<void> {
  const held = { ...value, until: new Date(now.getTime() + HOLD_MS).toISOString() };
  await tx.update(deliverables).set({ hold: held }).where(eq(deliverables.id, at.deliverable.id));
}

/** A Job's new deliverable: a draft made in the mailbox, as version 1. */
export function createDeliverable(
  { db, mailbox }: { db: Db; mailbox: Mailbox },
  job: { runId: string; workspaceId: string; ownerId: string | null },
  { toolId, edit, threadId }: { toolId: string; edit: DraftEdit; threadId: string | null },
): Promise<Outcome<{ deliverable: Deliverable; version: Version }>> {
  return act("create", null, async () => {
    let account: string;
    let made: Awaited<ReturnType<Mailbox["create"]>>;
    try {
      account = await call("account", () => mailbox.account());
      made = await call("create", () => mailbox.create(edited(edit, null), threadId));
    } catch (error) {
      return fail(error);
    }
    return db.transaction(async (tx) => {
      const [deliverable] = await tx
        .insert(deliverables)
        .values({ id: newId("dl"), runId: job.runId, toolId, draftId: made.draftId, account, threadId })
        .returning();
      const [version] = await tx
        .insert(deliverableVersions)
        .values({
          id: newId("dv"),
          deliverableId: deliverable!.id,
          number: 1,
          revision: made.revision,
          hash: contentHash(made.content),
          madeBy: "job",
          content: made.content,
        })
        .returning();
      await audit(tx, { deliverable: deliverable!, workspaceId: job.workspaceId, ownerId: job.ownerId }, { type: "job", runId: job.runId }, [
        "created",
        {
          version: 1,
        },
      ]);
      return { ok: true as const, deliverable: deliverable!, version: version! };
    });
  });
}

/** What a read gives: the deliverable, its versions newest first, and why the mailbox couldn't be read, if it couldn't. */
export type Read = { deliverable: Deliverable; versions: Version[]; stale?: "signIn" | "unreachable" | "otherAccount" | "noTool" | "held" };

/**
 * The deliverable as the mailbox has it now: an edit made there, the draft sent or gone, recorded first. When the
 * mailbox can't be read, the versions as last saved, and why. Null for none.
 */
export async function readDeliverable({ db, mailbox, now = new Date(), out: published }: On, deliverableId: string): Promise<Read | null> {
  const out = await act("read", deliverableId, async () => {
    const read = await locked({ db, out: published }, deliverableId, async (tx, at) => {
      let stale: Read["stale"];
      // Its tool removed: no mailbox will ever answer for it, so its review request closes.
      if (!at.deliverable.toolId) await closeReview(tx, at.deliverable.id, at.out);
      try {
        if (!mailbox || !at.deliverable.toolId) stale = "noTool";
        else if (at.deliverable.hold || at.deliverable.state === "draft") {
          if (!(await sameAccount(mailbox, at))) stale = "otherAccount";
          else if (at.deliverable.hold && !(await settle(tx, mailbox, at, now))) stale = "held";
          else if (at.deliverable.state === "draft") await refresh(tx, mailbox, at);
        }
      } catch (error) {
        const refusal = fail(error).refusal;
        stale = refusal === "signIn" ? "signIn" : "unreachable";
      }
      return { deliverable: at.deliverable, ...(stale ? { stale } : {}) };
    });
    return { ok: read !== null, read };
  });
  if (!out.read) return null;
  const versions = await db
    .select()
    .from(deliverableVersions)
    .where(eq(deliverableVersions.deliverableId, deliverableId))
    .orderBy(desc(deliverableVersions.number));
  return { ...out.read, versions };
}

/**
 * Saves `edit` as the version after `base`, by a person or a Job. Refused when the draft isn't at `base` any more,
 * whoever changed it (another save, the mail app): nothing is written then, and the refusal names the latest version.
 */
export function saveDeliverable(
  { db, mailbox, signer, now = new Date(), out }: On,
  deliverableId: string,
  by: Maker,
  { base, edit }: { base: number; edit: DraftEdit },
): Promise<Outcome<{ version: Version }>> {
  return act("save", deliverableId, async () => {
    let content: DraftContent | undefined;
    let placed: Placed | undefined;
    const checked = await locked({ db, out }, deliverableId, async (tx, at) => {
      if (by.type === "user" && mailbox && !(await signs(signer, by.userId))) return { ok: false as const, refusal: "notSender" as const };
      const go = await ready(tx, mailbox, at, now).catch(fail);
      if (!go.ok) return go;
      if (go.latest.number !== base) return { ok: false as const, refusal: "changed" as const, latest: go.latest };
      if (!go.latest.content) return { ok: false as const, refusal: "removed" as const };
      if (!editable(go.latest.content)) return { ok: false as const, refusal: "notEditable" as const };
      content = edited(edit, go.latest.content);
      const hash = contentHash(content);
      // two hashes of the mail's content, neither a secret (a Semgrep timing-attack false positive)
      // nosemgrep
      if (go.latest.hash === hash) return { ok: false as const, refusal: "unchanged" as const };
      await hold(tx, at, { kind: "save", version: base, hash, content, by }, now);
      placed = at;
      return { ok: true as const };
    });
    if (!checked) return { ok: false, refusal: "notDraft" };
    if (!checked.ok) return checked;
    const at = placed!;
    let revision: string;
    try {
      ({ revision } = await call("update", () => mailbox!.update(at.deliverable.draftId, content!, at.deliverable.threadId)));
    } catch (error) {
      if (error instanceof MailboxError && error.failure === "unknown") return { ok: false, refusal: "unconfirmed" };
      await release(db, at);
      await audit(db, at, by, ["saved", { version: base, outcome: error instanceof MailboxError ? error.failure : "error" }, "failed"]);
      return fail(error);
    }
    return db.transaction(async (tx) => {
      const version = await addVersion(tx, at, { revision, content: content!, by });
      await release(tx, at);
      await audit(tx, at, by, ["saved", { version: version.number }]);
      return { ok: true as const, version };
    });
  });
}

/**
 * Sends `version` exactly, by a person: only while it is the draft's latest version, the mailbox signed in as the
 * draft's, and nothing else under way. Its content goes in the send itself, so what leaves is what was confirmed. A
 * send whose answer is lost holds the deliverable until it is found sent, or found not sent and confirmed again.
 */
export function sendDeliverable(
  { db, mailbox, signer, now = new Date(), out }: On,
  deliverableId: string,
  by: { type: "user"; userId: string },
  version: number,
): Promise<Outcome<{ sentAt: Date }>> {
  return act("send", deliverableId, async () => {
    let placed: Placed | undefined;
    let mark = "";
    const checked = await locked({ db, out }, deliverableId, async (tx, at) => {
      // A tool removed says so first: there is no mailbox to send from, whoever asks.
      if (mailbox && !(await signs(signer, by.userId))) return { ok: false as const, refusal: "notSender" as const };
      const go = await ready(tx, mailbox, at, now).catch(fail);
      if (!go.ok) return go;
      if (go.latest.number !== version) return { ok: false as const, refusal: "changed" as const, latest: go.latest };
      if (!go.latest.content) return { ok: false as const, refusal: "removed" as const };
      if (!editable(go.latest.content)) return { ok: false as const, refusal: "notEditable" as const };
      mark = `<${randomUUID()}@${at.deliverable.account.split("@").pop()}>`;
      await hold(tx, at, { kind: "send", version, hash: go.latest.hash, mark, by }, now);
      placed = at;
      return { ok: true as const };
    });
    if (!checked) return { ok: false, refusal: "notDraft" };
    if (!checked.ok) return checked;
    const at = placed!;
    const content = at.latest.content!;
    const recipients = recipientCount(content);
    let sent: Awaited<ReturnType<Mailbox["send"]>>;
    try {
      sent = await call("send", () => mailbox!.send(at.deliverable.draftId, content, at.deliverable.threadId, mark));
    } catch (error) {
      if (error instanceof MailboxError && error.failure === "unknown") {
        await audit(db, at, by, ["sendUnconfirmed", { version, recipients }]);
        return { ok: false, refusal: "unconfirmed" };
      }
      await release(db, at);
      await audit(db, at, by, ["sent", { version, recipients, outcome: error instanceof MailboxError ? (error.reason ?? error.failure) : "error" }, "failed"]);
      return fail(error);
    }
    // Sent: a failure to record it from here keeps the hold, which `settle` closes once it finds the mail sent.
    return db.transaction(async (tx) => {
      await tx.update(deliverables).set({ state: "sent", sentAt: sent.at, hold: null }).where(eq(deliverables.id, at.deliverable.id));
      await audit(tx, at, by, ["sent", { version, recipients }]);
      await closeReview(tx, at.deliverable.id, at.out);
      return { ok: true as const, sentAt: sent.at };
    });
  });
}

/** Whether `draftId` is a deliverable's draft in the workspace: the provider's own send of it by id is refused. */
export async function deliverableOfDraft(db: Db | Tx, workspaceId: string, draftId: string): Promise<Deliverable | null> {
  const [row] = await db
    .select({ deliverable: deliverables })
    .from(deliverables)
    .innerJoin(runs, eq(runs.id, deliverables.runId))
    .where(and(eq(deliverables.draftId, draftId), eq(runs.workspaceId, workspaceId)));
  return row?.deliverable ?? null;
}

/**
 * Whether a call of a mail tool's own action would send a deliverable's draft by its id: refused, whichever tool it
 * goes through, since its Approval binds the id and the draft sent would be whatever the mailbox holds then, not a
 * version a person confirmed. A deliverable is sent by a person, from Dispand.
 */
export async function sendsDeliverable(db: Db | Tx, workspaceId: string, action: string, args: unknown): Promise<boolean> {
  if (!/send/i.test(action) || typeof args !== "object" || args === null) return false;
  // Every spelling given: a server may read either, whichever the other names.
  const { draftId, draft_id: snake } = args as { draftId?: unknown; draft_id?: unknown };
  for (const id of [draftId, snake]) if (typeof id === "string" && (await deliverableOfDraft(db, workspaceId, id))) return true;
  return false;
}
