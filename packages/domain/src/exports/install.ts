import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { InstallKind } from "../archive/format.ts";
import type { InstallModel, InstallRecord } from "../archive/install.ts";
import * as db from "../db/schema.ts";
import { subscriptionKeysAad, vapidAad } from "../push/keys.ts";
import { all, type Raw, rowsOf } from "./cursor.ts";
import type { Names } from "./names.ts";
import { present, type Source } from "./scope.ts";

// What the install holds for the workspace (`archive/install.ts`): only of the people in it now and of the AI apps connected to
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
  /** Of a list of ids: read apart, as Better Auth's tables may be on a login of their own. */
  const among = (column: PgColumn, ids: string[]) => (ids.length ? inArray(column, ids) : sql`false`);
  const here = ((await tx.execute(present(at))) as unknown as { rows: { user_id: string }[] }).rows.map((r) => r.user_id);
  const { oauthClient, oauthClientResource, oauthResource, oauthRefreshToken, oauthAccessToken, oauthConsent, oauthClientAssertion } = db;

  const accounts = await read(authTx, "accounts", db.account, among(db.account.userId, here), db.account.createdAt, db.account.id);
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
  const refreshTokens = await read(authTx, "refreshTokens", oauthRefreshToken, issued(oauthRefreshToken), oauthRefreshToken.id);
  const accessTokens = await read(authTx, "accessTokens", oauthAccessToken, issued(oauthAccessToken), oauthAccessToken.id);
  const consents = await read(
    authTx,
    "consents",
    oauthConsent,
    and(among(oauthConsent.referenceId, grants), among(oauthConsent.clientId, apps)),
    oauthConsent.id,
  );
  // An app's proof of itself names no app: those of the install still taken once, by their digests alone, where one is connected.
  const assertions = clients.length ? await read(authTx, "assertions", oauthClientAssertion, undefined, oauthClientAssertion.id) : [];
  const { pushSubscriptions, pushDeliveries, pushKeys } = db;
  const subscriptions = await read(
    tx,
    "pushSubscriptions",
    pushSubscriptions,
    among(pushSubscriptions.ownerId, here),
    pushSubscriptions.createdAt,
    pushSubscriptions.id,
  );
  const keys = subscriptions.length ? await read(tx, "pushKeys", pushKeys, undefined, pushKeys.id) : [];
  const devices = subscriptions.map((s) => s.id);
  const {
    pushFailureDeliveries: pushedFailures,
    notePushDeliveries: pushedNotes,
    notificationSettings,
    emailSends,
    emailDeliveries,
    emailFailureDeliveries,
  } = db;
  /** What a browser, or a person by e-mail, was told of that is the workspace's, by what each is about. */
  const about = <R>(rows: R[], kind: "questions" | "jobs" | "notes", of: (row: R) => string) =>
    rows.filter((row) => names.has(kind, of(row))).map((row) => ({ ...row, aboutId: names.named(kind, of(row)) }));
  const pushes = [
    ...about(
      await read(tx, null, pushDeliveries, among(pushDeliveries.subscriptionId, devices), pushDeliveries.questionId, pushDeliveries.subscriptionId),
      "questions",
      (d) => d.questionId,
    ),
    ...about(
      await read(tx, null, pushedFailures, among(pushedFailures.subscriptionId, devices), pushedFailures.runId, pushedFailures.subscriptionId),
      "jobs",
      (d) => d.runId,
    ),
    ...about(
      await read(tx, null, pushedNotes, among(pushedNotes.subscriptionId, devices), pushedNotes.noteId, pushedNotes.subscriptionId),
      "notes",
      (d) => d.noteId,
    ),
  ];
  const mails = [
    ...about(
      await read(tx, null, emailDeliveries, among(emailDeliveries.userId, here), emailDeliveries.questionId, emailDeliveries.userId),
      "questions",
      (d) => d.questionId,
    ),
    ...about(
      await read(tx, null, emailFailureDeliveries, among(emailFailureDeliveries.userId, here), emailFailureDeliveries.runId, emailFailureDeliveries.userId),
      "jobs",
      (d) => d.runId,
    ),
  ];
  const settings = await read(tx, null, notificationSettings, among(notificationSettings.userId, here), notificationSettings.userId);
  const sends = await read(tx, null, emailSends, and(eq(emailSends.workspaceId, w), among(emailSends.userId, here)), emailSends.userId);
  return {
    ...{ accounts, organizations, enrollments, limits, personalGrants, connections, clients, clientResources, resources, refreshTokens, accessTokens },
    ...{ consents, assertions, pushSubscriptions: subscriptions, pushKeys: keys, pushes, mails, settings, sends },
  };
}

export function installOf(at: Source, rows: Awaited<ReturnType<typeof numberInstall>>, { named, nameOrNull, its }: Names): InstallModel {
  const person = (id: string) => named("people", id);
  const client = (clientId: string) => named("clients", rows.clients.find((c) => c.clientId === clientId)?.id ?? clientId);
  const json = (value: unknown) => (value === null || value === undefined ? null : JSON.stringify(value));
  const { limits } = rows;
  const issued = (t: (typeof rows.refreshTokens)[number] | (typeof rows.accessTokens)[number]) => ({
    ...{ clientId: client(t.clientId), connectionId: nameOrNull("connections", t.referenceId), inSession: t.sessionId !== null, code: t.authorizationCodeId },
    ...{ resources: t.resources, requestedUserInfoClaims: t.requestedUserInfoClaims, scopes: t.scopes, confirmation: json(t.confirmation) },
    ...{ expiresAt: t.expiresAt, createdAt: t.createdAt, revoked: t.revoked },
  });
  const model: { [K in InstallKind]: InstallRecord<K>[] } = {
    accounts: rows.accounts.map((a) => ({
      ...{ id: named("accounts", a.id), personId: person(a.userId), providerId: a.providerId, accountId: a.accountId === a.userId ? null : a.accountId },
      // Never the tokens a provider gave: the next sign-in there gets new ones.
      ...{ password: a.password, scope: a.scope, createdAt: a.createdAt, updatedAt: a.updatedAt },
    })),
    organizations: rows.organizations.map((o) => ({ ...o, id: named("organizations", o.id) })),
    enrollments: rows.enrollments.map((e) => {
      const held = limits.find((l) => l.enrollmentId === e.id);
      const windows = held?.limits.windows.map((w) => ({ ...w, resetsAt: w.resetsAt ?? null, model: w.model ?? null })) ?? [];
      return {
        ...{
          ...e,
          id: named("enrollments", e.id),
          enrolledAs: e.id,
          runnerId: named("runners", e.runnerId),
          personId: person(e.userId),
          createdAt: e.createdAt,
        },
        limits: held ? { windows, reached: held.limits.reached, reportedAt: held.reportedAt } : null,
      };
    }),
    personalGrants: rows.personalGrants.map((g) => ({
      ...{ id: named("personalGrants", g.id), stepId: named("steps", g.stepRunId), runnerId: named("runners", g.runnerId) },
      ...{ enrollmentId: named("enrollments", g.enrollmentId), personId: person(g.actorId), expiresAt: g.expiresAt, createdAt: g.createdAt },
    })),
    clients: rows.clients.map(({ clientId, clientSecret, clientDiscoveryId, ...c }) => ({
      ...{ ...c, id: named("clients", c.id), identifier: clientId, secret: clientSecret, discoveryId: clientDiscoveryId, personId: its("people", c.userId) },
      ...{ createdAt: c.createdAt, updatedAt: c.updatedAt, metadata: json(c.metadata) },
    })),
    resources: rows.resources.map((r) => ({
      ...{ ...r, id: named("resources", r.id), customClaims: json(r.customClaims), metadata: json(r.metadata) },
      ...{ createdAt: r.createdAt, updatedAt: r.updatedAt },
    })),
    clientResources: rows.clientResources.map((r) => ({
      ...{ id: named("clientResources", r.id), clientId: client(r.clientId), metadata: json(r.metadata), createdAt: r.createdAt },
      resourceId: named("resources", rows.resources.find((of) => of.identifier === r.resourceId)!.id),
    })),
    connections: rows.connections.map((c) => ({
      ...{ id: named("connections", c.id), personId: person(c.userId), clientId: client(c.clientId), label: c.label },
      ...{ createdAt: c.createdAt, endedAt: c.endedAt, endReason: c.endReason },
    })),
    refreshTokens: rows.refreshTokens.map((t) => ({
      ...{ ...issued(t), id: named("refreshTokens", t.id), hash: t.token!, personId: person(t.userId) },
      ...{ rotatedAt: t.rotatedAt, rotationReplayExpiresAt: t.rotationReplayExpiresAt, authTime: t.authTime },
    })),
    accessTokens: rows.accessTokens.map((t) => ({
      ...{ ...issued(t), id: named("accessTokens", t.id), hash: t.token, personId: its("people", t.userId) },
      refreshTokenId: its("refreshTokens", t.refreshId),
    })),
    consents: rows.consents.map((c) => ({
      ...{ ...c, id: named("consents", c.id), clientId: client(c.clientId), personId: its("people", c.userId) },
      ...{ connectionId: nameOrNull("connections", c.referenceId), createdAt: c.createdAt, updatedAt: c.updatedAt },
    })),
    assertions: rows.assertions.map((a) => ({ id: named("assertions", a.id), digest: a.id, expiresAt: a.expiresAt })),
    pushKeys: rows.pushKeys.map((k) => ({
      ...{ id: named("pushKeys", k.id), publicKey: k.publicKey, privateKey: at.secrets.open(k.privateKey, vapidAad), createdAt: k.createdAt },
    })),
    pushSubscriptions: rows.pushSubscriptions.map((s) => ({
      ...{ ...s, id: named("pushSubscriptions", s.id), personId: person(s.ownerId), createdAt: s.createdAt },
      keys: JSON.parse(at.secrets.open(s.keys, subscriptionKeysAad(s.endpoint))) as { p256dh: string; auth: string },
    })),
    pushDeliveries: rows.pushes.map((d, i) => ({
      ...{ id: `pd${i + 1}`, aboutId: d.aboutId, subscriptionId: named("pushSubscriptions", d.subscriptionId), sentAt: d.sentAt },
    })),
    notificationSettings: rows.settings.map((s, i) => ({ ...s, id: `ns${i + 1}`, personId: person(s.userId) })),
    emailSends: rows.sends.map((s, i) => ({ id: `es${i + 1}`, personId: person(s.userId), sentAt: s.sentAt })),
    emailDeliveries: rows.mails.map((d, i) => ({ id: `ed${i + 1}`, aboutId: d.aboutId, personId: person(d.userId), sentAt: d.sentAt })),
  };
  return Object.fromEntries(
    Object.entries(model).map(([kind, records]) => [kind, { [Symbol.asyncIterator]: () => each(records as unknown[]) }]),
  ) as unknown as InstallModel;
}

async function* each<T>(records: T[]) {
  yield* records;
}
