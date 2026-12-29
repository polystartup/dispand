import { timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { recordSignedIn } from "../audit/tool-call.ts";
import type { Auth } from "../auth.ts";
import type { Db, Tx } from "../db/client.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { runs, tools as toolsTable, toolSignIns, workspaces } from "../db/schema.ts";
import { whileOpen } from "../workspace/open-calls.ts";
import { asMember } from "../workspace/authorize.ts";
import { answerRefusal } from "../workspace/gate.ts";
import { logError } from "../log.ts";
import { stored } from "../messages/index.ts";
import type { SecretBox } from "../secrets.ts";
import { ToolError } from "./errors.ts";
import { refusedListing, type ToolConnector } from "./mcp.ts";
import { clientDocumentUrl, clientMetadata, fixedDiscovery, type OAuthState } from "./oauth-provider.ts";
import { oauthStep, oauthStore, openState, personStore, replaceOwn, sealOwn, sealState, stateHash } from "./oauth-store.ts";
import { find, maySignIn, refreshActions, refreshOwn, toolTarget } from "./store.ts";
import { renewChats } from "./sign-in-for.ts";
import type { Engine } from "../engine/engine.ts";
import { blocksSetup } from "../platform/readiness.ts";
import { ofChat } from "../workspace/access.ts";
import { privatePerson } from "../workspace/private-person.ts";

export type OAuthApp = { db: Db; auth: Auth; secrets: SecretBox; tools: ToolConnector; engine: Pick<Engine, "wakeChat">; now?: () => Date };

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Takes the flow a callback's `state` names, started by `userId` on a tool of the workspace (the tool's, or
 * their own sign-in's, `mine`), and removes it: a flow is used once, by the person who started it, and only before it expires. Null
 * for a `state` that names none of theirs.
 */
async function takeFlow(db: Db, secrets: SecretBox, userId: string, state: string) {
  return db.transaction(async (tx) => {
    const oauth = eq(toolsTable.auth, "oauth");
    const [shared] = await tx
      .select()
      .from(toolsTable)
      .where(and(eq(toolsTable.oauthStateHash, stateHash(state)), oauth))
      .for("update");
    const [own] = shared
      ? []
      : await tx
          .select({ row: toolsTable, mine: toolSignIns })
          .from(toolsTable)
          .innerJoin(toolSignIns, eq(toolSignIns.toolId, toolsTable.id))
          .where(and(eq(toolSignIns.oauthStateHash, stateHash(state)), oauth))
          .for("update");
    const row = shared ?? own?.row;
    const mine = own?.mine;
    if (!row) return null;
    const sealed = mine ? openState(secrets, row.id, mine.oauthSealed, mine.userId) : openState(secrets, row.id, row.oauthSealed);
    const pending = sealed.pending;
    if (!pending || !same(pending.state, state) || pending.userId !== userId) return null;
    delete sealed.pending;
    if (mine)
      await tx
        .update(toolSignIns)
        .set(sealOwn(secrets, row.id, mine.userId, sealed))
        .where(eq(toolSignIns.id, mine.id));
    else
      await tx
        .update(toolsTable)
        .set(sealState(secrets, row.id, sealed))
        .where(eq(toolsTable.id, row.id));
    return pending.expiresAt > Date.now() ? { row, mine, pending: pending } : null;
  });
}

/**
 * The callback of a sign-in: compares `state` with the flow it started, hands the parameters to
 * the SDK (`finishAuth`: the issuer check and the code exchange with the flow's verifier), then
 * lists the tool's actions on a fresh connection. A failure is stored as the tool's `actionsError`,
 * a short reason made here; a person's own, in their sealed sign-in, for them alone.
 */
export async function finishToolAuthorization(
  app: Omit<OAuthApp, "auth">,
  ownerId: string,
  params: URLSearchParams,
): Promise<{ toolId?: string; to?: string; ok: boolean }> {
  const state = params.get("state");
  if (!state || state.length > 200) return { ok: false };
  // The flow's workspace, under SYSTEM; the person's membership there, then the rest in its scope.
  const placed = await inScope(SYSTEM, async () => {
    const [shared] = await app.db
      .select({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
      .from(toolsTable)
      .innerJoin(workspaces, eq(workspaces.id, toolsTable.workspaceId))
      .where(eq(toolsTable.oauthStateHash, stateHash(state)));
    if (shared) return shared;
    const [own] = await app.db
      .select({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
      .from(toolSignIns)
      .innerJoin(workspaces, eq(workspaces.id, toolSignIns.workspaceId))
      .where(eq(toolSignIns.oauthStateHash, stateHash(state)));
    return own;
  });
  return (await asMember(app.db, ownerId, placed, () => finishFlow(app, ownerId, state, params))) ?? { ok: false };
}

async function finishFlow(
  app: Omit<OAuthApp, "auth">,
  ownerId: string,
  state: string,
  params: URLSearchParams,
): Promise<{ toolId?: string; to?: string; ok: boolean }> {
  const flow = await takeFlow(app.db, app.secrets, ownerId, state);
  if (!flow) return { ok: false };
  const { row, mine, pending } = flow;
  // Back to the conversation it started from, whatever the outcome: its setup card shows it.
  const to = pending.runId ? await conversationPath(app.db, ownerId, pending.runId) : null;
  const back = { toolId: row.id, ...(to ? { to } : {}) };
  const done: { connected?: typeof row; refused?: true; replaced?: boolean } = {};
  // What its agents send goes to this person's account from the moment its tokens are saved: it is connected, and told, in that write.
  const by = { workspaceId: row.workspaceId, ownerId, actor: { type: "user" as const, userId: ownerId } };
  const connectMine = async (tx: Tx, state: OAuthState, before: string | undefined) => {
    // Made again to the account it was for, as its provider confirms, it is the same sign-in: what its person allowed on it stays. To another
    // account, or where nothing tells, it is another: nothing allowed on the last one covers it. Their page says which (`renewed`).
    const again = mine!.oauthStatus !== "authorize";
    const same = again && before !== undefined && before === state.account;
    done.replaced = again && !same;
    const id = same ? mine!.id : await replaceOwn(tx, mine!);
    await tx
      .update(toolSignIns)
      .set({
        ...(again ? sealOwn(app.secrets, row.id, ownerId, { ...state, renewed: same ? "kept" : "ended" }) : {}),
        oauthStatus: "connected",
        // The same one was made when it was: what its triggers' polls found with it, and what came meanwhile, is still theirs (`beforeSignIn`, `engine/scheduler.ts`).
        ...(same ? {} : { createdAt: (app.now ?? (() => new Date()))() }),
      })
      .where(eq(toolSignIns.id, id));
    await recordSignedIn(tx, by, row.id, { userId: ownerId });
    done.connected = row;
  };
  const connectShared = async (tx: Tx) => {
    // Removed from the workspace meanwhile, or no more theirs to sign in to: thrown, so the tokens just written aren't kept.
    if (!(await maySignIn(tx, await find(tx, row.workspaceId, row.id), ownerId))) {
      done.refused = true;
      throw new ToolError("tools.fail.signInUnfinished");
    }
    [done.connected] = await tx
      .update(toolsTable)
      .set({ oauthStatus: "connected", signedInAt: (app.now ?? (() => new Date()))(), signedInBy: ownerId, connectedBy: ownerId, actionsError: null })
      .where(eq(toolsTable.id, row.id))
      .returning();
    await recordSignedIn(tx, by, row.id);
  };
  const store = mine ? personStore(app.db, app.secrets, row, mine, connectMine) : oauthStore(app.db, app.secrets, row, connectShared);
  const fail = async (reason: string) => {
    // One person's failed sign-in is no error of the tool, which everyone sees: its page tells them why, which no setup card does.
    if (mine) {
      await store.change((state) => void (state.failed = reason));
      return { toolId: row.id, ok: false };
    }
    // A tool whose server refused its listing keeps what it has: the failed sign-in fixed nothing, so its setup step stays.
    if (!refusedListing(row.actionsError))
      await app.db.transaction(async (tx) => {
        // An edit of nothing locks the row and says whether the tool was moved or signed in otherwise since: the reason isn't about that one.
        if (await oauthStore(tx, app.secrets, row).change(() => {})) await tx.update(toolsTable).set({ actionsError: reason }).where(eq(toolsTable.id, row.id));
      });
    return { ...back, ok: false };
  };
  // With the install's client, Google may refuse who may use it, or an account type: the way out is the workspace's own client.
  // Microsoft refuses a work account whose organization hasn't approved the app: its administrator's step, said in plain words.
  if (params.has("error"))
    return fail(
      stored(fixedDiscovery(row) ? "tools.fail.microsoftRefused" : pending.provided ? "tools.fail.providedClientRefused" : "tools.fail.signInRefused"),
    );
  try {
    // The code is used once: its exchange is at work until its tokens are kept.
    await whileOpen(app.db, row.id, () =>
      oauthStep("callback", row.id, () => app.tools.finishAuthorization({ ...toolTarget(row, app.secrets), oauth: store }, pending, params)),
    );
  } catch (error) {
    // Nothing of the tool failed: its page says nothing.
    if (done.refused) return { ...back, ok: false };
    if (!(error instanceof ToolError)) logError("tools.oauth callback failed", error, { ref: row.id });
    return fail(error instanceof ToolError ? error.stored : stored("tools.fail.signInUnfinished"));
  }
  // Nothing was saved for a tool pointed elsewhere meanwhile, or whose sign-in was changed: it isn't connected by this one.
  const { connected } = done;
  if (!connected) return { ...back, ok: false };
  // In place of one they had: no agent has used this one.
  if (done.replaced) await renewChats(app.db, { toolId: row.id, userId: ownerId });
  // A fresh connection, with the tokens just saved. A person's own only checks their account; one that fails is logged by its kind alone, never the server's words.
  const listing = mine ? refreshOwn(app, connected, ownerId, false).then((own) => own.row) : refreshActions(app.db, app.secrets, app.tools, connected);
  const fresh = await listing.catch((error: unknown) => {
    logError("tools.refresh failed", error, { ref: row.id });
    return connected;
  });
  // A step of the conversation's setup just done: its agent carries on, but where others would read that it is this person's own account.
  const shown = !mine || !pending.runId || (await privatePerson(app.db, pending.runId)).length > 0;
  // A wake that fails never fails the sign-in.
  if (pending.runId && to && shown && blocksSetup(row, app.tools, mine) && !blocksSetup(fresh, app.tools, mine && { oauthStatus: "connected" }))
    await app.engine
      .wakeChat(pending.runId, { kind: "event", event: "signed-in", toolId: row.id, name: row.name }, ownerId)
      .catch((error: unknown) => logError("setup wake failed", error, { ref: pending.runId }));
  return { ...back, ok: true };
}

/**
 * The app path of the person's Job `runId`, in its workspace (`w`): a chat's is the chat page, as
 * everywhere it is linked, any other's (a button's, a schedule's, a private one too) its Job's page. Built from the run's row only;
 * null for a run that is no longer theirs.
 */
async function conversationPath(db: Db, ownerId: string, runId: string): Promise<string | null> {
  const [run] = await db
    .select({ workspaceId: runs.workspaceId, conversationId: runs.conversationId, chat: ofChat })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.ownerId, ownerId)));
  if (!run) return null;
  const w = { w: run.workspaceId };
  if (run.conversationId !== runId || !run.chat) return `/settings/workflows/runs/${encodeURIComponent(runId)}?${new URLSearchParams(w).toString()}`;
  return `/assistant?${new URLSearchParams({ run: runId, ...w }).toString()}`;
}

/**
 * `GET /oauth/callback`: where the authorization server sends the owner back. Only the owner's
 * session finishes a flow it started; the code goes no further than this server, and the page it
 * redirects to gets no referrer.
 */
export async function handleToolOAuthCallback(request: Request, app: OAuthApp): Promise<Response> {
  const session = await app.auth.api.getSession({ headers: request.headers });
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
  if (!session) return new Response("Sign in to Dispand, then connect the tool again.", { status: 401, headers });
  const done = await finishToolAuthorization(app, session.user.id, new URL(request.url).searchParams).catch(answerRefusal);
  // An organization its install refuses: its flow is left as it was, to expire.
  if (done instanceof Response) return done;
  if (!done.toolId) return new Response("This sign-in isn't valid any more: connect the tool again from its page.", { status: 400, headers });
  // An app path built here from the flow's ids, never read from the request: a sign-in started in a conversation goes back to it.
  const location = done.to ?? `/settings/tools?tool=${encodeURIComponent(done.toolId)}`;
  return new Response(null, { status: 303, headers: { ...headers, location } });
}

/**
 * `GET /oauth/metadata`: Dispand's client metadata document, the client id it presents to an
 * authorization server that supports them. Public by design: it holds only the app's name and
 * callback address.
 */
export function clientDocument(appUrl: string): Response {
  return Response.json({ client_id: clientDocumentUrl(appUrl), ...clientMetadata(appUrl) }, { headers: { "cache-control": "public, max-age=3600" } });
}
