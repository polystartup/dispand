import { and, eq, inArray, sql } from "drizzle-orm";
import { each } from "../archive/parts.ts";
import type { Db, Tx } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { newId } from "../ids.ts";
import { vapidAad } from "../push/keys.ts";
import type { AccountsOf, Person } from "./ground.ts";
import { Rows } from "./rows.ts";
import type { Loading } from "./write.ts";

// The people of an archive, as this install has them. Only one that holds no other workspace makes their accounts or members, and no account that is
// here already is ever changed: neither its password, its sign-in links, its second factor nor its profile (`docs/security/workspaces.md`).

/** How many addresses are looked for at once. */
const PAGE = 1000;
/** The accounts that have these addresses. `identities`: Better Auth's tables, which may be on a login of their own. */
export const accountsIn =
  (identities: Db | Tx): AccountsOf =>
  async (emails) => {
    const found = new Map<string, string>();
    for (let from = 0; from < emails.length; from += PAGE) {
      const page = emails.slice(from, from + PAGE);
      const rows = await identities
        .select({ id: schema.user.id, email: schema.user.email })
        .from(schema.user)
        .where(inArray(sql`lower(${schema.user.email})`, page));
      for (const { id, email } of rows) found.set(email.toLowerCase(), id);
    }
    return found;
  };

/** An archive's people whose accounts come with it, and their connected apps, in Better Auth's tables: `authTx`, the import's own transaction or another login's. */
export async function writeAccounts(
  authTx: Tx,
  { model, ground, into, keepsApps }: Omit<Loading, "tx">,
  textOf: (value: unknown) => Promise<string | null>,
  seal: (data: string) => Promise<string>,
): Promise<void> {
  const { map, people } = ground;
  const rows = new Rows(authTx);
  const made = (id: string) => people.get(id)?.is === "made";
  await each(model.people, async ({ id: was, name, email, description, emailVerified, image, language, lastHere, archived, createdAt, updatedAt }) => {
    if (!made(was)) return;
    await rows.add(schema.user, {
      ...{ id: map.of(was), name, email, description, emailVerified, image: await textOf(image), language, createdAt, updatedAt },
      ...{ lastWorkspaceId: lastHere ? into.workspaceId : null, archivedAt: archived?.at ?? null, archivedBy: archived?.here ? into.organizationId : null },
    });
  });
  const secondFactors: (typeof schema.twoFactor.$inferInsert)[] = [];
  await each(model.accounts, async ({ id, personId, accountId, twoFactor, ...a }) => {
    const userId = map.of(personId);
    if (!made(personId)) return;
    // A password's is the person's own id.
    await rows.add(schema.account, {
      ...(a as typeof a & Record<"accessToken" | "refreshToken" | "idToken", string | null>),
      id: map.of(id),
      userId,
      accountId: accountId ?? userId,
    });
    if (twoFactor) {
      const { secret, backupCodes, verified } = twoFactor;
      secondFactors.push({ id: newId("twoFactor"), userId, secret: await seal(secret), backupCodes: await seal(backupCodes), verified });
    }
  });
  await rows.flush();
  if (secondFactors.length > 0) {
    await authTx.insert(schema.twoFactor).values(secondFactors);
    // On as it was: once a code confirmed it.
    const on = secondFactors.filter((t) => t.verified).map((t) => t.userId);
    if (on.length > 0) await authTx.update(schema.user).set({ twoFactorEnabled: true }).where(inArray(schema.user.id, on));
  }
  if (!keepsApps) return;
  const json = async (value: unknown) => {
    const text = await textOf(value);
    return text === null ? null : (JSON.parse(text) as unknown);
  };
  const person = (id: string | null) => (id === null ? null : map.of(id));
  const named = new Map<string, string>();
  const again = { again: true };
  await each(model.clients, async ({ id, identifier, secret, discoveryId, personId, metadata, jwks, ...c }) => {
    named.set(id, identifier);
    await rows.add(
      schema.oauthClient,
      {
        ...c,
        id: map.of(id),
        clientId: identifier,
        clientSecret: secret,
        clientDiscoveryId: discoveryId,
        userId: person(personId),
        metadata: await json(metadata),
        jwks: await textOf(jwks),
      },
      again,
    );
  });
  const addresses = new Map<string, string>();
  await each(model.resources, async ({ id, customClaims, metadata, ...r }) => {
    addresses.set(id, r.identifier);
    await rows.add(schema.oauthResource, { ...r, id: map.of(id), customClaims: await json(customClaims), metadata: await json(metadata) }, again);
  });
  await rows.flush();
  await each(model.clientResources, async ({ id, metadata, createdAt, ...of }) => {
    const [clientId, resourceId] = [named.get(of.clientId)!, addresses.get(of.resourceId)!];
    const { oauthClientResource: link } = schema;
    // No key holds the pair to one row: an app that is here already may have it.
    const same = and(eq(link.clientId, clientId), eq(link.resourceId, resourceId));
    if ((await authTx.select({ id: link.id }).from(link).where(same).limit(1)).length > 0) return;
    await rows.add(link, { id: map.of(id), clientId, resourceId, metadata: await json(metadata), createdAt });
  });
  await rows.flush();
  type Issued = Pick<typeof schema.oauthRefreshToken.$inferInsert, "clientId">;
  const issued = async <T extends { clientId: string; connectionId: string | null; code: string | null; confirmation: unknown }>({
    clientId,
    connectionId,
    code,
    confirmation,
    ...t
  }: T) => ({
    ...t,
    ...({ clientId: named.get(clientId)! } satisfies Issued),
    ...{
      referenceId: connectionId && map.named(connectionId),
      authorizationCodeId: code,
      confirmation: await json(confirmation),
    },
  });
  // A token the install holds already, of the workspace this one takes the place of, is this connection's from now on.
  const takes = async (table: typeof schema.oauthRefreshToken | typeof schema.oauthAccessToken, hash: string | null) => {
    if (hash) await authTx.delete(table).where(eq(table.token, hash));
  };
  await each(model.refreshTokens, async ({ id, hash, personId, inSession: _inSession, ...t }) => {
    await takes(schema.oauthRefreshToken, hash);
    await rows.add(schema.oauthRefreshToken, { ...(await issued(t)), id: map.of(id), token: hash, userId: map.of(personId) });
  });
  await rows.flush();
  await each(model.accessTokens, async ({ hash, personId, inSession, refreshTokenId, ...t }) => {
    // It died with its browser's session: its app asks for another.
    if (inSession) return;
    await takes(schema.oauthAccessToken, hash);
    await rows.add(schema.oauthAccessToken, {
      ...(await issued(t)),
      id: newId("access"),
      token: hash,
      userId: person(personId),
      refreshId: refreshTokenId && map.of(refreshTokenId),
    });
  });
  await each(model.consents, async ({ id, clientId, personId, connectionId, ...c }) => {
    const { referenceId } = await issued({ clientId, connectionId, code: null, confirmation: null });
    await rows.add(schema.oauthConsent, { ...c, id: map.of(id), clientId: named.get(clientId)!, userId: person(personId), referenceId });
  });
  await each(model.assertions, ({ digest, expiresAt }) => rows.add(schema.oauthClientAssertion, { id: digest, expiresAt }, again));
  await rows.flush();
}

/**
 * Takes back what `writeAccounts` committed on a login of its own, once the import failed after it.
 * shortcut: not the tokens it took over from the workspace being replaced, whose apps connect again; keep them if such installs move often.
 */
export async function removeAccounts(identities: Db, { model, ground, keepsApps }: Pick<Loading, "model" | "ground" | "keepsApps">): Promise<void> {
  const ids = [...ground.people.values()].flatMap((p) => (p.is === "made" ? [p.userId] : []));
  await identities.transaction(async (tx) => {
    // Their sign-ins, tokens and consents go with them.
    for (let from = 0; from < ids.length; from += PAGE) await tx.delete(schema.user).where(inArray(schema.user.id, ids.slice(from, from + PAGE)));
    const grants: string[] = [];
    if (keepsApps) await each(model.connections, (c) => void grants.push(ground.map.of(c.id)));
    for (const table of [schema.oauthAccessToken, schema.oauthRefreshToken, schema.oauthConsent])
      if (grants.length > 0) await tx.delete(table).where(inArray(table.referenceId, grants));
    await each(model.clients, async (c) => void (await tx.delete(schema.oauthClient).where(eq(schema.oauthClient.id, ground.map.of(c.id)))));
  });
}

/** Whether a person of the archive is in the workspace: in it as it was written, and neither gone nor deleted there. */
export const isIn = (p: Person): p is Person & { role: NonNullable<Person["role"]> } => p.role !== null && p.archived === null;

/** Who is in the workspace, and in its organization: whoever loads it, and everyone where the accounts come with it. Anyone else is invited. */
export async function writeMembers(tx: Tx, { ground, into }: Pick<Loading, "ground" | "into">): Promise<void> {
  const { workspaceId, organizationId } = into;
  const rows = new Rows(tx);
  for (const p of ground.people.values()) {
    if (p.is === "absent" || p.archived !== null) continue;
    // The organization keeps its one owner, who loads this.
    if (p.role !== null || p.organizationRole !== null)
      await rows.add(schema.organizationMembers, { organizationId, userId: p.userId, role: "member" }, { again: true });
    if (p.role !== null) await rows.add(schema.workspaceMembers, { workspaceId, userId: p.userId, role: p.role }, { again: true });
  }
  await rows.flush();
}

/** Makes the archive's key pair the install's. Browsers that subscribed with the one it had answer to it no more: they go, each by its label. */
export async function takePushKeys(tx: Tx, { model, secrets }: Pick<Loading, "model" | "secrets">): Promise<string[]> {
  let lost: string[] = [];
  await each(model.pushKeys, async ({ publicKey, privateKey, createdAt }) => {
    const [had] = await tx.select({ id: schema.pushKeys.id, publicKey: schema.pushKeys.publicKey }).from(schema.pushKeys);
    if (had?.publicKey === publicKey) return;
    if (had) {
      lost = (await tx.delete(schema.pushSubscriptions).returning({ label: schema.pushSubscriptions.label })).map((s) => s.label);
      await tx.delete(schema.pushKeys);
    }
    await tx.insert(schema.pushKeys).values({ id: "vapid", publicKey, privateKey: secrets.seal(privateKey, vapidAad), createdAt: new Date(createdAt) });
  });
  return lost;
}
