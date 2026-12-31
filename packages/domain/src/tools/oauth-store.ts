import { createHash, randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { and, eq, inArray, isNull, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { tools as toolsTable, toolSignInAgents, toolSignIns } from "../db/schema.ts";
import { lockSignInAgents } from "../engine/step-rows.ts";
import { newId } from "../ids.ts";
import { secretAad, type SecretBox, SecretError } from "../secrets.ts";
import { emitLog, meter, recordError, tracer } from "../telemetry/index.ts";
import { closeCall, openCall } from "../workspace/open-calls.ts";
import { endAskedApart } from "./ask-later.ts";
import { ToolError } from "./errors.ts";
import type { OAuthState, OAuthStore } from "./oauth-provider.ts";

/** Where a tool's OAuth state is sealed; with `userId`, that person's own on it (`tool_sign_ins`), which opens from no one else's row. */
export const oauthAad = (toolId: string, userId?: string) => (userId === undefined ? secretAad("tools", toolId, "oauth") : ownAad(ownKey(toolId, userId)));
/** The key of a person's own sign-in on the tool: its refreshes run one at a time. */
export const ownKey = (toolId: string, userId: string) => `${toolId}:${userId}`;
/** `oauthAad` of a person's sign-in, from its key (`ownKey`). */
export const ownAad = (key: string) => secretAad("tool_sign_ins", key, "oauth");

/** What the callback finds a flow by: the `state` itself is only in the seal. */
export const stateHash = (state: string) => createHash("sha256").update(state).digest("base64url");

export const emptyState = (): OAuthState => ({ issuers: {} });

/** The tool's sign-in was just made, or just ended: what is under way for the last one ends with it (`oauthStore`), a flow not finished included. */
export function newSignIn(state: OAuthState): void {
  state.signIn = randomUUID();
  delete state.pending;
  delete state.renewed;
}

/** Which sign-in the state holds: one made before they had ids goes by its issuer; null before the first. */
const signInIn = (state: OAuthState) => state.signIn ?? state.current ?? null;

export function openState(secrets: SecretBox, toolId: string, sealed: string | null, userId?: string): OAuthState {
  return sealed === null ? emptyState() : (JSON.parse(secrets.open(sealed, oauthAad(toolId, userId))) as OAuthState);
}

/** A sign-in no key opens: nothing is sent with it, and one can't be told from another. */
export const UNOPENED = "unopened";

/** Which sign-in a tool's sealed state holds, its tokens refreshed or not; with `userId`, that person's own on it. */
export function signInMark(secrets: SecretBox, toolId: string, sealed: string | null, userId?: string): string | null {
  try {
    return signInIn(openState(secrets, toolId, sealed, userId));
  } catch (error) {
    if (error instanceof SecretError) return UNOPENED;
    throw error;
  }
}

/** A sign-in with no tokens to share, or one that ended. */
export const NO_GRANT = "none";

/** Which key the digests are made with: one made under another key may be any grant. */
export const keyMark = (secrets: SecretBox) => secrets.mac("oauth grant key", "").slice(0, 8);

/** How a sign-in's account was told: an ID token's issuer and subject, an address, or another id its provider gave; ids of two kinds can't be compared. */
const accountKind = (account: string) => (account.startsWith("[") ? "o" : account.includes("@") ? "e" : "x");

/**
 * Which grant a sign-in's tokens may be: its issuer and the outside account, keyed by the install's secret key (`keyMark`). Not its client:
 * Google's revocation ends what the account granted to every client of the same project. `column` is `mark:issuer:kind:account`, or
 * `mark:issuer:?` when its server didn't say whose account it is; `issuer` and `kind` are its prefixes. Undefined when it holds no tokens.
 */
export function grantOf(secrets: SecretBox, state: OAuthState): { column: string; issuer: string; kind?: string } | undefined {
  const at = state.current;
  if (!at || !state.issuers[at]?.tokens) return undefined;
  const issuer = `${keyMark(secrets)}:${secrets.mac("oauth grant issuer", at)}:`;
  if (!state.account) return { column: `${issuer}?`, issuer };
  const kind = accountKind(state.account);
  const account = kind === "e" ? state.account.toLowerCase() : state.account;
  return { column: `${issuer}${kind}:${secrets.mac("oauth grant", JSON.stringify([at, kind, account]))}`, issuer, kind: `${issuer}${kind}:` };
}

/** The `oauth_grant` column of a sealed state, or `NO_GRANT`. */
export function grantColumn(secrets: SecretBox, state: OAuthState): string {
  return grantOf(secrets, state)?.column ?? NO_GRANT;
}

/** The sealed state and the plain columns that follow from it. */
export function sealState(secrets: SecretBox, toolId: string, state: OAuthState) {
  return {
    oauthSealed: secrets.seal(JSON.stringify(state), oauthAad(toolId)),
    oauthStateHash: state.pending ? stateHash(state.pending.state) : null,
    oauthGrant: grantColumn(secrets, state),
    oauthClientId: state.entered?.client_id ?? null,
  };
}

/** The columns of a person's own sign-in: what it gave them, never the client a manager entered, which stays the tool's. */
export function sealOwn(secrets: SecretBox, toolId: string, userId: string, { entered: _entered, ...state }: OAuthState) {
  return {
    oauthSealed: secrets.seal(JSON.stringify(state), oauthAad(toolId, userId)),
    oauthStateHash: state.pending ? stateHash(state.pending.state) : null,
    oauthGrant: grantColumn(secrets, state),
    updatedAt: new Date(),
  };
}

/** The client a manager entered for the tool, from its sealed state; none when no key opens it. */
export function enteredClient(secrets: SecretBox, toolId: string, sealed: string | null): OAuthState["entered"] {
  try {
    return openState(secrets, toolId, sealed).entered;
  } catch (error) {
    if (error instanceof SecretError) return undefined;
    throw error;
  }
}

/** The columns of a tool that starts over with no sign-in, but for its client if `entered`: told apart from one it had, or never finished, before. */
export function noSignIn(secrets: SecretBox, toolId: string, entered?: OAuthState["entered"]) {
  const state: OAuthState = { ...emptyState(), ...(entered ? { entered } : {}) };
  newSignIn(state);
  return { ...sealState(secrets, toolId, state), oauthStatus: "authorize" as const, connectedBy: null };
}

/** The server a tool signs in to. */
export type OAuthTarget = { id: string; url: string | null; transport: string | null };

/** What runs as a sign-in hands its tokens over: with the state just saved, and the account it was for before (`OAuthState.account`). */
type SignedIn = (tx: Tx, state: OAuthState, account: string | undefined) => Promise<unknown>;

/** Where a store's sealed state lives: the tool's own row, or a person's (`tool_sign_ins`). */
type Place = {
  key: string;
  /** The tool's row as the store found it, which a call's claim writes (`openCall`). */
  toolId: string;
  tool: SQL | undefined;
  /** The state, while the tool still is where the store found it; `lock`: its rows held until the transaction ends. */
  read(db: Db | Tx, lock: boolean): Promise<OAuthState | undefined>;
  write(tx: Tx, state: OAuthState): Promise<unknown>;
  reauthorize(tx: Tx): Promise<unknown>;
};

/**
 * The tool's OAuth state in the database, sealed with the secret box; each change on the row
 * locked. Bound to the tool as `row` has it: once it is pointed at another server, no longer
 * signs in with OAuth, or its sign-in ended or another was made, the store reads nothing and writes
 * nothing. So a flow, a call or a refresh still under way never gives the old server's tokens to the
 * new one, nor brings back the account the tool left. `signedIn` runs with the tokens a sign-in
 * hands over, in the write that saves them.
 */
export function oauthStore(db: Db | Tx, secrets: SecretBox, row: OAuthTarget & { oauthSealed: string | null }, signedIn?: SignedIn): OAuthStore {
  const toolId = row.id;
  const mine = sameTarget(row);
  const place: Place = {
    key: toolId,
    toolId,
    tool: mine,
    async read(db, lock) {
      const query = db.select({ sealed: toolsTable.oauthSealed }).from(toolsTable).where(mine);
      const [found] = await (lock ? query.for("update") : query);
      return found && openState(secrets, toolId, found.sealed);
    },
    write: (tx, state) =>
      tx
        .update(toolsTable)
        .set(sealState(secrets, toolId, state))
        .where(mine),
    reauthorize: (tx) => tx.update(toolsTable).set({ oauthStatus: "reauthorize" }).where(mine),
  };
  return storeAt(db, place, openState(secrets, toolId, row.oauthSealed), signedIn);
}

/**
 * One person's own sign-in on `tool`, as `oauthStore` keeps the shared one, bound to the tool and to that sign-in alike. The
 * client a manager entered is read from the tool and stays there, the server it is bound to at its first use included.
 */
export function personStore(
  db: Db | Tx,
  secrets: SecretBox,
  tool: OAuthTarget,
  mine: Pick<typeof toolSignIns.$inferSelect, "id" | "userId" | "oauthSealed">,
  signedIn?: SignedIn,
): OAuthStore {
  const own = eq(toolSignIns.id, mine.id);
  const place: Place = {
    key: ownKey(tool.id, mine.userId),
    toolId: tool.id,
    tool: sameTarget(tool),
    async read(db, lock) {
      // The tool's row first, as everything that locks both.
      const query = db
        .select({ tool: toolsTable.oauthSealed, own: toolSignIns.oauthSealed })
        .from(toolsTable)
        .innerJoin(toolSignIns, eq(toolSignIns.toolId, toolsTable.id))
        .where(and(sameTarget(tool), own));
      const [found] = await (lock ? query.for("update") : query);
      return found && { ...openState(secrets, tool.id, found.own, mine.userId), entered: openState(secrets, tool.id, found.tool).entered };
    },
    async write(tx, state) {
      await tx
        .update(toolSignIns)
        .set(sealOwn(secrets, tool.id, mine.userId, state))
        .where(own);
      if (!state.entered?.issuer) return;
      const [found] = await tx.select({ sealed: toolsTable.oauthSealed }).from(toolsTable).where(sameTarget(tool));
      const shared = openState(secrets, tool.id, found!.sealed);
      if (!shared.entered || shared.entered.issuer) return;
      shared.entered.issuer = state.entered.issuer;
      await tx
        .update(toolsTable)
        .set(sealState(secrets, tool.id, shared))
        .where(sameTarget(tool));
    },
    reauthorize: (tx) => tx.update(toolSignIns).set({ oauthStatus: "reauthorize", updatedAt: new Date() }).where(own),
  };
  return { ...storeAt(db, place, openState(secrets, tool.id, mine.oauthSealed, mine.userId), signedIn), person: true };
}

/**
 * The sign-in `was` ended, or gives way to another account: its row goes by an id of its own, which it gives. No agent has used it but those its
 * person removed, who stay so, and no trigger was opened for it (`covers`, `runners/grants.ts`). `tx` holds its agents' rows and ended what was asked about it (`ending`).
 */
async function renamed(tx: Tx, was: typeof toolSignIns.$inferSelect): Promise<string> {
  const pairs = eq(toolSignInAgents.signInId, was.id);
  await tx.delete(toolSignInAgents).where(and(pairs, eq(toolSignInAgents.removed, false)));
  const id = newId("signin");
  // With its agents' rows, in one statement that writes each once: written twice, a row has its agent's key checked again, which waits for a
  // deletion of the agent that waits for the row.
  const row = tx.$with("renamed").as(tx.update(toolSignIns).set({ id }).where(eq(toolSignIns.id, was.id)).returning({ id: toolSignIns.id }));
  await tx.with(row).update(toolSignInAgents).set({ signInId: id, declined: false }).where(pairs);
  return id;
}

/** Before the sign-ins `held`, locked, end (`renamed`): their agents' rows held, then what was asked about any of them ended, each in one order. */
async function ending(tx: Tx, held: { id: string }[]): Promise<void> {
  const signIns = held.map((s) => s.id);
  if (!signIns.length) return;
  await lockSignInAgents(tx, inArray(toolSignInAgents.signInId, signIns));
  await endAskedApart(tx, { signIns });
}

/**
 * Ends the private sign-ins `of` matches, flows not finished included, with what their person allowed on them: their rows stay, emptied, under
 * another id (`renamed`). Gives them as they were.
 */
export async function endOwn(tx: Tx, of: SQL | undefined): Promise<(typeof toolSignIns.$inferSelect)[]> {
  const held = await tx.select().from(toolSignIns).where(of).orderBy(toolSignIns.id).for("update");
  await ending(tx, held);
  for (const was of held)
    await tx
      .update(toolSignIns)
      .set({ oauthSealed: null, settingsSealed: null, oauthStateHash: null, oauthGrant: NO_GRANT, oauthStatus: "authorize", updatedAt: new Date() })
      .where(eq(toolSignIns.id, await renamed(tx, was)));
  return held;
}

/** Ends every person's own sign-in on the tool (`endOwn`), and says whether one was made: `tx` holds the tool's row. */
export const endSignIns = async (tx: Tx, toolId: string): Promise<boolean> =>
  (await endOwn(tx, eq(toolSignIns.toolId, toolId))).some((s) => s.oauthStatus !== "authorize");

/** The id of the sign-in made in place of the one `was` held: another one (`renamed`), but for a first one, which is in place of none. */
export async function replaceOwn(tx: Tx, was: typeof toolSignIns.$inferSelect): Promise<string> {
  if (was.oauthStatus === "authorize") return was.id;
  await ending(tx, [was]);
  return renamed(tx, was);
}

/** The store of the sign-in `was` holds, at `place`. */
function storeAt(db: Db | Tx, place: Place, was: OAuthState, signedIn?: SignedIn): OAuthStore {
  const held = signInIn(was);
  /** The state, while it is the one the store is bound to; else what a flow hands over belongs to nobody. */
  const own = (state: OAuthState | undefined) => (state && signInIn(state) === held ? state : undefined);
  const locked = (run: (tx: Tx, state: OAuthState) => Promise<void>) =>
    db.transaction(async (tx) => {
      const state = own(await place.read(tx, true));
      if (state) await run(tx, state);
      return state !== undefined;
    });
  return {
    key: place.key,
    read: async () => own(await place.read(db, false)),
    change: (edit) =>
      locked(async (tx, state) => {
        const tokens = () => state.issuers[state.current ?? ""]?.tokens;
        const [had, account] = [tokens(), state.account];
        edit(state);
        await place.write(tx, state);
        if (tokens() && tokens() !== had) await signedIn?.(tx, state, account);
      }),
    claim: async () => {
      const id = await openCall(db, place.tool);
      return () => closeCall(db, place.toolId, id);
    },
    reauthorize: () =>
      locked(async (tx) => {
        await place.reauthorize(tx);
      }),
  };
}

/** The tool's row while it still signs in with OAuth to the server `row` names. */
export function sameTarget(row: OAuthTarget) {
  return and(
    eq(toolsTable.id, row.id),
    eq(toolsTable.auth, "oauth"),
    row.url === null ? isNull(toolsTable.url) : eq(toolsTable.url, row.url),
    row.transport === null ? isNull(toolsTable.transport) : eq(toolsTable.transport, row.transport as "sse"),
    isNull(toolsTable.urlSealed),
  );
}

const traces = tracer("tools");
const counts = meter("tools");

/** `account`: asking a provider whose account was just signed in to (`accountAt`). */
export type OAuthStep = "authorize" | "callback" | "refresh" | "account" | SignInChange;
/** What a person changes of their sign-in besides making it: ends it, shares it, or removes an agent they allowed to use it. */
type SignInChange = "disconnect" | "share" | "remove-agent";

/** Counts a step of a sign-in and how it ended: never a token, code, verifier, secret or the server's words. */
export function countOAuth(step: OAuthStep, result: string): void {
  counts.counter("dispand.tool.oauth").add(1, { "dispand.oauth.step": step, "dispand.result": result });
}

/** `oauthStep` for a change that also leaves a log. */
export function signInChange<T>(step: SignInChange, toolId: string, fn: () => Promise<T>): Promise<T> {
  const log = (result: string) =>
    emitLog("tools", "info", "tool sign-in changed", { "dispand.tool.id": toolId, "dispand.oauth.step": step, "dispand.result": result });
  return oauthStep(step, toolId, fn, log);
}

/** Runs a step of a tool's sign-in in a span with the tool's id and how it ended, and counts it. */
export function oauthStep<T>(step: OAuthStep, toolId: string, fn: () => Promise<T>, ended?: (result: string) => void): Promise<T> {
  return traces.startActiveSpan(`tool.oauth.${step}`, { attributes: { "dispand.tool.id": toolId, "dispand.oauth.step": step } }, async (span) => {
    let result = "ok";
    try {
      return await fn();
    } catch (error) {
      result = error instanceof ToolError || error instanceof ORPCError ? "refused" : "error";
      recordError(span, error instanceof Error ? error.name : "Error");
      throw error;
    } finally {
      span.setAttribute("dispand.result", result);
      span.end();
      countOAuth(step, result);
      ended?.(result);
    }
  });
}
