import { symmetricDecrypt } from "better-auth/crypto";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { InstallKind } from "../archive/format.ts";
import type { InstallModel } from "../archive/install.ts";
import { type Repair, unopened } from "../archive/repairs.ts";
import * as db from "../db/schema.ts";
import { subscriptionKeysAad, vapidAad } from "../push/keys.ts";
import { again, all, pagesOf, type Raw, recordsOf, rowsOf } from "./cursor.ts";
import type { Names } from "./names.ts";
import { present, signingUpAgain, type Source, within } from "./scope.ts";
import { capsOf, openedOr } from "./setup.ts";

// What the install holds for the workspace (`archive/install.ts`), what grows with its use a page at a time: only of the people in it now and of the AI apps connected to
// it. Someone who left keeps their name in what they made, never here: how they sign in, and their browsers, are theirs alone.

export async function numberInstall(at: Source, names: Names) {
  const { tx, authTx, workspaceId: w } = at;
  const read = async <T extends PgTable>(
    on: typeof tx,
    kind: InstallKind | null,
    table: T,
    where: SQL | undefined,
    ...order: (PgColumn | SQL)[]
  ): Promise<Raw<T>[]> => {
    const found = await all(rowsOf(on, table, { where, order }));
    if (kind) for (const row of found) names.add(kind, (row as unknown as { id: string }).id);
    return found;
  };
  const here = ((await tx.execute(present(at))) as unknown as { rows: { user_id: string }[] }).rows.map((r) => r.user_id);
  const { oauthClient, oauthClientResource, oauthResource, oauthRefreshToken, oauthAccessToken, oauthConsent } = db;

  // Someone else's who also belongs to another organization go as no sign-in at all: they sign up again, as anyone without one.
  const again = await signingUpAgain(at);
  const signing = here.filter((id) => !again.has(id));
  const accounts = await read(authTx, "accounts", db.account, among(db.account.userId, signing), db.account.createdAt, db.account.id);
  // Opened here, sealed again with the secret of the install it moves to: it goes with the password's account.
  const open = (data: string) => symmetricDecrypt({ key: at.authKey, data });
  const twoFactors = new Map(
    await Promise.all(
      (await all(rowsOf(authTx, db.twoFactor, { where: among(db.twoFactor.userId, signing), order: [db.twoFactor.userId] }))).map(
        async (t) => [t.userId, { secret: await open(t.secret), backupCodes: await open(t.backupCodes), verified: t.verified }] as const,
      ),
    ),
  );
  const organizations = await read(tx, "organizations", db.organizations, eq(db.organizations.id, at.organizationId), db.organizations.id);
  const enrollments = await read(
    tx,
    "enrollments",
    db.subscriptionEnrollments,
    eq(db.subscriptionEnrollments.workspaceId, w),
    ...[db.subscriptionEnrollments.createdAt, db.subscriptionEnrollments.id],
  );
  const limits = await read(tx, null, db.subscriptionLimits, eq(db.subscriptionLimits.workspaceId, w), db.subscriptionLimits.enrollmentId);
  const personalGrants = await read(tx, "personalGrants", db.personalGrants, eq(db.personalGrants.workspaceId, w), db.personalGrants.id);
  const { subscriptionPlanCaps } = db;
  const planCaps = await read(
    tx,
    null,
    subscriptionPlanCaps,
    and(eq(subscriptionPlanCaps.workspaceId, w), among(subscriptionPlanCaps.userId, here)),
    ...[subscriptionPlanCaps.userId, subscriptionPlanCaps.harness],
  );
  const connections = await read(
    tx,
    "connections",
    db.connectorGrants,
    eq(db.connectorGrants.workspaceId, w),
    db.connectorGrants.createdAt,
    db.connectorGrants.id,
  );
  const grants = connections.map((c) => c.id);
  const clients = await read(authTx, "clients", oauthClient, among(oauthClient.clientId, [...new Set(connections.map((c) => c.clientId))]), oauthClient.id);
  const apps = clients.map((c) => c.clientId);
  const clientResources = await read(authTx, "clientResources", oauthClientResource, among(oauthClientResource.clientId, apps), oauthClientResource.id);
  const resources = await read(
    authTx,
    "resources",
    oauthResource,
    among(oauthResource.identifier, [...new Set(clientResources.map((r) => r.resourceId))]),
    oauthResource.id,
  );
  // Of the apps read above alone: a token names its app.
  const issued = (table: typeof oauthRefreshToken | typeof oauthAccessToken) => and(among(table.referenceId, grants), among(table.clientId, apps));
  const tokens = { refresh: issued(oauthRefreshToken), access: issued(oauthAccessToken) };
  // Better Auth's tables may be on a login of their own: their ids go through here.
  for await (const page of pagesOf(authTx, oauthRefreshToken, { where: tokens.refresh, order: [oauthRefreshToken.id] }))
    for (const { id } of page) names.add("refreshTokens", id);
  const consents = and(among(oauthConsent.referenceId, grants), among(oauthConsent.clientId, apps));
  const { pushSubscriptions, pushKeys } = db;
  const leftOut: Repair[] = [];
  const subscriptions = (
    await all(rowsOf(tx, pushSubscriptions, { where: among(pushSubscriptions.ownerId, here), order: [pushSubscriptions.createdAt, pushSubscriptions.id] }))
  ).flatMap(({ keys, ...s }, i) => {
    const opened = openedOr(
      () => JSON.parse(at.secrets.open(keys, subscriptionKeysAad(s.endpoint))) as { p256dh: string; auth: string },
      () => leftOut.push(unopened("pushSubscriptions", { id: `pb${i + 1}`, name: null }, "keys")),
    );
    return opened ? [{ ...s, keys: opened }] : [];
  });
  for (const s of subscriptions) names.add("pushSubscriptions", s.id);
  const keys = (at.givesPushKeys && subscriptions.length ? await all(rowsOf(tx, pushKeys, { where: undefined, order: [pushKeys.id] })) : []).flatMap((k) => {
    const privateKey = openedOr(
      () => at.secrets.open(k.privateKey, vapidAad),
      () => leftOut.push(unopened("pushKeys", { id: "pk1", name: null }, "privateKey")),
    );
    return privateKey === undefined ? [] : [{ ...k, privateKey }];
  });
  const settings = await all(
    rowsOf(tx, db.notificationSettings, { where: among(db.notificationSettings.userId, here), order: [db.notificationSettings.userId] }),
  );
  const { emailSends, morningSummaries } = db;
  const summaries = await all(
    rowsOf(tx, morningSummaries, {
      where: and(eq(morningSummaries.workspaceId, w), among(morningSummaries.userId, here)),
      order: [morningSummaries.userId],
    }),
  );
  const sends = await all(rowsOf(tx, emailSends, { where: and(eq(emailSends.workspaceId, w), among(emailSends.userId, here)), order: [emailSends.userId] }));
  return {
    here,
    accounts: accounts.map((a) => ({ ...a, twoFactor: (a.providerId === "credential" && twoFactors.get(a.userId)) || null })),
    ...{ organizations, enrollments, limits, personalGrants, planCaps, connections, clients, clientResources, resources, tokens, consents },
    ...{ pushSubscriptions: subscriptions, pushKeys: keys, settings, summaries, sends, leftOut },
  };
}

/** Of a list of ids: read apart, as Better Auth's tables may be on a login of their own. */
const among = (column: PgColumn, ids: string[]) => (ids.length ? inArray(column, ids) : sql`false`);

const lastSummary = (s: Raw<typeof db.morningSummaries>) => ({ on: s.summarizedOn, from: s.summarizedFrom, at: s.summarizedAt });

export function installOf(at: Source, rows: Awaited<ReturnType<typeof numberInstall>>, names: Names): InstallModel {
  const { named, nameOrNull, its } = names;
  const { tx, authTx } = at;
  const person = (id: string) => named("people", id);
  const client = (clientId: string) => named("clients", rows.clients.find((c) => c.clientId === clientId)?.id ?? clientId);
  const json = (value: unknown) => (value === null || value === undefined ? null : JSON.stringify(value));
  const { limits } = rows;
  const issued = (t: Raw<typeof db.oauthRefreshToken> | Raw<typeof db.oauthAccessToken>) => ({
    ...{ clientId: client(t.clientId), connectionId: nameOrNull("connections", t.referenceId), inSession: t.sessionId !== null, code: t.authorizationCodeId },
    ...{ resources: t.resources, requestedUserInfoClaims: t.requestedUserInfoClaims, scopes: t.scopes, confirmation: json(t.confirmation) },
    ...{ expiresAt: t.expiresAt, createdAt: t.createdAt, revoked: t.revoked },
  });
  const {
    oauthRefreshToken,
    oauthAccessToken,
    oauthConsent,
    oauthClientAssertion,
    pushDeliveries,
    pushFailureDeliveries,
    notePushDeliveries,
    emailDeliveries,
    emailFailureDeliveries,
  } = db;
  const inside = within(at);
  /** What a delivery is about, by the column that names it: which kind, and those of the workspace. */
  const about = {
    questions: { kind: "questions" as const, ids: sql`(select id from ${db.questions} where ${inside.question})` },
    jobs: { kind: "jobs" as const, ids: sql`(select id from ${db.runs} where ${eq(db.runs.workspaceId, at.workspaceId)})` },
    notes: { kind: "notes" as const, ids: sql`(select id from ${db.notes} where ${inside.run(db.notes.runId)})` },
  };
  type About = (typeof about)[keyof typeof about];
  const devices = rows.pushSubscriptions.map((s) => s.id);
  /** What the browsers read above were told of that `column` names; the ids go on `from` those before them. */
  const told =
    <T extends typeof pushDeliveries | typeof pushFailureDeliveries | typeof notePushDeliveries>(table: T, column: PgColumn, { kind, ids }: About) =>
    (from: number) =>
      recordsOf(
        pagesOf(tx, table, {
          where: and(among(table.subscriptionId, devices), sql`${column} in ${ids}`),
          order: [column, table.subscriptionId],
          more: { about: sql<string>`${column}` },
        }),
        (d, n) => ({ id: `pd${from + n}`, aboutId: named(kind, d.about), subscriptionId: named("pushSubscriptions", d.subscriptionId), sentAt: d.sentAt }),
      );
  /** The same of what the people in the workspace were mailed. */
  const mailed =
    <T extends typeof emailDeliveries | typeof emailFailureDeliveries>(table: T, column: PgColumn, { kind, ids }: About) =>
    (from: number) =>
      recordsOf(
        pagesOf(tx, table, {
          where: and(among(table.userId, rows.here), sql`${column} in ${ids}`),
          order: [column, table.userId],
          more: { about: sql<string>`${column}` },
        }),
        (d, n) => ({ id: `ed${from + n}`, aboutId: named(kind, d.about), personId: person(d.userId), sentAt: d.sentAt }),
      );
  /** Those read whole above, few as the workspace's people and apps are. */
  const each = <R, T>(held: R[], to: (row: R, n: number) => T): AsyncIterable<T> =>
    again(() =>
      recordsOf(
        (async function* () {
          yield held;
        })(),
        to,
      ),
    );
  return {
    accounts: each(rows.accounts, (a) => ({
      ...{ id: named("accounts", a.id), personId: person(a.userId), providerId: a.providerId, accountId: a.accountId === a.userId ? null : a.accountId },
      // Never the tokens a provider gave: nothing reads them, and the next sign-in there gets new ones.
      ...{ password: a.password, scope: a.scope, createdAt: a.createdAt, updatedAt: a.updatedAt, twoFactor: a.twoFactor },
    })),
    organizations: each(rows.organizations, (o) => ({ ...o, id: named("organizations", o.id) })),
    // Whether one waits to be enrolled again is this install's: a load makes each wait anyway.
    enrollments: each(rows.enrollments, ({ connectAgain: _again, ...e }) => {
      const held = limits.find((l) => l.enrollmentId === e.id);
      const windows = held?.limits.windows.map((w) => ({ ...w, resetsAt: w.resetsAt ?? null, model: w.model ?? null, reportedAt: w.reportedAt ?? null })) ?? [];
      return {
        ...{
          ...e,
          id: named("enrollments", e.id),
          enrolledAs: e.enrolledAs ?? e.id,
          runnerId: named("runners", e.runnerId),
          personId: person(e.userId),
          createdAt: e.createdAt,
        },
        limits: held ? { windows, reached: held.limits.reached, reportedAt: held.reportedAt } : null,
      };
    }),
    personalGrants: each(rows.personalGrants, (g) => ({
      ...{ id: named("personalGrants", g.id), stepId: named("steps", g.stepRunId), runnerId: named("runners", g.runnerId) },
      ...{ enrollmentId: named("enrollments", g.enrollmentId), personId: person(g.actorId), expiresAt: g.expiresAt, createdAt: g.createdAt },
    })),
    planCaps: each(rows.planCaps, (c, n) => ({ ...c, id: `pc${n}`, personId: person(c.userId), caps: capsOf(c.caps) })),
    clients: each(rows.clients, ({ clientId, clientSecret, clientDiscoveryId, ...c }) => ({
      ...{ ...c, id: named("clients", c.id), identifier: clientId, secret: clientSecret, discoveryId: clientDiscoveryId, personId: its("people", c.userId) },
      ...{ createdAt: c.createdAt, updatedAt: c.updatedAt, metadata: json(c.metadata) },
    })),
    resources: each(rows.resources, (r) => ({
      ...{ ...r, id: named("resources", r.id), customClaims: json(r.customClaims), metadata: json(r.metadata) },
      ...{ createdAt: r.createdAt, updatedAt: r.updatedAt },
    })),
    clientResources: each(rows.clientResources, (r) => ({
      ...{ id: named("clientResources", r.id), clientId: client(r.clientId), metadata: json(r.metadata), createdAt: r.createdAt },
      resourceId: named("resources", rows.resources.find((of) => of.identifier === r.resourceId)!.id),
    })),
    connections: each(rows.connections, (c) => ({
      ...{ id: named("connections", c.id), personId: person(c.userId), clientId: client(c.clientId), label: c.label },
      ...{ createdAt: c.createdAt, endedAt: c.endedAt, endReason: c.endReason },
    })),
    refreshTokens: again(() =>
      recordsOf(pagesOf(authTx, oauthRefreshToken, { where: rows.tokens.refresh, order: [oauthRefreshToken.id] }), (t) => ({
        ...{ ...issued(t), id: named("refreshTokens", t.id), hash: t.token!, personId: person(t.userId) },
        ...{ rotatedAt: t.rotatedAt, rotationReplayExpiresAt: t.rotationReplayExpiresAt, authTime: t.authTime },
      })),
    ),
    accessTokens: again(() =>
      recordsOf(pagesOf(authTx, oauthAccessToken, { where: rows.tokens.access, order: [oauthAccessToken.id] }), (t, n) => ({
        ...{ ...issued(t), id: `at${n}`, hash: t.token, personId: its("people", t.userId) },
        refreshTokenId: its("refreshTokens", t.refreshId),
      })),
    ),
    consents: again(() =>
      recordsOf(pagesOf(authTx, oauthConsent, { where: rows.consents, order: [oauthConsent.id] }), (c, n) => ({
        ...{ ...c, id: `cn${n}`, clientId: client(c.clientId), personId: its("people", c.userId) },
        ...{ connectionId: nameOrNull("connections", c.referenceId), createdAt: c.createdAt, updatedAt: c.updatedAt },
      })),
    ),
    // An app's proof of itself names no app: those of the install still taken once, by their digests alone, where one is connected.
    assertions: again(() =>
      recordsOf(pagesOf(authTx, oauthClientAssertion, { where: rows.clients.length ? undefined : sql`false`, order: [oauthClientAssertion.id] }), (a, n) => ({
        id: `as${n}`,
        digest: a.id,
        expiresAt: a.expiresAt,
      })),
    ),
    pushKeys: each(rows.pushKeys, ({ publicKey, privateKey, createdAt }) => ({ id: "pk1", publicKey, privateKey, createdAt })),
    pushSubscriptions: each(rows.pushSubscriptions, (s) => ({
      ...{ ...s, id: named("pushSubscriptions", s.id), personId: person(s.ownerId), createdAt: s.createdAt },
    })),
    pushDeliveries: again(() =>
      parts(
        told(pushDeliveries, pushDeliveries.questionId, about.questions),
        told(pushFailureDeliveries, pushFailureDeliveries.runId, about.jobs),
        told(notePushDeliveries, notePushDeliveries.noteId, about.notes),
      ),
    ),
    notificationSettings: each(rows.settings, (s, n) => ({ ...s, id: `ns${n}`, personId: person(s.userId) })),
    summaries: each(rows.summaries, (s, n) => ({ id: `ms${n}`, personId: person(s.userId), ...lastSummary(s) })),
    emailSends: each(rows.sends, (s, n) => ({ id: `es${n}`, personId: person(s.userId), sentAt: s.sentAt })),
    emailDeliveries: again(() =>
      parts(mailed(emailDeliveries, emailDeliveries.questionId, about.questions), mailed(emailFailureDeliveries, emailFailureDeliveries.runId, about.jobs)),
    ),
  };
}

/** Several streams as one, each told how many came before it. */
async function* parts<T>(...streams: ((from: number) => AsyncIterable<T>)[]): AsyncGenerator<T> {
  let n = 0;
  for (const stream of streams)
    for await (const item of stream(n)) {
      n++;
      yield item;
    }
}
