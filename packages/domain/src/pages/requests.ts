import { accessible, type Caller } from "../access/check.ts";
import { call, ORPCError } from "@orpc/server";
import { type Answer, type QuestionPayload } from "@dispand/runner-protocol";
import { and, countDistinct, desc, eq, inArray, isNull, ne, type SQL, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { calledBy, recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { type PageCall, pageRequests, pageRequestStops, pages, pageVersions, questions, teamMembers, teams, user } from "../db/schema.ts";
import { hiddenTables, reachOf, tableCaller } from "../data/table-access.ts";
import { newId } from "../ids.ts";
import { message } from "../messages/index.ts";
import { check } from "../questions/answer.ts";
import type { Admitted, InitialContext } from "../rpc/context.ts";
import { validationKey } from "../rpc/context.ts";
import { roleIn } from "../workspace/authorize.ts";
import type { PageAct } from "./acts.ts";
import { ASKABLE, PAGE_POWERS, type Powers } from "./powers.ts";
import type { PageRead } from "./reads.ts";

// A page asks a person or a team it names to approve a change (`askApproval`): an Approval in their Inbox, with no run, hanging on
// its `page_requests` row; a team's, one in the Inbox of each of its people who could answer it then, the first answer settling all. On yes, Dispand makes the change as the approver, with their rights read then, in the transaction that
// records the answer; on no, the change the page gave for a no, if any. The page never gains a right, and its person neither.

/** The page's own words under the card, quoted: never a title, a button or a name. */
export const NOTE = 300;
/** Open requests one person may have on a page, and a page in all. */
export const OPEN_PER_PERSON = 10;
export const OPEN_PER_PAGE = 50;
/** Rows one request deletes at most: each is shown to its approver, as it stands then. */
export const DELETE_ROWS = 10;

/** What `askApproval` names. */
export type Asking = NonNullable<Powers["askApproval"]>;

const Asked = z.strictObject({ call: z.string().max(64), input: z.record(z.string(), z.unknown()) });

/** The tool an asked call is and the tables `changes` lets it touch; refused unless a change the power names gives it. */
async function askable(changes: Asking["changes"], asked: PageCall) {
  const power = ASKABLE.find((p) => (PAGE_POWERS[p].calls as readonly string[]).includes(asked.call));
  const scope = power && changes[power];
  // Loaded here: the tools are read from the router, which holds the page's procedures.
  const [{ PLATFORM_TOOLS, procedureOf }, { router }] = await Promise.all([import("../platform/tools.ts"), import("../rpc/router.ts")]);
  const tool = scope && PLATFORM_TOOLS.find((t) => t.name === asked.call);
  if (!tool || !scope) throw new ORPCError("FORBIDDEN", message("pages.requestNotAllowed"));
  // By the procedure's own input, as a page's own call is (`use.ts`).
  const parsed = procedureOf(router, tool.path)["~orpc"].inputSchema!.safeParse(asked.input);
  if (!parsed.success) {
    const { key, values } = validationKey(parsed.error.issues[0] as Parameters<typeof validationKey>[0]);
    throw new ORPCError("BAD_REQUEST", message(key, values));
  }
  const input = parsed.data as Record<string, unknown>;
  if (asked.call === "rows_delete" && new Set(input.ids as string[]).size > DELETE_ROWS)
    throw new ORPCError("BAD_REQUEST", message("pages.requestTooManyRows", { count: DELETE_ROWS }));
  return { tool, scope, input, procedure: procedureOf(router, tool.path) };
}

/** Whether `caller` may make `asked` on the tables `changes` names: the tables it touches are within them and theirs to open. */
async function reaches(db: Db | Tx, caller: Parameters<typeof reachOf>[1], workspaceId: string, changes: Asking["changes"], asked: PageCall) {
  const found = await askable(changes, asked);
  const touched = await found.tool.tables(db, workspaceId, found.input);
  const { within, known } = await reachOf(db, caller, found.scope, touched);
  return { ...found, touched, ok: within && known };
}

/** The pending requests of a page, of one person's if given: a team's counts once. */
const openOf = (db: Db | Tx, pageId: string, requesterId?: string) =>
  db
    .select({ n: countDistinct(pageRequests.id) })
    .from(questions)
    .innerJoin(pageRequests, eq(pageRequests.id, questions.pageRequestId))
    .where(and(eq(pageRequests.pageId, pageId), eq(questions.status, "pending"), requesterId ? eq(pageRequests.requesterId, requesterId) : undefined));

/** Why `userId` can't be asked by this page now, or null: they left (or read only), stopped its requests, or may make none of it. */
async function unaskable(
  tx: Tx,
  { workspaceId, pageId, changes }: { workspaceId: string; pageId: string; changes: Asking["changes"] },
  userId: string,
  asked: PageCall[],
) {
  if (!(await roleIn(tx, workspaceId, userId))) return "pages.requestReceiverGone" as const;
  // Read after the page's lock, which a stop takes too (`stopRequests`): a request never slips in once they stopped them.
  const [stopped] = await tx
    .select({ userId: pageRequestStops.userId })
    .from(pageRequestStops)
    .where(and(eq(pageRequestStops.pageId, pageId), eq(pageRequestStops.userId, userId)));
  if (stopped) return "pages.requestStopped" as const;
  // Never a change on a table they may not open: they could make none of it, and the request would name it to them.
  const theirs = { type: "user" as const, userId, workspaceId };
  for (const call of asked) if (!(await reaches(tx, theirs, workspaceId, changes, call)).ok) return "pages.requestReceiverCant" as const;
  return null;
}

/** Whether `to` names a team (`workspace/teams.ts`), not a person. */
const isTeam = (to: string) => to.startsWith("team_");

/**
 * Asks `to`, one of the people or teams the power names, to approve the change `yes` (and, on a no, to make `no`): each a call of
 * a change the power names, checked now as it would be made. A person must answer Approvals in the workspace now (never a read-only
 * person); a team, through those of its people who can be asked now, each of whom gets it, and none other.
 */
export const approvalsAsk: PageAct = {
  name: "approvals_ask",
  applies: "names",
  input: z.object({ to: z.string().max(64), yes: Asked, no: Asked.optional(), note: z.string().trim().max(NOTE).optional() }),
  act: async (context, input: { to: string; yes: PageCall; no?: PageCall; note?: string }, page) => {
    const asking = context.given as Asking;
    const { workspaceId } = context.access;
    if (!asking.to.includes(input.to)) throw new ORPCError("FORBIDDEN", message("pages.requestNotDeclared"));
    const caller = tableCaller(context);
    for (const asked of [input.yes, ...(input.no ? [input.no] : [])])
      if (!(await reaches(context.db, caller, workspaceId, asking.changes, asked)).ok) throw new ORPCError("FORBIDDEN", message("pages.requestNotAllowed"));
    const yes = await askable(asking.changes, input.yes);
    const no = input.no && (await askable(asking.changes, input.no));
    const requestId = newId("preq");
    const questionId = newId("q");
    await context.db.transaction(async (tx) => {
      // One request at a time per page, so the counts below hold until it is added; then the page held as any act holds it.
      await tx.select({ id: pages.id }).from(pages).where(eq(pages.id, page.id)).for("update");
      await page.hold(tx);
      // The limits first: a request past them reads no one.
      const [[mine], [all]] = await Promise.all([openOf(tx, page.id, context.actorId), openOf(tx, page.id)]);
      if ((mine?.n ?? 0) >= OPEN_PER_PERSON || (all?.n ?? 0) >= OPEN_PER_PAGE) throw new ORPCError("TOO_MANY_REQUESTS", message("pages.tooManyRequests"));
      const calls = [input.yes, ...(input.no ? [input.no] : [])];
      const onPage = { workspaceId, pageId: page.id, changes: asking.changes };
      let to: string[] = [input.to];
      let team: string | null = null;
      if (isTeam(input.to)) {
        // The team and its people held until the questions are in: a removal under way ends first and is read here, a later
        // one finds the questions made here and closes them (`leaveTeamRequests`).
        const [found] = await tx
          .select({ name: teams.name })
          .from(teams)
          .where(and(eq(teams.id, input.to), eq(teams.workspaceId, workspaceId), isNull(teams.builtin)))
          .for("share");
        if (!found) throw new ORPCError("BAD_REQUEST", message("pages.requestReceiverGone", { receiver: input.to }));
        team = found.name;
        const people = await tx.select({ userId: teamMembers.userId }).from(teamMembers).where(eq(teamMembers.teamId, input.to)).for("share");
        to = [];
        // shortcut: a few reads per person, one after another; batch them if teams grow past a few dozen people.
        for (const { userId } of people) if (!(await unaskable(tx, onPage, userId, calls))) to.push(userId);
        if (!to.length) throw new ORPCError("BAD_REQUEST", message("pages.requestTeamNobody", { team }));
      } else {
        const refused = await unaskable(tx, onPage, input.to, calls);
        const receiver = async () => (await tx.select({ name: user.name }).from(user).where(eq(user.id, input.to)))[0]?.name ?? input.to;
        if (refused) throw new ORPCError("BAD_REQUEST", message(refused, { receiver: await receiver() }));
      }
      await tx.insert(pageRequests).values({
        id: requestId,
        workspaceId,
        pageId: page.id,
        version: page.version,
        requesterId: context.actorId,
        teamId: team === null ? null : input.to,
        yes: { call: input.yes.call, input: yes.input },
        no: no ? { call: input.no!.call, input: no.input } : null,
        note: input.note || null,
      });
      // As an Approval of a tool's call reads, for whatever lists it: what the yes makes. Its card is written from the request.
      const payload: QuestionPayload = { kind: "permission", toolName: input.yes.call, input: yes.input as never, canAlwaysAllow: false };
      for (const [i, addresseeId] of to.entries())
        await tx.insert(questions).values({
          id: i === 0 ? questionId : newId("q"),
          addresseeId,
          pageRequestId: requestId,
          placement: "notifications",
          kind: "approval",
          payload,
          status: "pending",
        });
      await page.ok(tx, null, team === null ? { questionId, userId: input.to } : { questionId, teamName: team });
    });
    page.committed();
    context.engine.questionChanged(workspaceId);
    return { id: requestId };
  },
};

/** Withdraws a request its person made from this page that still waits. */
export const approvalsWithdraw: PageAct = {
  name: "approvals_withdraw",
  applies: "names",
  input: z.object({ id: z.string().max(64) }),
  act: async (context, { id }: { id: string }, page) => {
    await context.db.transaction(async (tx) => {
      await page.hold(tx);
      // The request first, as an answer takes it (`answerPageRequest`), then every question of it that waits: a team's are several.
      const [mine] = await tx
        .select({ id: pageRequests.id })
        .from(pageRequests)
        .where(and(eq(pageRequests.id, id), eq(pageRequests.pageId, page.id), eq(pageRequests.requesterId, context.actorId)))
        .for("update");
      const open = mine
        ? await tx
            .select({ id: questions.id })
            .from(questions)
            .where(and(eq(questions.pageRequestId, mine.id), eq(questions.status, "pending")))
            .orderBy(questions.id)
            .for("update")
        : [];
      if (!open.length) throw new ORPCError("NOT_FOUND", message("pages.requestNotFound"));
      await closeWithdrawn(
        tx,
        open.map((q) => q.id),
        { type: "user", userId: context.actorId },
      );
      await page.ok(tx, null, { questionId: open[0]!.id });
    });
    page.committed();
    context.engine.questionChanged(context.access.workspaceId);
    return { id };
  },
};

const closeWithdrawn = (tx: Tx, ids: string[], by: { type: "user"; userId: string } | { type: "nobody" }) =>
  tx
    .update(questions)
    .set({ status: "expired", answeredAt: new Date(), answeredBy: by })
    .where(and(inArray(questions.id, ids), eq(questions.status, "pending")));

/** How a request stands, as its person reads it on the page: `unanswerable` waits on nobody who may answer it now (they left, or read only). */
const REQUEST_STATES = ["waiting", "unanswerable", "approved", "declined", "withdrawn"] as const;

/**
 * The requests the person who has the page open made from it, newest first: whom each asks (a person or a team), how it stands and
 * when. Never another's.
 */
export const approvalsMine: PageRead = {
  name: "approvals_mine",
  input: z.object({}),
  output: z.array(
    z.object({
      id: z.string(),
      to: z.string(),
      toName: z.string().nullable(),
      state: z.enum(REQUEST_STATES),
      askedAt: z.date(),
      answeredAt: z.date().nullable(),
    }),
  ),
  read: async (context) => {
    const { workspaceId } = context.access;
    const waits = sql<boolean>`exists (select 1 from ${questions} where ${questions.pageRequestId} = ${pageRequests.id} and ${questions.status} = 'pending')`;
    const requests = await context.db
      .select({ id: pageRequests.id, teamId: pageRequests.teamId, teamName: teams.name, askedAt: pageRequests.createdAt })
      .from(pageRequests)
      .leftJoin(teams, eq(teams.id, pageRequests.teamId))
      .where(and(eq(pageRequests.pageId, context.pageId), eq(pageRequests.workspaceId, workspaceId), eq(pageRequests.requesterId, context.actorId)))
      // Every one that waits (10 at most), so the page can always withdraw it, then the latest done.
      .orderBy(desc(waits), desc(pageRequests.createdAt), desc(pageRequests.id))
      .limit(OPEN_PER_PERSON + OPEN_PER_PAGE);
    // Newest first, once every one that waits is in.
    requests.sort((a, b) => b.askedAt.getTime() - a.askedAt.getTime() || (a.id < b.id ? 1 : -1));
    const asked = requests.length
      ? await context.db
          .select({
            requestId: questions.pageRequestId,
            to: questions.addresseeId,
            toName: user.name,
            status: questions.status,
            answer: questions.answer,
            answeredAt: questions.answeredAt,
          })
          .from(questions)
          .leftJoin(user, eq(user.id, questions.addresseeId))
          .where(
            inArray(
              questions.pageRequestId,
              requests.map((r) => r.id),
            ),
          )
      : [];
    // Read now, as the answer is: whoever it waits on may have left or become read-only since, and the page then says so.
    const answers = new Map<string, boolean>();
    const answering = async (to: string | null) => {
      if (!to) return false;
      if (!answers.has(to)) answers.set(to, !!(await roleIn(context.db, workspaceId, to)));
      return answers.get(to)!;
    };
    const out = [];
    for (const { id, teamId, teamName, askedAt } of requests) {
      const own = asked.filter((q) => q.requestId === id);
      // A team's settles on its first answer, which every one of its questions then carries.
      const answered = own.find((q) => q.status === "answered");
      const pending = own.filter((q) => q.status === "pending");
      const anyAnswering = (await Promise.all(pending.map((q) => answering(q.to)))).some(Boolean);
      const permission = answered?.answer as Extract<Answer, { kind: "permission" }> | null | undefined;
      const state = answered
        ? permission?.kind === "permission" && permission.decision !== "deny"
          ? ("approved" as const)
          : ("declined" as const)
        : pending.length
          ? anyAnswering
            ? ("waiting" as const)
            : ("unanswerable" as const)
          : ("withdrawn" as const);
      const closedAt = own.map((q) => q.answeredAt).filter((at): at is Date => !!at);
      const one = own[0];
      out.push({
        id,
        to: teamId ?? one?.to ?? "",
        toName: teamId ? teamName : (one?.toName ?? null),
        state,
        askedAt,
        answeredAt: answered?.answeredAt ?? (pending.length || !closedAt.length ? null : new Date(Math.max(...closedAt.map((at) => at.getTime())))),
      });
    }
    return out;
  },
};

/** The tables a call asked of a page touches, by id; null when one of them can't be told (a row deleted since), or for a call no change gives. */
async function touchedBy(db: Db | Tx, workspaceId: string, asked: PageCall): Promise<string[] | null> {
  const { PLATFORM_TOOLS } = await import("../platform/tools.ts");
  const tool = ASKABLE.some((p) => (PAGE_POWERS[p].calls as readonly string[]).includes(asked.call)) && PLATFORM_TOOLS.find((t) => t.name === asked.call);
  const touched = tool ? await tool.tables(db, workspaceId, asked.input) : [];
  return touched.length > 0 && touched.every((id): id is string => !!id) ? touched : null;
}

/** Whether `caller` may not see what a request asks: a change on a table they may not open now, or one whose table can't be told (its row deleted). */
async function hiddenFrom(db: Db | Tx, caller: Parameters<typeof hiddenTables>[1], asked: PageCall[]): Promise<boolean> {
  // shortcut: a few reads per request; batch them if a person's Inbox ever holds many.
  const touched = await Promise.all(asked.map((call) => touchedBy(db, caller.workspaceId, call)));
  return (
    touched.some((ids) => ids === null) ||
    (
      await hiddenTables(
        db,
        caller,
        touched.flatMap((ids) => ids ?? []),
      )
    ).size > 0
  );
}

/** What a page the reader may not open is called in a record that outlives their check. */
export const PRIVATE_PAGE = "A restricted page";

/** The shared check's caller for a table caller: a Job by its run, an agent by its person, if any. */
const pageCaller = (db: Db | Tx, caller: Parameters<typeof hiddenTables>[1]): Caller =>
  caller.type === "user"
    ? { db, ownerId: caller.userId }
    : caller.type === "job"
      ? { db, ownerId: "", job: { runId: caller.runId } }
      : { db, ownerId: caller.personId ?? "" };

/**
 * What the Inbox shows `caller` of the requests `of` selects: who asked, from which page as it is named now, what and with which
 * note. Of one whose changes touch a table they may not open now, not the changes: only that they can't see them (`hidden`).
 * With `all`, every one that waits, then the `done` latest settled, and past those the latest of each page the caller stopped:
 * its card is the only place to take that page's requests again.
 */
export async function requestsFor(db: Db, caller: Parameters<typeof hiddenTables>[1], of: SQL | undefined, status: "pending" | "all", done: number) {
  const requester = alias(user, "requester");
  const select = (pending: boolean, page?: string) =>
    db
      .select({
        id: questions.id,
        status: questions.status,
        answer: questions.answer,
        askedAt: questions.createdAt,
        answeredAt: questions.answeredAt,
        requesterId: pageRequests.requesterId,
        requesterName: requester.name,
        pageId: pageRequests.pageId,
        // Named only while they may open it: one closed to them since is `PRIVATE_PAGE`.
        pageTitle: sql<string>`case when ${accessible("page", pageCaller(db, caller), "view")} then ${pages.title} else ${PRIVATE_PAGE} end`,
        // The team it asks the caller among, by its name now; and who settled it, when someone else of it did.
        teamName: teams.name,
        answeredByName: sql<
          string | null
        >`case when ${questions.answeredBy}->>'userId' <> ${questions.addresseeId} then (select ${user.name} from ${user} where ${user.id} = ${questions.answeredBy}->>'userId') end`,
        yes: pageRequests.yes,
        no: pageRequests.no,
        note: pageRequests.note,
        // Whether its addressee, the caller, stopped requests from its page: what the card offers to start again.
        stopped: sql<boolean>`exists (select 1 from ${pageRequestStops} where ${pageRequestStops.pageId} = ${pageRequests.pageId} and ${pageRequestStops.userId} = ${questions.addresseeId})`,
      })
      .from(questions)
      .innerJoin(pageRequests, eq(pageRequests.id, questions.pageRequestId))
      .innerJoin(pages, eq(pages.id, pageRequests.pageId))
      .leftJoin(teams, eq(teams.id, pageRequests.teamId))
      .leftJoin(requester, eq(requester.id, pageRequests.requesterId))
      .where(and(of, pending ? eq(questions.status, "pending") : ne(questions.status, "pending"), page ? eq(pageRequests.pageId, page) : undefined))
      .orderBy(desc(sql`coalesce(${questions.answeredAt}, ${questions.createdAt})`), desc(questions.id));
  const rows = [...(await select(true)), ...(status === "all" ? await select(false).limit(done) : [])];
  // A page they stopped keeps one card to take its requests again from, however far back: its latest, if the history above left it out.
  if (status === "all" && caller.type === "user") {
    const stoppedPages = new Set(rows.filter((r) => r.stopped).map((r) => r.pageId));
    const stoppedHere = await db
      .select({ pageId: pageRequestStops.pageId })
      .from(pageRequestStops)
      .where(and(eq(pageRequestStops.userId, caller.userId), eq(pageRequestStops.workspaceId, caller.workspaceId)));
    for (const { pageId } of stoppedHere) if (!stoppedPages.has(pageId)) rows.push(...(await select(false, pageId).limit(1)));
  }
  const out = [];
  for (const row of rows) {
    const hidden = await hiddenFrom(db, caller, [row.yes, ...(row.no ? [row.no] : [])]);
    // Whether a no changes anything is told even when hidden: never what, but that it can't be declined by who can't make it.
    const declineChanges = row.no !== null;
    out.push(hidden ? { ...row, yes: null, no: null, note: null, declineChanges, hidden: true as const } : { ...row, declineChanges, hidden: false as const });
  }
  return out;
}

/** The approver's context: their request's, its person read as the answer is. */
type Approver = InitialContext & Admitted;

/**
 * `answer` to a page's request, by its addressee: on yes the request's change, on no its change for a no if any, made as the
 * approver in the transaction that records the answer, only while the page is at the version that asked. A change they can't
 * make refuses the answer, and the request still waits. A team's is answered by one of its people still in it, and the answer
 * settles the question of each of the others. Throws an ORPCError for a refusal.
 */
export async function answerPageRequest(context: Approver, questionId: string, answer: Answer): Promise<void> {
  const { workspaceId } = context.access;
  // What the change tells the app's open views goes once it committed.
  const told: Parameters<Approver["dataEvents"]["publish"]>[0][] = [];
  const dataEvents: Approver["dataEvents"] = Object.assign(Object.create(context.dataEvents) as Approver["dataEvents"], {
    publish: (event: (typeof told)[number]) => void told.push(event),
  });
  await context.db.transaction(async (tx) => {
    const [request] = await tx
      .select({ request: pageRequests })
      .from(questions)
      .innerJoin(pageRequests, eq(pageRequests.id, questions.pageRequestId))
      .where(and(eq(questions.id, questionId), eq(questions.addresseeId, context.actorId), eq(pageRequests.workspaceId, workspaceId)))
      .then((found) => found.map((r) => r.request));
    if (!request) throw new ORPCError("NOT_FOUND", message("questions.notFound"));
    // The page held first, then the request (two of a team's people answering wait for each other, as a withdrawal waits), then
    // the question: the order a new version takes them in (`withdrawOpen`), so one waits for the other.
    const [held] = await tx.select({ id: pages.id }).from(pages).where(eq(pages.id, request.pageId)).for("share");
    await tx.select({ id: pageRequests.id }).from(pageRequests).where(eq(pageRequests.id, request.id)).for("update");
    const [q] = await tx
      .select()
      .from(questions)
      .where(and(eq(questions.id, questionId), eq(questions.addresseeId, context.actorId)))
      .for("update");
    if (!q) throw new ORPCError("NOT_FOUND", message("questions.notFound"));
    if (q.status !== "pending") throw new ORPCError("CONFLICT", message("questions.answer.notPending"));
    // Asked as one of a team: only while still in it, whatever leaving it left behind.
    if (request.teamId) {
      const [still] = await tx
        .select({ userId: teamMembers.userId })
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, request.teamId), eq(teamMembers.userId, context.actorId)));
      if (!still) throw new ORPCError("FORBIDDEN", message("pages.requestLeftTeam"));
    }
    const delivered = check(q.payload as QuestionPayload, answer);
    // Its version read in a statement of its own, after the lock: a new version that committed meanwhile is seen.
    const [now] = held
      ? await tx
          .select({ version: pageVersions.version, powers: pageVersions.powers })
          .from(pageVersions)
          .where(eq(pageVersions.pageId, request.pageId))
          .orderBy(desc(pageVersions.version))
          .limit(1)
      : [];
    if (!now?.powers.askApproval || now.version !== request.version) throw new ORPCError("CONFLICT", message("pages.requestPageChanged"));
    const made = delivered.kind === "permission" && delivered.decision === "deny" ? request.no : request.yes;
    // Never a change they can't see on the card (`requestsFor`): what they answer is what they read.
    if (made && (await hiddenFrom(tx, tableCaller(context), [request.yes, ...(request.no ? [request.no] : [])])))
      throw new ORPCError("FORBIDDEN", message("pages.requestApproverCant"));
    if (made)
      await makeAsApprover(
        { ...context, db: tx, dataEvents },
        { pageId: request.pageId, changes: now.powers.askApproval.changes, asked: made, questionId: q.id },
      );
    // Its own question, and a team's others that still wait: one answer, by this person, for all.
    await tx
      .update(questions)
      .set({ status: "answered", answer: delivered, answeredAt: new Date(), answeredBy: { type: "user", userId: context.actorId } })
      .where(and(eq(questions.pageRequestId, request.id), eq(questions.status, "pending")));
    await recordAudit(tx, {
      ...calledBy(context),
      action: "question.answered",
      resource: { type: "question", id: q.id },
      details: { questionKind: "approval", decision: delivered.kind === "permission" ? delivered.decision : "answered", answeredBy: "person" },
    });
  });
  for (const event of told) context.dataEvents.publish(event);
  context.engine.questionChanged(workspaceId);
}

/** Makes `asked` as the approver, through the app's own procedure and its checks, with its `page.used` row naming the request's question. */
async function makeAsApprover(
  context: Approver & { db: Tx },
  { pageId, changes, asked, questionId }: { pageId: string; changes: Asking["changes"]; asked: PageCall; questionId: string },
) {
  const tx = context.db;
  const found = await reaches(tx, tableCaller(context), context.access.workspaceId, changes, asked);
  if (!found.ok) throw new ORPCError("FORBIDDEN", message("pages.requestApproverCant"));
  const { changedBy } = await import("./use.ts");
  const auditCall = async (at: Tx, id?: string) =>
    recordAudit(at, {
      ...calledBy(context),
      action: "page.used",
      resource: { type: "page", id: pageId },
      result: "ok",
      details: { tool: found.tool.name, questionId, ...changedBy(found.tool, found.input, id, found.touched[0]) },
    });
  await call(found.procedure as never, found.input as never, {
    context: { ...context, db: tx, pageApprover: { by: context.actorId }, fromPage: pageId, pageTables: found.scope, auditCall } as never,
    path: found.tool.path.split("."),
  });
}

/**
 * Closes the requests of `pageId` that still wait, once a new version is the page (`reason`): what they asked may no longer be
 * what the page asks. Each leaves its `page.requestWithdrawn` row. Whether any did, to tell the Inbox once committed.
 */
export async function withdrawOpen(tx: Tx, workspaceId: string, pageId: string, actorId: string, reason: "new_version" | "stopped"): Promise<boolean> {
  const open = await tx
    .select({ id: questions.id })
    .from(questions)
    .innerJoin(pageRequests, eq(pageRequests.id, questions.pageRequestId))
    // A stop withdraws only what waits on the person who stopped them.
    .where(and(eq(pageRequests.pageId, pageId), eq(questions.status, "pending"), reason === "stopped" ? eq(questions.addresseeId, actorId) : undefined))
    .for("update", { of: questions });
  if (!open.length) return false;
  const ids = open.map((q) => q.id);
  await tx
    .update(questions)
    .set({ status: "expired", answeredAt: new Date(), answeredBy: { type: "nobody" } })
    .where(and(inArray(questions.id, ids), eq(questions.status, "pending")));
  for (const questionId of ids)
    await recordAudit(tx, {
      workspaceId,
      ownerId: actorId,
      actor: { type: "user", userId: actorId },
      action: "page.requestWithdrawn",
      resource: { type: "page", id: pageId },
      details: { questionId, reason },
    });
  return true;
}

/**
 * Closes what pages' requests to these teams wait on from these people (every one, without `userIds`), once they are out of it
 * (`workspace/teams.ts`), each with its `page.requestWithdrawn` row by `by`, as the change's own row names its maker: a request
 * asked of a team stays with its other people, and is answered by none who left.
 */
export async function leaveTeamRequests(
  tx: Tx,
  teamIds: SQLWrapper | string[],
  userIds: string[] | undefined,
  by: Pick<Parameters<typeof recordAudit>[1], "ownerId" | "actor" | "jobId">,
): Promise<void> {
  if (userIds && !userIds.length) return;
  // The requests first, in one order, as an answer and a withdrawal take each: never their questions locked crosswise.
  const asked = (
    await tx
      .select({ id: pageRequests.id })
      .from(pageRequests)
      .where(
        and(
          inArray(pageRequests.teamId, teamIds),
          sql`exists (select 1 from ${questions} where ${questions.pageRequestId} = ${pageRequests.id} and ${questions.status} = 'pending')`,
        ),
      )
      .orderBy(pageRequests.id)
      .for("update")
  ).map((r) => r.id);
  if (!asked.length) return;
  const closed = await tx
    .update(questions)
    .set({ status: "expired", answeredAt: new Date(), answeredBy: { type: "nobody" } })
    .where(and(eq(questions.status, "pending"), inArray(questions.pageRequestId, asked), userIds ? inArray(questions.addresseeId, userIds) : undefined))
    .returning({ id: questions.id, requestId: questions.pageRequestId });
  if (!closed.length) return;
  const of = await tx
    .select({ id: pageRequests.id, pageId: pageRequests.pageId, workspaceId: pageRequests.workspaceId })
    .from(pageRequests)
    .where(inArray(pageRequests.id, [...new Set(closed.map((q) => q.requestId!))]));
  for (const q of closed) {
    const request = of.find((r) => r.id === q.requestId)!;
    await recordAudit(tx, {
      ...by,
      workspaceId: request.workspaceId,
      action: "page.requestWithdrawn",
      resource: { type: "page", id: request.pageId },
      details: { questionId: q.id, reason: "left_team" },
    });
  }
}

/**
 * The addressee of a page's request takes no more requests from its page (`questions.stopPageRequests`): the ones waiting on
 * them are withdrawn, and asking them again is refused until they start them again (`resumeRequests`). Throws NOT_FOUND unless
 * the request was theirs, in this workspace. Takes the page's lock first, as asking does, so no request slips in meanwhile.
 */
export async function stopRequests(context: Approver, questionId: string): Promise<{ pageId: string }> {
  const { workspaceId } = context.access;
  const pageId = await context.db.transaction(async (tx) => {
    const [asked] = await tx
      .select({ pageId: pageRequests.pageId })
      .from(questions)
      .innerJoin(pageRequests, eq(pageRequests.id, questions.pageRequestId))
      .where(and(eq(questions.id, questionId), eq(questions.addresseeId, context.actorId), eq(pageRequests.workspaceId, workspaceId)));
    if (!asked) throw new ORPCError("NOT_FOUND", message("questions.notFound"));
    // Deleted since the request was read: gone with it.
    const [page] = await tx.select({ id: pages.id }).from(pages).where(eq(pages.id, asked.pageId)).for("update");
    if (!page) throw new ORPCError("NOT_FOUND", message("questions.notFound"));
    const made = await tx
      .insert(pageRequestStops)
      .values({ pageId: asked.pageId, userId: context.actorId, workspaceId })
      .onConflictDoNothing()
      .returning({ pageId: pageRequestStops.pageId });
    // Already stopped: nothing happens, and nothing is recorded as if it had.
    if (!made.length) return null;
    await withdrawOpen(tx, workspaceId, asked.pageId, context.actorId, "stopped");
    await recordAudit(tx, {
      workspaceId,
      ownerId: context.actorId,
      actor: { type: "user", userId: context.actorId },
      action: "page.requestsStopped",
      resource: { type: "page", id: asked.pageId },
      details: { questionId },
    });
    return asked.pageId;
  });
  if (!pageId) throw new ORPCError("CONFLICT", message("pages.requestAlreadyStopped"));
  context.engine.questionChanged(workspaceId);
  return { pageId };
}

/** Starts taking requests from a page again, after `stopRequests`. Nothing to start again is no error. */
export async function resumeRequests(context: Approver, pageId: string): Promise<void> {
  const { workspaceId } = context.access;
  const resumed = await context.db.transaction(async (tx) => {
    const gone = await tx
      .delete(pageRequestStops)
      .where(and(eq(pageRequestStops.pageId, pageId), eq(pageRequestStops.userId, context.actorId), eq(pageRequestStops.workspaceId, workspaceId)))
      .returning({ pageId: pageRequestStops.pageId });
    if (gone.length)
      await recordAudit(tx, {
        workspaceId,
        ownerId: context.actorId,
        actor: { type: "user", userId: context.actorId },
        action: "page.requestsResumed",
        resource: { type: "page", id: pageId },
        details: {},
      });
    return gone.length > 0;
  });
  // Their other open Inboxes drop the stopped card too.
  if (resumed) context.engine.questionChanged(workspaceId);
}
