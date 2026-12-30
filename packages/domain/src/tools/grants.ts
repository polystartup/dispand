import { and, eq, gt, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { eachScope, inScope, SYSTEM } from "../db/scope.ts";
import { tools, toolSignIns } from "../db/schema.ts";
import { workspaceScopes } from "../engine/discovery.ts";
import { logError } from "../log.ts";
import { SecretError, type SecretBox } from "../secrets.ts";
import { meter } from "../telemetry/index.ts";
import type { ToolConnector } from "./mcp.ts";
import type { OAuthState } from "./oauth-provider.ts";
import { enteredClient, grantColumn, grantOf, keyMark, NO_GRANT, openState } from "./oauth-store.ts";

// Which grant at its provider a sign-in's tokens are: its issuer and the outside account, as a digest keyed by the install's secret key
// (`oauth_grant`, `grantOf`). Revoking a token may end the whole grant (Google's revocation removes what the account granted to the
// project; RFC 7009 lets any server do so), so a sign-in that ends is revoked at its provider only when no other live sign-in, in any
// workspace of any organization, may be the same grant. Only whether one exists is read across organizations, under SYSTEM.

const revocations = meter("tools").counter("dispand.tool.revocations", {
  description: "Sign-ins ended with their person's access: revoked at their provider, or why not",
});
/** Rows read at a time by the start-up pass. */
const BATCH = 500;

/**
 * A sign-in a person's lost access ended: its sealed state as it was, read before it was erased, and the tool it was on, with the tool's
 * own sealed state, which holds the client a manager entered (`sealOwn` keeps it out of the person's). Held in memory only.
 */
export type EndedSignIn = {
  toolId: string;
  userId: string;
  sealed: string;
  tool: { url: string | null; catalogId: string | null; sealed: string | null };
};

/** Why an ended sign-in was, or wasn't, revoked at its provider. */
export type Revocation = "revoked" | "shared" | "unknown" | "no-endpoint" | "failed";

type GrantColumn = typeof tools.oauthGrant | typeof toolSignIns.oauthGrant;
/** Whether `column` starts with `prefix`, exactly: a digest may hold `_`, which `like` reads as any character. */
const startsWith = (column: GrantColumn, prefix: string) => sql`left(${column}, ${prefix.length}) = ${prefix}`;
/** A digest made under another key, which may be any grant. */
const otherKey = (column: GrantColumn, mark: string): SQL => and(ne(column, NO_GRANT), sql`not ${startsWith(column, `${mark}:`)}`)!;

/**
 * Whether another sign-in may hold `grant`: one with the same digest; one of its issuer whose account wasn't told, or was told in another
 * kind of id; one not read yet (null: `markOAuthGrants`), or one made under another key. Read under SYSTEM, and only whether one exists:
 * never which, nor whose.
 */
function mayShare(db: Db, secrets: SecretBox, grant: { column: string; issuer: string; kind: string }): Promise<boolean> {
  const mark = keyMark(secrets);
  const may = (column: GrantColumn) =>
    or(eq(column, grant.column), and(startsWith(column, grant.issuer), sql`not ${startsWith(column, grant.kind)}`), isNull(column), otherKey(column, mark));
  return inScope(SYSTEM, async () => {
    const own = await db
      .select({ one: sql`1` })
      .from(toolSignIns)
      .where(may(toolSignIns.oauthGrant))
      .limit(1);
    return (
      own.length > 0 ||
      (
        await db
          .select({ one: sql`1` })
          .from(tools)
          .where(may(tools.oauthGrant))
          .limit(1)
      ).length > 0
    );
  });
}

/** The ended sign-in's state, with the client the tool's manager entered, if any; undefined when no key opens it. */
function stateOf(secrets: SecretBox, ended: EndedSignIn): OAuthState | undefined {
  try {
    const state = openState(secrets, ended.toolId, ended.sealed, ended.userId);
    const entered = enteredClient(secrets, ended.toolId, ended.tool.sealed);
    return entered ? { ...state, entered } : state;
  } catch (error) {
    if (error instanceof SecretError) return undefined;
    throw error;
  }
}

/**
 * After the commit that ended them, revokes at their providers the sign-ins a person's lost access ended, where it can't end another live
 * one (`mayShare`); those of one grant once. The rest were erased here only. The tokens stay in memory; neither they nor the provider's
 * answer are logged.
 */
export async function revokeEnded(app: { db: Db; secrets: SecretBox; tools: ToolConnector }, ended: EndedSignIn[]): Promise<void> {
  // Each credential once: two of one account may still be two grants, at another project.
  const credentials = new Map<string, { ended: EndedSignIn; state: OAuthState; grant: { column: string; issuer: string; kind: string } }>();
  const count = (result: Revocation) => revocations.add(1, { "dispand.result": result });
  for (const signIn of ended) {
    const state = stateOf(app.secrets, signIn);
    const grant = state && grantOf(app.secrets, state);
    const tokens = grant && state.issuers[state.current!]!.tokens!;
    const token = tokens && (tokens.refresh_token ?? tokens.access_token);
    if (!state) count("unknown");
    else if (!grant || !token) count("no-endpoint");
    else if (!grant.kind) count("unknown");
    else if (credentials.has(token)) count("shared");
    else credentials.set(token, { ended: signIn, state, grant: { ...grant, kind: grant.kind } });
  }
  await Promise.all(
    [...credentials.values()].map(async ({ ended: signIn, state, grant }) => {
      try {
        if (await mayShare(app.db, app.secrets, grant)) count("shared");
        else count(app.tools.revoke ? await app.tools.revoke(signIn.tool, state) : "no-endpoint");
      } catch (err) {
        logError("sign-in revocation failed", err, { ref: signIn.toolId });
        count("failed");
      }
    }),
  );
}

/** The ended sign-ins `held` (as `endOwn` gives them), with the tool each was on, read in the transaction that ended them. */
export async function endedSignIns(tx: Tx, held: { toolId: string; userId: string; oauthSealed: string | null }[]): Promise<EndedSignIn[]> {
  const sealed = held.filter((h): h is typeof h & { oauthSealed: string } => h.oauthSealed !== null);
  if (!sealed.length) return [];
  const on = await tx
    .select({ id: tools.id, url: tools.url, catalogId: tools.catalogId, sealed: tools.oauthSealed })
    .from(tools)
    .where(
      inArray(
        tools.id,
        sealed.map((h) => h.toolId),
      ),
    );
  const byId = new Map(on.map(({ id, ...tool }) => [id, tool]));
  return sealed.flatMap((h) => {
    const tool = byId.get(h.toolId);
    return tool ? [{ toolId: h.toolId, userId: h.userId, sealed: h.oauthSealed, tool }] : [];
  });
}

/** A row the start-up pass reads: its sealed state, its tool, and whose it is for a person's own. */
type Pending = { id: string; toolId: string; userId?: string; sealed: string };

/**
 * At server start: every sign-in whose grant digest is missing, or made under another key, gets it from its sealed state. Until then it
 * keeps every sign-in from being revoked. A row is written only while it still holds the state read; one no key opens, or one its
 * workspace refuses (held), is left as it is, and the pass goes on. Per workspace (`eachScope`); once, as is, on a single-tenant database.
 */
export async function markOAuthGrants(db: Db, secrets: SecretBox): Promise<{ marked: number }> {
  let marked = 0;
  const mark = keyMark(secrets);
  const pending = (table: typeof tools | typeof toolSignIns) => or(isNull(table.oauthGrant), otherKey(table.oauthGrant, mark));
  const pass = async (read: (after: string) => Promise<Pending[]>, write: (row: Pending, grant: string) => Promise<unknown[]>) => {
    for (let after = ""; ;) {
      const rows = await read(after);
      for (const row of rows) {
        try {
          const grant = opened(secrets, row);
          if (grant !== undefined) marked += (await write(row, grant)).length;
        } catch (err) {
          logError("oauth grant not marked", err, { ref: row.id });
        }
      }
      if (rows.length < BATCH) return;
      after = rows.at(-1)!.id;
    }
  };
  await eachScope(db, workspaceScopes, async () => {
    try {
      // No sealed state, no tokens.
      await db
        .update(tools)
        .set({ oauthGrant: NO_GRANT })
        .where(and(pending(tools), isNull(tools.oauthSealed)));
      await db
        .update(toolSignIns)
        .set({ oauthGrant: NO_GRANT })
        .where(and(pending(toolSignIns), isNull(toolSignIns.oauthSealed)));
    } catch (err) {
      logError("oauth grants not marked", err);
    }
    await pass(
      (after) =>
        db
          .select({ id: tools.id, toolId: tools.id, sealed: sql<string>`${tools.oauthSealed}` })
          .from(tools)
          .where(and(pending(tools), isNotNull(tools.oauthSealed), gt(tools.id, after)))
          .orderBy(tools.id)
          .limit(BATCH),
      (row, grant) =>
        db
          .update(tools)
          .set({ oauthGrant: grant })
          .where(and(eq(tools.id, row.id), eq(tools.oauthSealed, row.sealed)))
          .returning({ id: tools.id }),
    );
    await pass(
      (after) =>
        db
          .select({ id: toolSignIns.id, toolId: toolSignIns.toolId, userId: toolSignIns.userId, sealed: sql<string>`${toolSignIns.oauthSealed}` })
          .from(toolSignIns)
          .where(and(pending(toolSignIns), isNotNull(toolSignIns.oauthSealed), gt(toolSignIns.id, after)))
          .orderBy(toolSignIns.id)
          .limit(BATCH),
      (row, grant) =>
        db
          .update(toolSignIns)
          .set({ oauthGrant: grant })
          .where(and(eq(toolSignIns.id, row.id), eq(toolSignIns.oauthSealed, row.sealed)))
          .returning({ id: toolSignIns.id }),
    );
  });
  return { marked };
}

/** A sealed state's grant digest, or undefined when no key opens it. */
function opened(secrets: SecretBox, row: Pending): string | undefined {
  try {
    return grantColumn(secrets, openState(secrets, row.toolId, row.sealed, row.userId));
  } catch (error) {
    if (error instanceof SecretError) return undefined;
    throw error;
  }
}
