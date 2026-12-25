import { createHash, randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { and, eq, inArray, isNull, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { tools as toolsTable, toolSignInAgents, toolSignIns } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { secretAad, type SecretBox, SecretError } from "../secrets.ts";
import { emitLog, meter, recordError, tracer } from "../telemetry/index.ts";
import { endUse } from "../triggers/private-use.ts";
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

/** The sealed state and the plain columns that follow from it. */
export function sealState(secrets: SecretBox, toolId: string, state: OAuthState) {
  return {
    oauthSealed: secrets.seal(JSON.stringify(state), oauthAad(toolId)),
    oauthStateHash: state.pending ? stateHash(state.pending.state) : null,
    oauthClientId: state.entered?.client_id ?? null,
  };
}

/** The columns of a person's own sign-in: what it gave them, never the client a manager entered, which stays the tool's. */
export function sealOwn(secrets: SecretBox, toolId: string, userId: string, { entered: _entered, ...state }: OAuthState) {
  return {
    oauthSealed: secrets.seal(JSON.stringify(state), oauthAad(toolId, userId)),
    oauthStateHash: state.pending ? stateHash(state.pending.state) : null,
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

/** The agents removed from these sign-ins, by sign-in, held: a removal under way is waited for. */
async function removedOn(tx: Tx, signIns: string[]) {
  const pairs = await tx.select().from(toolSignInAgents).where(inArray(toolSignInAgents.signInId, signIns)).for("update");
  return (signInId: string) =>
    pairs
      .filter((p) => p.signInId === signInId && p.removed)
      .map((p) => p.agentId)
      .sort();
}
/** The agents a person removed stay so on their next sign-in, `signInId`. */
const keepRemoved = async (tx: Tx, signInId: string, agentIds: string[]) => {
  if (agentIds.length) await tx.insert(toolSignInAgents).values(agentIds.map((agentId) => ({ signInId, agentId, removed: true })));
};

/**
 * Ends the private sign-ins `of` matches, flows not finished included, with what their person allowed on them: what was asked about them,
 * and the use they opened on their triggers of that tool (`endUse`). Given `secrets`, the agents a person removed stay so: kept on a new row, without a sign-in.
 */
export async function endOwn(tx: Tx, of: SQL | undefined, secrets?: SecretBox): Promise<(typeof toolSignIns.$inferSelect)[]> {
  const held = await tx.select().from(toolSignIns).where(of).orderBy(toolSignIns.id).for("update");
  if (!held.length) return [];
  const ids = held.map((s) => s.id);
  const removed = await removedOn(tx, ids);
  await tx.delete(toolSignIns).where(inArray(toolSignIns.id, ids));
  if (secrets)
    for (const { id: was, workspaceId, toolId, userId } of held.filter((s) => removed(s.id).length)) {
      const state = emptyState();
      newSignIn(state);
      const id = newId("signin");
      await tx.insert(toolSignIns).values({ id, workspaceId, toolId, userId, ...sealOwn(secrets, toolId, userId, state), oauthStatus: "authorize" });
      await keepRemoved(tx, id, removed(was));
    }
  await endAskedApart(tx, { signIns: ids });
  await endUse(tx, held);
  return held;
}

/** Ends every person's own sign-in on the tool (`endOwn`), and says whether one was made: `tx` holds the tool's row. */
export const endSignIns = async (tx: Tx, secrets: SecretBox, toolId: string): Promise<boolean> =>
  (await endOwn(tx, eq(toolSignIns.toolId, toolId), secrets)).some((s) => s.oauthStatus !== "authorize");

/**
 * Another account in place of the one `was` held: the row goes by an id of its own, which it gives. No agent has used it but those its person
 * removed, who stay so; what was asked about the last one, and the use they opened on their triggers of that tool, ends with it.
 */
export async function replaceOwn(tx: Tx, was: typeof toolSignIns.$inferSelect): Promise<string> {
  const removed = (await removedOn(tx, [was.id]))(was.id);
  await tx.delete(toolSignInAgents).where(eq(toolSignInAgents.signInId, was.id));
  const id = newId("signin");
  await tx.update(toolSignIns).set({ id }).where(eq(toolSignIns.id, was.id));
  await keepRemoved(tx, id, removed);
  await endAskedApart(tx, { signIns: [was.id] });
  // A first sign-in is in place of none.
  if (was.oauthStatus !== "authorize") await endUse(tx, [was]);
  return id;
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
