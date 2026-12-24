import { and, desc, eq, exists, gt, gte, inArray, isNotNull, isNull, ne, not, or, sql } from "drizzle-orm";
import { alias, QueryBuilder } from "drizzle-orm/pg-core";
import { generateRequestDetails, type PushSubscription, type RequestOptions, WebPushError } from "web-push";
import type { Db } from "../db/client.ts";
import { agents, pushDeliveries, pushFailureDeliveries, pushSubscriptions, questions, runs, spending, user, workflows, workspaces } from "../db/schema.ts";
import { detached, eachScope, inScope, type Scope, SYSTEM } from "../db/scope.ts";
import { ANY_WORKSPACE, type Engine } from "../engine/engine.ts";
import { jobAgentNameSql } from "../jobs/agent-name.ts";
import { failureItemsOf, failureNeedsYou, sourceOf, unacknowledgedFailure } from "../jobs/failures.ts";
import { emailTargets, sendEmails } from "../notifications/email.ts";
import { claimSummary, dueDay, dueSummaries, type DueSummary, mailSummary, reachable, recordPeriod, returnClaim } from "../notifications/summary.ts";
import { type NoticeEmail, pushes } from "../notifications/settings.ts";
import { errorKind, logError } from "../log.ts";
import { type Language, rendered } from "../messages/index.ts";
import type { SecretBox } from "../secrets.ts";
import { awaySummary } from "../questions/away.ts";
import { waiting as waitingFor, waitingTotal } from "../questions/waiting.ts";
import { isFor, mayBeFor } from "../spending/items.ts";
import { asked, itemText, ofItem, toldKinds } from "./items.ts";
import { inSpan, meter, recordError, tracer } from "../telemetry/index.ts";
import { authorize } from "../workspace/authorize.ts";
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
export type PushPayload = { text: string; count: number; itemId: string; waiting: number };

/**
 * A morning summary's push: its kind and one fixed sentence, with no figure and no name. `itemId` is what a click opens, as
 * for an item: here the opaque id of the workspace whose summary it is.
 */
export type SummaryPayload = { kind: "summary"; text: string; itemId: string };

/**
 * How often the due morning summaries are looked for.
 * `shortcut: one that couldn't go is tried again as often, until its morning is over; back off per person if a push service complains.`
 */
export const SUMMARY_EVERY_MS = 60_000;
/** How many summaries are sent at once: a push service that hangs holds up only these. */
export const SUMMARIES_AT_ONCE = 5;

/** How long a push service has to answer, and the mailer for a morning summary. */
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
 * (`mayBeFor`), hasn't got. Read across workspaces under SYSTEM, so by ids and kinds only.
 */
const unsent = and(asked, isNull(pushDeliveries.questionId));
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
          eq(runs.status, "failed"),
          isNull(runs.failureAcknowledgedAt),
          gt(runs.finishedAt, pushSubscriptions.createdAt),
          isNull(pushFailureDeliveries.runId),
          pushes(pushSubscriptions.ownerId, "jobFailed"),
        ),
      );
    const seen = new Set(waitingFor.map((t) => `${t.workspaceId}\u0000${t.userId}`));
    return [...waitingFor, ...failedFor.filter((t) => !seen.has(`${t.workspaceId}\u0000${t.userId}`))];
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
/** What one push needs of each item it stands for, whichever kind. */
type Item = Pick<Failed, "organizationId" | "workspaceId" | "itemId" | "subscriptionId" | "ownerId" | "endpoint" | "keys" | "language" | "chosen">;
/** One kind of push: which of a device's items are still the recipient's (checked at use), what it says, and its sent-once record. */
type Kind<T extends Item> = {
  /** Run first, before the recipient's role is read: what moves on with no regard to them (an escalation). */
  settle?: (items: T[]) => Promise<T[]>;
  theirs: (items: T[], to: T) => Promise<T[]>;
  text: (newest: T, language: Language, count: number) => Promise<string>;
  record: (items: T[]) => Promise<unknown>;
};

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
 * subscription made before it was asked and not yet sent it. What was sent is a row
 * (`push_deliveries`), so a restart sends what waited, once: woken by `questionChanges`, and at start.
 */
export class PushSender {
  private timer: NodeJS.Timeout | undefined;
  private due = 0;
  /** Flushes in a row that left a device failed (the backoff). */
  private failures = 0;
  private running: Promise<void> = Promise.resolve();
  private summaries: NodeJS.Timeout | undefined;
  /** The sweep of the morning summaries under way, if any. */
  private summarizing: Promise<void> | undefined;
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
    this.summaries = setInterval(
      detached(() => void inScope(SYSTEM, () => this.summarize())),
      SUMMARY_EVERY_MS,
    );
    this.summaries.unref();
  }

  /** Sends the morning summaries due now, one sweep at a time: while one runs, no other starts, and its end is what this answers. */
  summarize(clock = () => new Date()): Promise<void> {
    this.summarizing ??= this.sendSummaries(clock)
      .catch((err: unknown) => logError("push.summaries failed", err))
      .finally(() => (this.summarizing = undefined));
    return this.summarizing;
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

  /** Sends what waits now, one flush at a time. */
  flush(): Promise<void> {
    this.running = this.running
      .then(() => this.sendWaiting())
      .catch((err: unknown) => {
        logError("push.flush failed", err);
        this.wake(retryDelay(++this.failures, this.options.retryMs));
      });
    return this.running;
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    clearTimeout(this.timer);
    clearInterval(this.summaries);
    await Promise.all([this.running, this.summarizing]);
  }

  private sendWaiting(): Promise<void> {
    return inSpan(traces, "push.flush", {}, errorKind, async (span) => {
      let items = 0;
      const outcomes: string[] = [];
      let retryIn: number | undefined;
      const { email } = this.options;
      // A scope both lists is worked once.
      const targets = async (db: Db) => {
        const all = [...(await pushTargets(db)), ...(email ? await emailTargets(db) : [])];
        return [...new Map(all.map((t) => [`${t.workspaceId}\u0000${t.userId}`, t])).values()];
      };
      // Per workspace and recipient (`eachScope`); once, as is, on a single-tenant database.
      await eachScope(this.db, targets, async () => {
        if (email) {
          const mailed = await sendEmails(this.db, email.send, email.appUrl, (item) => this.stillTheirs(item));
          if (mailed.failed) outcomes.push("failed");
          if (mailed.retryIn !== undefined) retryIn = Math.min(retryIn ?? mailed.retryIn, mailed.retryIn);
        }
        const waiting = await waitingItems(this.db);
        const failed = await failedItems(this.db);
        items += waiting.length + failed.length;
        if (waiting.length + failed.length === 0) return;
        // One push per device and workspace for what waits, and one for failures: each workspace's items go only once its access is checked.
        const vapid = await vapidKeys(this.db, this.secrets);
        outcomes.push(
          ...(await Promise.all([
            ...byDevice(waiting).map((group) => this.sendOne(group, vapid, this.waitingKind)),
            ...byDevice(failed).map((group) => this.sendOne(group, vapid, this.failedKind)),
          ])),
        );
      });
      span.setAttribute("dispand.push.items", items);
      // A person held back by the hour gets their e-mail once it is up.
      if (retryIn !== undefined) this.wake(retryIn);
      if (items === 0 && !outcomes.includes("failed")) {
        // Nothing waits: a streak of failures is over.
        this.failures = 0;
        return;
      }
      if (outcomes.includes("failed")) this.wake(retryDelay(++this.failures, this.options.retryMs));
      else this.failures = 0;
    });
  }

  private sendSummaries(clock: () => Date): Promise<void> {
    return inSpan(traces, "push.summaries", {}, errorKind, async (span) => {
      const due = await dueSummaries(this.db, clock());
      span.setAttribute("dispand.push.count", due.length);
      const queue = due.values();
      const work = async () => {
        for (const summary of queue) {
          const { organizationId, workspaceId, userId } = summary;
          // Its own scope for each, so several go at once whether or not the tenancy splits them.
          await eachScope(
            this.db,
            async () => [{ organizationId, workspaceId, userId }],
            () => this.summarizeOne(summary, clock),
          ).catch((err: unknown) => logError("push.summary failed", err));
        }
      };
      await Promise.all(Array.from({ length: SUMMARIES_AT_ONCE }, work));
    });
  }

  /** One person's summary in one workspace: claimed first, so it goes once a day; the claim is given back only when it surely didn't go, and one that reached them nowhere leaves its period to the next. */
  private async summarizeOne(read: DueSummary, clock: () => Date): Promise<void> {
    const { organizationId, workspaceId, userId } = read;
    if (!(await authorize(this.db, userId, organizationId, workspaceId))) return;
    // The time now, not when the sweep began: the sends before this one may have lasted past the cutoff.
    const now = clock();
    const today = dueDay(read, now);
    if (!today || this.stopping.signal.aborted) return;
    const due = { ...read, today };
    if (!(await claimSummary(this.db, due))) return;
    // Until something is sent, an error is a sure refusal.
    let outcomes: string[] = ["refused"];
    let recorded = false;
    // Where the last one ended, or one that never reached them starts; with neither, a day back.
    const since = due.summarizedAt ?? new Date(now.getTime() - 86_400_000);
    try {
      // Check at use, as the Inbox does: an escalation no longer theirs moves on first.
      const routed = await this.db
        .select({ itemId: questions.id })
        .from(questions)
        .where(and(waitingFor(this.db, userId, workspaceId), isNotNull(questions.route)));
      for (const { itemId } of routed) await this.stillTheirs({ itemId, ownerId: userId });
      const away = await awaySummary(this.db, { userId, workspaceId }, { since, now, timeZone: due.timeZone });
      if (away.movingOn.length + away.waiting.count + away.jobs.totals.jobs === 0) {
        // With none before it, the next one starts here, even if it goes days later.
        if (!due.summarizedAt) await recordPeriod(this.db, due, { from: null, at: now });
        outcomes = [];
        return;
      }
      // Before it goes: the page it opens reads it.
      await recordPeriod(this.db, due, { from: away.since, at: now });
      recorded = true;
      const { devices, mailTo } = await reachable(this.db, due);
      const { email } = this.options;
      const vapid = devices.length > 0 ? await vapidKeys(this.db, this.secrets) : undefined;
      outcomes = ["failed"];
      outcomes = await Promise.all([
        ...devices.map((device) =>
          this.deliver(device, 1, vapid!, async (): Promise<SummaryPayload> => {
            const text = rendered((device.chosen ?? device.language) as Language, "push.summary");
            return { kind: "summary", text, itemId: workspaceId };
          }),
        ),
        ...(email && mailTo ? [mailSummary(email.send, email.appUrl, workspaceId, mailTo, TIMEOUT_MS)] : []),
      ]);
    } catch (err) {
      logError("push.summary failed", err);
    } finally {
      // Reached on one of their devices or by e-mail is enough: trying again would tell them twice.
      if (!outcomes.includes("sent")) {
        // One that failed with no clear answer (a timeout) may have gone: the day stays taken.
        if (outcomes.includes("refused") && !outcomes.includes("failed")) await returnClaim(this.db, due, since);
        // The period before it again; with none, this one's start, where the next one begins.
        else if (recorded) await recordPeriod(this.db, due, { from: due.summarizedFrom, at: since });
      }
    }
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
    text: (newest, language, count) => itemText(this.db, newest, language, count),
    record: (items) =>
      this.db
        .insert(pushDeliveries)
        .values(items.map((i) => ({ questionId: i.itemId, subscriptionId: i.subscriptionId })))
        .onConflictDoNothing(),
  };

  /** A Job of theirs failed: one they may still read and acknowledge, named by its agent or workflow, never its error. */
  private readonly failedKind: Kind<Failed> = {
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
    text: async ({ agentName, workflowName }, language, count) => rendered(language, "push.failed", { agent: agentName ?? workflowName ?? "", count }),
    record: (items) =>
      this.db
        .insert(pushFailureDeliveries)
        .values(items.map((i) => ({ runId: i.itemId, subscriptionId: i.subscriptionId })))
        .onConflictDoUpdate({ target: [pushFailureDeliveries.runId, pushFailureDeliveries.subscriptionId], set: { sentAt: sql`now()` } }),
  };

  /** One push to one subscription for its waiting items (newest first): sent, gone (404 or 410: deleted), or failed (tried again). */
  private async sendOne<T extends Item>(group: T[], vapid: { publicKey: string; privateKey: string }, kind: Kind<T>): Promise<string> {
    const to = group[0]!;
    const settled = kind.settle ? await kind.settle(group) : group;
    // The recipient's role now, read on every flush, retries included: a person removed from the workspace gets nothing more,
    // nor one who manages it no more its notices.
    if (!(await authorize(this.db, to.ownerId, to.organizationId, to.workspaceId))) return "skipped";
    const items = await kind.theirs(settled, to);
    const newest = items[0];
    if (!newest) return "skipped";
    const outcome = await this.deliver(
      newest,
      items.length,
      vapid,
      async (): Promise<PushPayload> => {
        // The language the user chose in Settings, else the one that browser shows.
        const language = (newest.chosen ?? newest.language) as Language;
        const text = await kind.text(newest, language, items.length);
        const reader = { db: this.db, job: undefined, ownerId: to.ownerId };
        const waiting = (await waitingTotal(this.db, to.ownerId, to.workspaceId)) + (await failureItemsOf(reader, to.workspaceId));
        return { text, count: items.length, itemId: newest.itemId, waiting };
      },
      () => kind.record(items),
    );
    // Its item still waits: tried again either way.
    return outcome === "refused" ? "failed" : outcome;
  }

  /**
   * One payload to one device, then `record`: sent, gone (404 or 410: its subscription deleted), refused (another status) or
   * failed (no clear answer: it may have gone). Telemetry counts both of the last as failed.
   */
  private deliver(
    device: Pick<Item, "subscriptionId" | "endpoint" | "keys">,
    count: number,
    vapid: { publicKey: string; privateKey: string },
    payload: () => Promise<PushPayload | SummaryPayload>,
    record?: () => Promise<unknown>,
  ): Promise<string> {
    return traces.startActiveSpan(
      "push.send",
      { attributes: { "dispand.push.subscription": device.subscriptionId, "dispand.push.count": count } },
      async (span) => {
        let outcome = "sent";
        let refused = false;
        try {
          const body = JSON.stringify(await payload());
          const keys = JSON.parse(this.secrets.open(device.keys, subscriptionKeysAad(device.endpoint))) as PushSubscription["keys"];
          await (this.options.send ?? pushVia(globalThis.fetch))({ endpoint: device.endpoint, keys }, body, {
            vapidDetails: { subject: this.options.subject, ...vapid },
            urgency: "high",
          });
          await record?.();
        } catch (err) {
          if (err instanceof WebPushError && (err.statusCode === 404 || err.statusCode === 410)) {
            outcome = "gone";
            await this.db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, device.subscriptionId));
          } else {
            outcome = "failed";
            refused = err instanceof WebPushError && typeof err.statusCode === "number";
            logError("push.send failed", err, { ref: device.subscriptionId });
          }
          recordError(span, outcome);
        } finally {
          span.setAttribute("dispand.result", outcome);
          counts.counter("dispand.push.sent").add(1, { "dispand.result": outcome });
          span.end();
        }
        return refused ? "refused" : outcome;
      },
    );
  }
}
