import { and, type Column, desc, eq, exists, gt, gte, inArray, isNull, ne, not, or, sql } from "drizzle-orm";
import { alias, QueryBuilder } from "drizzle-orm/pg-core";
import { generateRequestDetails, type PushSubscription, type RequestOptions, WebPushError } from "web-push";
import type { Db } from "../db/client.ts";
import {
  agents,
  notePushDeliveries,
  notes,
  pushDeliveries,
  pushFailureDeliveries,
  pushSubscriptions,
  questions,
  runs,
  spending,
  user,
  workflows,
  workspaces,
} from "../db/schema.ts";
import { detached, eachScope, inScope, type Scope, SYSTEM } from "../db/scope.ts";
import { ANY_WORKSPACE, type Engine } from "../engine/engine.ts";
import { jobAgentNameSql } from "../jobs/agent-name.ts";
import { failureItemsOf, failureNeedsYou, sourceOf, unacknowledgedFailure } from "../jobs/failures.ts";
import { emailTargets, sendEmails } from "../notifications/email.ts";
import { type NoticeEmail, pushes } from "../notifications/settings.ts";
import { errorKind, logError } from "../log.ts";
import { type Language, rendered } from "../messages/index.ts";
import type { SecretBox } from "../secrets.ts";
import { waitingTotal } from "../questions/procedures.ts";
import { isFor, mayBeFor } from "../spending/items.ts";
import { asked, itemText, ofItem, toldKinds } from "./items.ts";
import { inSpan, meter, recordError, tracer } from "../telemetry/index.ts";
import { authorize } from "../workspace/authorize.ts";
import { visibleText } from "../visible-text.ts";
import { notHeld, unlessHeld } from "../workspace/gate.ts";
import { subscriptionKeysAad, vapidKeys } from "./keys.ts";

const traces = tracer("push");
const counts = meter("push");

/** Items asked within this window after the first go as one push, with their count. */
export const WINDOW_MS = 10_000;
/** A device that failed is tried again after this, while its items still wait, then twice as late each time, up to `MAX_RETRY_MS`. */
export const RETRY_MS = 60_000;
export const MAX_RETRY_MS = 3_600_000;

/** How long to wait after the `failures`-th flush in a row that left a device failed. */
export const retryDelay = (failures: number, base = RETRY_MS) => Math.min(base * 2 ** Math.max(0, failures - 1), Math.max(base, MAX_RETRY_MS));

/**
 * What a push carries through the browser vendor's push service: a sentence naming the agent and
 * the item's kind, how many items it stands for, and the newest one's random id. Never a
 * question's text or a proposal's items.
 */
/** `waiting`: how many items wait for the recipient in that workspace, for the app icon's badge: a number, nothing else. */
/** `tag`: the notification it replaces, when not an Inbox item's (`dispand-inbox`): a failure never hides an Approval's alert. */
export type PushPayload = { text: string; count: number; itemId: string; waiting: number; tag?: string };

/** How long a push service has to answer. */
export const TIMEOUT_MS = 15_000;

export type Send = (subscription: PushSubscription, payload: string, options: RequestOptions) => Promise<unknown>;

/**
 * Posts a push through `fetch` (the app's address-guarded one in production, as for tools): `web-push`
 * encrypts and signs it, and its answer is never read, only its status, within `TIMEOUT_MS`.
 */
export function pushVia(fetch: typeof globalThis.fetch): Send {
  return async (subscription, payload, options) => {
    const request = generateRequestDetails(subscription, payload, options);
    // fetch sets the length itself.
    const headers = Object.entries(request.headers)
      .filter(([name]) => name.toLowerCase() !== "content-length")
      .map(([name, value]) => [name, String(value)] as [string, string]);
    const response = await fetch(request.endpoint, {
      method: request.method,
      headers,
      body: request.body as Uint8Array<ArrayBuffer>,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok) throw new WebPushError("The push service refused the push", response.status, {}, "", request.endpoint);
  };
}

type Options = {
  /** The VAPID subject: the app's https URL, or a `mailto:`. */
  subject: string;
  /** How a push is posted: `pushVia(fetch)` by default. */
  send?: Send;
  windowMs?: number;
  retryMs?: number;
  /** Notices by e-mail too, where the install sends mail (`notifications/email.ts`): how, and the app's address for its links. */
  email?: { send: NoticeEmail; appUrl: string };
};

/**
 * What may wait: a pending Inbox item (never a consult) that a device made before it was asked, of a person it may be for
 * (`mayBeFor`), hasn't got, in a workspace that isn't held. Read across workspaces under SYSTEM, so by ids and kinds only.
 */
const unsent = and(isNull(workspaces.heldAt), asked, isNull(pushDeliveries.questionId));
/** What waits, read in a workspace's scope: of the notices, only a reached budget's item and a limit-per-Job item are pushed. */
const waiting = and(unsent, toldKinds);
/**
 * The devices an item goes to, read on every flush: its addressee's; for a notice, each of those who manage its workspace now.
 * `shortcut: each notice waiting is compared with every device; join the workspace's members first once there are thousands of both.`
 */
const reaching = (db: Db, theirs = isFor) =>
  and(
    theirs(db, pushSubscriptions.ownerId, spending.workspaceId),
    gt(questions.createdAt, pushSubscriptions.createdAt),
    pushes(pushSubscriptions.ownerId, "waiting"),
  );
const reached = and(eq(pushDeliveries.questionId, questions.id), eq(pushDeliveries.subscriptionId, pushSubscriptions.id));

/**
 * A failed Job's devices: its person's (`runs.owner_id`, the schedule's or trigger's owner) that were made before it
 * ended, haven't got it, and have got no other failure of the same source still unacknowledged: one push per source until it is.
 * Read across workspaces under SYSTEM too, so by ids and kinds only; who may still read it is checked at use (`failureNeedsYou`).
 * A conversation reopened and failed again ends later than its push: it is pushed again.
 */
const pushedRun = alias(runs, "pushed_run");
const failing = and(
  notHeld(runs.workspaceId),
  unacknowledgedFailure(),
  gt(runs.finishedAt, pushSubscriptions.createdAt),
  pushes(pushSubscriptions.ownerId, "jobFailed"),
  not(
    exists(
      new QueryBuilder()
        .select({ one: sql`1` })
        .from(pushFailureDeliveries)
        .innerJoin(pushedRun, eq(pushedRun.id, pushFailureDeliveries.runId))
        .where(
          and(
            eq(pushFailureDeliveries.subscriptionId, pushSubscriptions.id),
            or(
              and(eq(pushedRun.id, runs.id), gte(pushFailureDeliveries.sentAt, runs.finishedAt)),
              and(
                ne(pushedRun.id, runs.id),
                eq(pushedRun.ownerId, runs.ownerId),
                eq(pushedRun.workspaceId, runs.workspaceId),
                unacknowledgedFailure(pushedRun),
                eq(sourceOf(pushedRun), sourceOf()),
              ),
            ),
          ),
        ),
    ),
  ),
);

/**
 * A note its person hears of by push: unread, to each of their devices made before it that hasn't got it. Read under SYSTEM
 * too, so by ids and times only; whether it is still theirs is checked at use (`noteKind.theirs`).
 */
const noteReached = and(eq(notePushDeliveries.noteId, notes.id), eq(notePushDeliveries.subscriptionId, pushSubscriptions.id));
const noteUnsent = and(
  notHeld(runs.workspaceId),
  isNull(notes.readAt),
  gt(notes.createdAt, pushSubscriptions.createdAt),
  isNull(notePushDeliveries.noteId),
  pushes(pushSubscriptions.ownerId, "note"),
);

/** Each workspace's recipients with an item waiting (`waitingItems`) or a failure to hear of (`failedItems`), as scopes, read under SYSTEM. */
export function pushTargets(db: Db): Promise<Scope[]> {
  return inScope(SYSTEM, async () => {
    const waitingFor = await db
      .selectDistinct({ organizationId: workspaces.organizationId, workspaceId: workspaces.id, userId: pushSubscriptions.ownerId })
      .from(questions)
      .leftJoin(runs, eq(runs.id, questions.runId))
      .leftJoin(spending, eq(spending.id, questions.spendingId))
      .innerJoin(workspaces, ofItem)
      .innerJoin(pushSubscriptions, reaching(db, mayBeFor))
      .leftJoin(pushDeliveries, reached)
      .where(unsent);
    // Every failed run not acknowledged yet, by status and times only: which failed by itself, and of which source, is read in its recipient's scope (`failing`).
    // shortcut: a run stopped by hand stays a candidate here until acknowledged; mark stops in a column of their own if that grows.
    const failedFor = await db
      .selectDistinct({ organizationId: workspaces.organizationId, workspaceId: workspaces.id, userId: pushSubscriptions.ownerId })
      .from(runs)
      .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
      .innerJoin(pushSubscriptions, eq(pushSubscriptions.ownerId, runs.ownerId))
      .leftJoin(
        pushFailureDeliveries,
        and(
          eq(pushFailureDeliveries.runId, runs.id),
          eq(pushFailureDeliveries.subscriptionId, pushSubscriptions.id),
          gte(pushFailureDeliveries.sentAt, runs.finishedAt),
        ),
      )
      .where(
        and(
          notHeld(runs.workspaceId),
          eq(runs.status, "failed"),
          isNull(runs.failureAcknowledgedAt),
          gt(runs.finishedAt, pushSubscriptions.createdAt),
          isNull(pushFailureDeliveries.runId),
          pushes(pushSubscriptions.ownerId, "jobFailed"),
        ),
      );
    const notedFor = await db
      .selectDistinct({ organizationId: workspaces.organizationId, workspaceId: workspaces.id, userId: pushSubscriptions.ownerId })
      .from(notes)
      .innerJoin(runs, eq(runs.id, notes.runId))
      .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
      .innerJoin(pushSubscriptions, eq(pushSubscriptions.ownerId, notes.addresseeId))
      .leftJoin(notePushDeliveries, noteReached)
      .where(noteUnsent);
    return [...new Map([...waitingFor, ...failedFor, ...notedFor].map((t) => [`${t.workspaceId}\u0000${t.userId}`, t])).values()];
  });
}

/** Every pending Inbox item with every subscription it hasn't reached and that was made before it was asked, newest first. */
function waitingItems(db: Db) {
  return db
    .select({
      organizationId: workspaces.organizationId,
      workspaceId: workspaces.id,
      itemId: questions.id,
      kind: questions.kind,
      payload: questions.payload,
      route: questions.route,
      trial: sql<boolean>`(${runs.trigger}->>'trial') is not null`,
      agentName: jobAgentNameSql,
      workflowName: workflows.name,
      subscriptionId: pushSubscriptions.id,
      ownerId: pushSubscriptions.ownerId,
      endpoint: pushSubscriptions.endpoint,
      keys: pushSubscriptions.keys,
      language: pushSubscriptions.language,
      chosen: user.language,
    })
    .from(questions)
    .leftJoin(runs, eq(runs.id, questions.runId))
    .leftJoin(spending, eq(spending.id, questions.spendingId))
    .innerJoin(workspaces, ofItem)
    .innerJoin(pushSubscriptions, reaching(db))
    .innerJoin(user, eq(user.id, pushSubscriptions.ownerId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(workflows, eq(workflows.id, runs.workflowId))
    .leftJoin(pushDeliveries, reached)
    .where(waiting)
    .orderBy(desc(questions.createdAt), desc(questions.id));
}

type Waiting = Awaited<ReturnType<typeof waitingItems>>[number];

/** Every failure its person's devices haven't heard of (`failing`), with each of those devices, newest first. */
function failedItems(db: Db) {
  return db
    .select({
      organizationId: workspaces.organizationId,
      workspaceId: workspaces.id,
      itemId: runs.id,
      agentName: jobAgentNameSql,
      workflowName: workflows.name,
      subscriptionId: pushSubscriptions.id,
      ownerId: pushSubscriptions.ownerId,
      endpoint: pushSubscriptions.endpoint,
      keys: pushSubscriptions.keys,
      language: pushSubscriptions.language,
      chosen: user.language,
    })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
    .innerJoin(pushSubscriptions, eq(pushSubscriptions.ownerId, runs.ownerId))
    .innerJoin(user, eq(user.id, pushSubscriptions.ownerId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(workflows, eq(workflows.id, runs.workflowId))
    .where(failing)
    .orderBy(desc(runs.finishedAt), desc(runs.id));
}

type Failed = Awaited<ReturnType<typeof failedItems>>[number];

/** Every note its person's devices haven't got (`noteUnsent`), with each of those devices, newest first. */
function noteItems(db: Db) {
  return db
    .select({
      organizationId: workspaces.organizationId,
      workspaceId: workspaces.id,
      itemId: notes.id,
      agentName: jobAgentNameSql,
      subscriptionId: pushSubscriptions.id,
      ownerId: pushSubscriptions.ownerId,
      endpoint: pushSubscriptions.endpoint,
      keys: pushSubscriptions.keys,
      language: pushSubscriptions.language,
      chosen: user.language,
    })
    .from(notes)
    .innerJoin(runs, eq(runs.id, notes.runId))
    .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
    .innerJoin(pushSubscriptions, eq(pushSubscriptions.ownerId, notes.addresseeId))
    .innerJoin(user, eq(user.id, pushSubscriptions.ownerId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(notePushDeliveries, noteReached)
    .where(noteUnsent)
    .orderBy(desc(notes.createdAt), desc(notes.id));
}

type Noted = Awaited<ReturnType<typeof noteItems>>[number];
/** What one push needs of each item it stands for, whichever kind. */
type Item = Pick<Failed, "organizationId" | "workspaceId" | "itemId" | "subscriptionId" | "ownerId" | "endpoint" | "keys" | "language" | "chosen">;
/** One kind of push: which of a device's items are still the recipient's (checked at use), what it says, and its sent-once record, written before it goes. */
type Kind<T extends Item> = {
  /** Run first, before the recipient's role is read: what moves on with no regard to them (an escalation). */
  settle?: (items: T[]) => Promise<T[]>;
  theirs: (items: T[], to: T) => Promise<T[]>;
  text: (newest: T, language: Language, count: number) => Promise<string>;
  /** Its record of each item, by id, marked as going (`sending`): those not claimed meanwhile. */
  claim: (items: T[]) => Promise<{ id: string }[]>;
  /** It went: the mark goes, the record stays. */
  went: (items: T[]) => Promise<unknown>;
  /** It didn't go: the next flush claims it again. */
  giveBack: (items: T[]) => Promise<unknown>;
  tag?: string;
};

/** The records of one push: its device's, of its items. */
const sentTo = (device: Column, of: Column, items: Item[]) =>
  and(
    eq(device, items[0]!.subscriptionId),
    inArray(
      of,
      items.map((i) => i.itemId),
    ),
  );

/** Groups rows by device and workspace: one push each. */
function byDevice<T extends Item>(rows: T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = `${row.subscriptionId}\u0000${row.workspaceId}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()];
}

/**
 * Sends every pending Inbox item (a Question or an Approval, never a consult) to every
 * subscription made before it was asked and not yet sent it. What goes is a row
 * (`push_deliveries`) first, so a restart sends what waited, once: woken by `questionChanges`, and at start.
 */
export class PushSender {
  private timer: NodeJS.Timeout | undefined;
  private due = 0;
  /** Flushes in a row that left a device failed (the backoff). */
  private failures = 0;
  private running: Promise<void> = Promise.resolve();
  /** The e-mail pass under way (`mail`), whether another was asked for meanwhile, and its own streak of failures. */
  private mailing: Promise<void> | undefined;
  private mailAgain = false;
  private mailFailures = 0;
  private readonly stopping = new AbortController();

  constructor(
    private readonly db: Db,
    private readonly engine: Pick<Engine, "questionChanges" | "checkEscalation">,
    private readonly secrets: SecretBox,
    private readonly options: Options,
  ) {}

  start(): void {
    const changes = this.engine.questionChanges.subscribe(ANY_WORKSPACE, { signal: this.stopping.signal });
    void (async () => {
      try {
        for await (const change of changes) {
          void change;
          this.wake();
        }
      } catch {
        // Aborted by `stop()`.
      }
    })();
    // What waited while the app was down.
    this.wake();
  }

  /** Flushes after `delay`, or sooner when already due sooner: what comes meanwhile goes in the same push. */
  wake(delay = this.options.windowMs ?? WINDOW_MS): void {
    const at = Date.now() + delay;
    if (this.stopping.signal.aborted || (this.timer && this.due <= at)) return;
    clearTimeout(this.timer);
    this.due = at;
    // With no scope, whoever woke it (a Job's question, a request), then under SYSTEM: a flush
    // spans every workspace and splits itself by recipient (`eachScope`).
    this.timer = setTimeout(
      detached(() => {
        this.timer = undefined;
        void inScope(SYSTEM, () => this.flush());
      }),
      delay,
    );
    this.timer.unref();
  }

  /** Sends what waits now, one flush at a time; settled once its e-mails are too. */
  flush(): Promise<void> {
    this.running = this.running
      .then(() => this.sendWaiting())
      .catch((err: unknown) => {
        logError("push.flush failed", err);
        this.wake(retryDelay(++this.failures, this.options.retryMs));
      });
    return this.running.then(() => this.mailing);
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    clearTimeout(this.timer);
    await this.running;
    await this.mailing;
  }

  private sendWaiting(): Promise<void> {
    if (this.options.email) this.mail();
    return inSpan(traces, "push.flush", {}, errorKind, async (span) => {
      let items = 0;
      const outcomes: string[] = [];
      // Per workspace and recipient (`eachScope`); once, as is, on a single-tenant database.
      await eachScope(this.db, pushTargets, async () => {
        const waiting = await waitingItems(this.db);
        const failed = await failedItems(this.db);
        const noted = await noteItems(this.db);
        items += waiting.length + failed.length + noted.length;
        if (waiting.length + failed.length + noted.length === 0) return;
        // One push per device and workspace for what waits, and one for failures: each workspace's items go only once its access is checked.
        const vapid = await vapidKeys(this.db, this.secrets);
        outcomes.push(
          ...(await Promise.all([
            ...byDevice(waiting).map((group) => this.sendOne(group, vapid, this.waitingKind)),
            ...byDevice(failed).map((group) => this.sendOne(group, vapid, this.failedKind)),
            ...byDevice(noted).map((group) => this.sendOne(group, vapid, this.noteKind)),
          ])),
        );
      });
      span.setAttribute("dispand.push.items", items);
      if (items === 0 && !outcomes.includes("failed")) {
        // Nothing waits: a streak of failures is over.
        this.failures = 0;
        return;
      }
      if (outcomes.includes("failed")) this.wake(retryDelay(++this.failures, this.options.retryMs));
      else this.failures = 0;
    });
  }

  /**
   * The e-mails, apart from the pushes: a mail service slow to answer never holds a push back. One pass at a time; one
   * asked for meanwhile runs once it is over, as what came meanwhile may need it.
   */
  private mail(): void {
    if (this.mailing) {
      this.mailAgain = true;
      return;
    }
    this.mailing = (async () => {
      do {
        this.mailAgain = false;
        await this.sendMails();
      } while (this.mailAgain && !this.stopping.signal.aborted);
    })()
      .catch((err: unknown) => {
        logError("push.mail failed", err);
        this.wake(retryDelay(++this.mailFailures, this.options.retryMs));
      })
      .finally(() => {
        this.mailing = undefined;
      });
  }

  private sendMails(): Promise<void> {
    return inSpan(traces, "push.mail", {}, errorKind, async () => {
      const email = this.options.email!;
      let failed = false;
      let retryIn: number | undefined;
      await eachScope(this.db, emailTargets, async () => {
        const mailed = await sendEmails(this.db, email.send, email.appUrl, (item) => this.stillTheirs(item));
        failed ||= mailed.failed;
        if (mailed.retryIn !== undefined) retryIn = Math.min(retryIn ?? mailed.retryIn, mailed.retryIn);
      });
      // A person held back by the hour gets their e-mail once it is up.
      if (retryIn !== undefined) this.wake(retryIn);
      if (failed) this.wake(retryDelay(++this.mailFailures, this.options.retryMs));
      else this.mailFailures = 0;
    });
  }

  /** Whether an escalation is still the person's (`checkEscalation`); one whose addressee may no longer be asked moves on now. */
  private async stillTheirs(item: { itemId: string; ownerId: string }): Promise<boolean> {
    return (await this.engine.checkEscalation(item.itemId, { type: "scheduler" })) === item.ownerId;
  }

  /** What waits in the Inbox: an escalation still theirs, and an item still for them. */
  private readonly waitingKind: Kind<Waiting> = {
    settle: async (waiting) => {
      // Check at use, on every flush, retries included: an escalation whose addressee may no longer
      // be asked moves on (`checkEscalation`), and reaches its new addressee on the next flush instead.
      const items: Waiting[] = [];
      for (const item of waiting) if (!item.route || (await this.stillTheirs(item))) items.push(item);
      return items;
    },
    theirs: async (items, to) => {
      const theirs = await this.db
        .select({ id: questions.id })
        .from(questions)
        .where(
          and(
            inArray(
              questions.id,
              items.map((i) => i.itemId),
            ),
            isFor(this.db, to.ownerId, to.workspaceId),
          ),
        );
      const ids = new Set(theirs.map((q) => q.id));
      return items.filter((i) => ids.has(i.itemId));
    },
    // Names an agent or a workflow chose: their hidden characters written out, as on every screen.
    text: async (newest, language, count) => visibleText(await itemText(this.db, newest, language, count)),
    claim: (items) =>
      this.db
        .insert(pushDeliveries)
        .values(items.map((i) => ({ questionId: i.itemId, subscriptionId: i.subscriptionId, sending: true })))
        .onConflictDoNothing()
        .returning({ id: pushDeliveries.questionId }),
    went: (items) =>
      this.db
        .update(pushDeliveries)
        .set({ sending: false })
        .where(sentTo(pushDeliveries.subscriptionId, pushDeliveries.questionId, items)),
    giveBack: (items) => this.db.delete(pushDeliveries).where(sentTo(pushDeliveries.subscriptionId, pushDeliveries.questionId, items)),
  };

  /** A Job of theirs failed: one they may still read and acknowledge, named by its agent or workflow, never its error. */
  private readonly failedKind: Kind<Failed> = {
    tag: "dispand-failed",
    theirs: async (failed, to) => {
      const theirs = await this.db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            inArray(
              runs.id,
              failed.map((i) => i.itemId),
            ),
            failureNeedsYou({ db: this.db, job: undefined, ownerId: to.ownerId }, to.workspaceId),
          ),
        );
      const ids = new Set(theirs.map((r) => r.id));
      return failed.filter((i) => ids.has(i.itemId));
    },
    text: async ({ agentName, workflowName }, language, count) =>
      visibleText(rendered(language, "push.failed", { agent: agentName ?? workflowName ?? "", count })),
    // Pushed for an earlier end of the same Job, it goes again (`failing`).
    claim: (items) =>
      this.db
        .insert(pushFailureDeliveries)
        .values(items.map((i) => ({ runId: i.itemId, subscriptionId: i.subscriptionId, sending: true })))
        .onConflictDoUpdate({
          target: [pushFailureDeliveries.runId, pushFailureDeliveries.subscriptionId],
          set: { sentAt: sql`now()`, sending: true },
          setWhere: sql`${pushFailureDeliveries.sentAt} < (select r.finished_at from ${runs} r where r.id = ${pushFailureDeliveries.runId})`,
        })
        .returning({ id: pushFailureDeliveries.runId }),
    went: (items) =>
      this.db
        .update(pushFailureDeliveries)
        .set({ sending: false })
        .where(sentTo(pushFailureDeliveries.subscriptionId, pushFailureDeliveries.runId, items)),
    giveBack: (items) => this.db.delete(pushFailureDeliveries).where(sentTo(pushFailureDeliveries.subscriptionId, pushFailureDeliveries.runId, items)),
  };

  /** A note an agent left them: still theirs and unread, named by its agent, never its words. */
  private readonly noteKind: Kind<Noted> = {
    tag: "dispand-note",
    theirs: async (noted, to) => {
      const theirs = await this.db
        .select({ id: notes.id })
        .from(notes)
        .innerJoin(runs, eq(runs.id, notes.runId))
        .where(
          and(
            inArray(
              notes.id,
              noted.map((i) => i.itemId),
            ),
            eq(notes.addresseeId, to.ownerId),
            eq(runs.workspaceId, to.workspaceId),
            isNull(notes.readAt),
            // Still on: a switch turned off since the batch was read wins.
            pushes(to.ownerId, "note"),
          ),
        );
      const ids = new Set(theirs.map((n) => n.id));
      return noted.filter((i) => ids.has(i.itemId));
    },
    text: async ({ agentName }, language, count) => visibleText(rendered(language, "push.note", { agent: agentName ?? "", count })),
    claim: (items) =>
      this.db
        .insert(notePushDeliveries)
        .values(items.map((i) => ({ noteId: i.itemId, subscriptionId: i.subscriptionId, sending: true })))
        .onConflictDoNothing()
        .returning({ id: notePushDeliveries.noteId }),
    went: (items) =>
      this.db
        .update(notePushDeliveries)
        .set({ sending: false })
        .where(sentTo(notePushDeliveries.subscriptionId, notePushDeliveries.noteId, items)),
    giveBack: (items) => this.db.delete(notePushDeliveries).where(sentTo(notePushDeliveries.subscriptionId, notePushDeliveries.noteId, items)),
  };

  /** One push to one subscription for its waiting items (newest first): sent, gone (404 or 410: deleted), or failed (tried again). */
  private async sendOne<T extends Item>(group: T[], vapid: { publicKey: string; privateKey: string }, kind: Kind<T>): Promise<string> {
    const to = group[0]!;
    const settled = kind.settle ? await kind.settle(group) : group;
    // The recipient's role now, read on every flush, retries included: a person removed from the workspace gets nothing more,
    // nor one who manages it no more its notices.
    if (!(await authorize(this.db, to.ownerId, to.organizationId, to.workspaceId))) return "skipped";
    const theirs = await kind.theirs(settled, to);
    if (theirs.length === 0) return "skipped";
    // Claimed before it goes, and going until its mark is cleared (`workspace/at-work.ts`): a hold refuses the claim, or
    // waits for it, and an item goes to a device once.
    const claimed = await unlessHeld(() => kind.claim(theirs));
    const items = theirs.filter((i) => claimed?.some((c) => c.id === i.itemId));
    const newest = items[0];
    if (!newest) return "skipped";
    return traces.startActiveSpan(
      "push.send",
      { attributes: { "dispand.push.subscription": newest.subscriptionId, "dispand.push.count": items.length } },
      async (span) => {
        let outcome = "sent";
        try {
          // The language the user chose in Settings, else the one that browser shows.
          const language = (newest.chosen ?? newest.language) as Language;
          const text = await kind.text(newest, language, items.length);
          const reader = { db: this.db, job: undefined, ownerId: to.ownerId };
          const waiting = (await waitingTotal(this.db, to.ownerId, to.workspaceId)) + (await failureItemsOf(reader, to.workspaceId));
          const payload: PushPayload = { text, count: items.length, itemId: newest.itemId, waiting, ...(kind.tag ? { tag: kind.tag } : {}) };
          const keys = JSON.parse(this.secrets.open(newest.keys, subscriptionKeysAad(newest.endpoint))) as PushSubscription["keys"];
          await (this.options.send ?? pushVia(globalThis.fetch))({ endpoint: newest.endpoint, keys }, JSON.stringify(payload), {
            vapidDetails: { subject: this.options.subject, ...vapid },
            urgency: "high",
          });
          // It went: a mark left by a write that fails stops counting by itself (`SENDING_MS`).
          await kind.went(items).catch((err: unknown) => logError("push.send not closed", err, { ref: newest.subscriptionId }));
        } catch (err) {
          if (err instanceof WebPushError && (err.statusCode === 404 || err.statusCode === 410)) {
            outcome = "gone";
            await this.db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, newest.subscriptionId));
          } else {
            outcome = "failed";
            // Held meanwhile, it is only in the Inbox.
            await unlessHeld(() => kind.giveBack(items));
            logError("push.send failed", err, { ref: newest.subscriptionId });
          }
          recordError(span, outcome);
        } finally {
          span.setAttribute("dispand.result", outcome);
          counts.counter("dispand.push.sent").add(1, { "dispand.result": outcome });
          span.end();
        }
        return outcome;
      },
    );
  }
}
