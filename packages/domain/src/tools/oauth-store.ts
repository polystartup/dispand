import { createHash, randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { and, eq, isNull } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { tools as toolsTable } from "../db/schema.ts";
import { secretAad, type SecretBox, SecretError } from "../secrets.ts";
import { meter, recordError, tracer } from "../telemetry/index.ts";
import { closeCall, openCall } from "../workspace/open-calls.ts";
import { ToolError } from "./errors.ts";
import type { OAuthState, OAuthStore } from "./oauth-provider.ts";

/** Where a tool's OAuth state is sealed. */
export const oauthAad = (toolId: string) => secretAad("tools", toolId, "oauth");

/** What the callback finds a flow by: the `state` itself is only in the seal. */
export const stateHash = (state: string) => createHash("sha256").update(state).digest("base64url");

export const emptyState = (): OAuthState => ({ issuers: {} });

/** The tool's sign-in was just made, or just ended: what is under way for the last one ends with it (`oauthStore`), a flow not finished included. */
export function newSignIn(state: OAuthState): void {
  state.signIn = randomUUID();
  delete state.pending;
}

/** Which sign-in the state holds: one made before they had ids goes by its issuer; null before the first. */
const signInIn = (state: OAuthState) => state.signIn ?? state.current ?? null;

export function openState(secrets: SecretBox, toolId: string, sealed: string | null): OAuthState {
  return sealed === null ? emptyState() : (JSON.parse(secrets.open(sealed, oauthAad(toolId))) as OAuthState);
}

/** A sign-in no key opens: nothing is sent with it, and one can't be told from another. */
export const UNOPENED = "unopened";

/** Which sign-in a tool's sealed state holds, its tokens refreshed or not. */
export function signInMark(secrets: SecretBox, toolId: string, sealed: string | null): string | null {
  try {
    return signInIn(openState(secrets, toolId, sealed));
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

/** The columns of a tool that starts over with no sign-in: told apart from one it had, or never finished, before. */
export function noSignIn(secrets: SecretBox, toolId: string) {
  const state = emptyState();
  newSignIn(state);
  return { ...sealState(secrets, toolId, state), oauthStatus: "authorize" as const };
}

/** The server a tool signs in to. */
export type OAuthTarget = { id: string; url: string | null; transport: string | null };

/**
 * The tool's OAuth state in the database, sealed with the secret box; each change on the row
 * locked. Bound to the tool as `row` has it: once it is pointed at another server, no longer
 * signs in with OAuth, or its sign-in ended or another was made, the store reads nothing and writes
 * nothing. So a flow, a call or a refresh still under way never gives the old server's tokens to the
 * new one, nor brings back the account the tool left. `signedIn` runs with the tokens a sign-in
 * hands over, in the write that saves them.
 */
export function oauthStore(
  db: Db | Tx,
  secrets: SecretBox,
  row: OAuthTarget & { oauthSealed: string | null },
  signedIn?: (tx: Tx) => Promise<unknown>,
): OAuthStore {
  const toolId = row.id;
  const mine = sameTarget(row);
  const held = signInIn(openState(secrets, toolId, row.oauthSealed));
  /** The state, while it is the one the store is bound to; else what a flow hands over belongs to nobody. */
  const own = (found: { sealed: string | null } | undefined) => {
    const state = found && openState(secrets, toolId, found.sealed);
    return state && signInIn(state) === held ? state : undefined;
  };
  const locked = (run: (tx: Tx, state: OAuthState) => Promise<void>) =>
    db.transaction(async (tx) => {
      const [found] = await tx.select({ sealed: toolsTable.oauthSealed }).from(toolsTable).where(mine).for("update");
      const state = own(found);
      if (state) await run(tx, state);
      return state !== undefined;
    });
  return {
    key: toolId,
    async read() {
      const [found] = await db.select({ sealed: toolsTable.oauthSealed }).from(toolsTable).where(mine);
      return own(found) ?? emptyState();
    },
    change: (edit) =>
      locked(async (tx, state) => {
        const tokens = () => state.issuers[state.current ?? ""]?.tokens;
        const had = tokens();
        edit(state);
        await tx
          .update(toolsTable)
          .set(sealState(secrets, toolId, state))
          .where(mine);
        if (tokens() && tokens() !== had) await signedIn?.(tx);
      }),
    claim: async () => {
      const id = await openCall(db, mine);
      return () => closeCall(db, toolId, id);
    },
    reauthorize: () =>
      locked(async (tx) => {
        await tx.update(toolsTable).set({ oauthStatus: "reauthorize" }).where(mine);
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

export type OAuthStep = "authorize" | "callback" | "refresh";

/** Counts a step of a sign-in and how it ended: never a token, code, verifier, secret or the server's words. */
export function countOAuth(step: OAuthStep, result: string): void {
  counts.counter("dispand.tool.oauth").add(1, { "dispand.oauth.step": step, "dispand.result": result });
}

/** Runs a step of a tool's sign-in in a span with the tool's id and how it ended, and counts it. */
export function oauthStep<T>(step: OAuthStep, toolId: string, fn: () => Promise<T>): Promise<T> {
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
    }
  });
}
