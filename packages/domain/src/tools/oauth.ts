import { timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { recordSignedIn } from "../audit/tool-call.ts";
import type { Auth } from "../auth.ts";
import type { Db } from "../db/client.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { agents, runs, tools as toolsTable, triggers, workspaces } from "../db/schema.ts";
import { asMember } from "../workspace/authorize.ts";
import { answerRefusal } from "../workspace/gate.ts";
import { logError } from "../log.ts";
import { stored } from "../messages/index.ts";
import type { SecretBox } from "../secrets.ts";
import { ToolError } from "./errors.ts";
import { refusedListing, type ToolConnector } from "./mcp.ts";
import { clientDocumentUrl, clientMetadata } from "./oauth-provider.ts";
import { oauthStep, oauthStore, openState, sealState, stateHash } from "./oauth-store.ts";
import { refreshActions, toolTarget } from "./store.ts";
import type { Engine } from "../engine/engine.ts";
import { blocksSetup } from "../platform/readiness.ts";

export type OAuthApp = { db: Db; auth: Auth; secrets: SecretBox; tools: ToolConnector; engine: Pick<Engine, "wakeChat"> };

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Takes the flow a callback's `state` names, started by `userId` on a tool of the workspace, and
 * removes it: a flow is used once, by the person who started it, and only before it expires. Null
 * for a `state` that names none of theirs.
 */
async function takeFlow(db: Db, secrets: SecretBox, userId: string, state: string) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(toolsTable)
      .where(and(eq(toolsTable.oauthStateHash, stateHash(state)), eq(toolsTable.auth, "oauth")))
      .for("update");
    if (!row) return null;
    const sealed = openState(secrets, row.id, row.oauthSealed);
    const pending = sealed.pending;
    if (!pending || !same(pending.state, state) || pending.userId !== userId) return null;
    delete sealed.pending;
    await tx
      .update(toolsTable)
      .set(sealState(secrets, row.id, sealed))
      .where(eq(toolsTable.id, row.id));
    return pending.expiresAt > Date.now() ? { row, pending: pending } : null;
  });
}

/**
 * The callback of a sign-in: compares `state` with the flow it started, hands the parameters to
 * the SDK (`finishAuth`: the issuer check and the code exchange with the flow's verifier), then
 * lists the tool's actions on a fresh connection. A failure is stored as the tool's `actionsError`,
 * a short reason made here.
 */
export async function finishToolAuthorization(
  app: Omit<OAuthApp, "auth">,
  ownerId: string,
  params: URLSearchParams,
): Promise<{ toolId?: string; to?: string; ok: boolean }> {
  const state = params.get("state");
  if (!state || state.length > 200) return { ok: false };
  // The flow's workspace, under SYSTEM; the person's membership there, then the rest in its scope.
  const [placed] = await inScope(SYSTEM, () =>
    app.db
      .select({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
      .from(toolsTable)
      .innerJoin(workspaces, eq(workspaces.id, toolsTable.workspaceId))
      .where(eq(toolsTable.oauthStateHash, stateHash(state))),
  );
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
  const { row, pending } = flow;
  // Back to the conversation it started from, whatever the outcome: its setup card shows it.
  const to = pending.runId ? await conversationPath(app.db, ownerId, pending.runId) : null;
  const back = { toolId: row.id, ...(to ? { to } : {}) };
  const done: { connected?: typeof row } = {};
  // What its agents send goes to this person's account from the moment its tokens are saved: it is connected, and told, in that write.
  const store = oauthStore(app.db, app.secrets, row, async (tx) => {
    [done.connected] = await tx.update(toolsTable).set({ oauthStatus: "connected", actionsError: null }).where(eq(toolsTable.id, row.id)).returning();
    await recordSignedIn(tx, { workspaceId: row.workspaceId, ownerId, actor: { type: "user", userId: ownerId } }, row.id);
  });
  const fail = async (reason: string) => {
    // A tool whose server refused its listing keeps what it has: the failed sign-in fixed nothing, so its setup step stays.
    if (!refusedListing(row.actionsError))
      await app.db.transaction(async (tx) => {
        // An edit of nothing locks the row and says whether the tool was moved or signed in otherwise since: the reason isn't about that one.
        if (await oauthStore(tx, app.secrets, row).change(() => {})) await tx.update(toolsTable).set({ actionsError: reason }).where(eq(toolsTable.id, row.id));
      });
    return { ...back, ok: false };
  };
  if (params.has("error")) return fail(stored("tools.fail.signInRefused"));
  try {
    await oauthStep("callback", row.id, () => app.tools.finishAuthorization({ ...toolTarget(row, app.secrets), oauth: store }, pending, params));
  } catch (error) {
    if (!(error instanceof ToolError)) logError("tools.oauth callback failed", error, { ref: row.id });
    return fail(error instanceof ToolError ? error.stored : stored("tools.fail.signInUnfinished"));
  }
  // Nothing was saved for a tool pointed elsewhere meanwhile, or whose sign-in was changed: it isn't connected by this one.
  const { connected } = done;
  if (!connected) return { ...back, ok: false };
  // A fresh connection, with the tokens just saved.
  const fresh = await refreshActions(app.db, app.secrets, app.tools, connected).catch((error: unknown) => {
    logError("tools.refresh failed", error, { ref: row.id });
    return connected;
  });
  // A step of the conversation's setup just done: its agent carries on. A wake that fails never fails the sign-in.
  if (pending.runId && to && blocksSetup(row) && !blocksSetup(fresh))
    await app.engine
      .wakeChat(pending.runId, { kind: "event", event: "signed-in", toolId: row.id, name: row.name }, ownerId)
      .catch((error: unknown) => logError("setup wake failed", error, { ref: pending.runId }));
  return { ...back, ok: true };
}

/**
 * The app path of the person's Job `runId`, in its workspace (`w`): a Job of a chat trigger that
 * is on opens as the sidebar opens it (Stem's by its run alone, another agent's with its agent and
 * trigger), any other (a button's, a schedule's, a chat since turned off) on its Job's page, which
 * the chat page refuses. Built from the run's and trigger's rows only; null for a run that is no longer theirs.
 */
async function conversationPath(db: Db, ownerId: string, runId: string): Promise<string | null> {
  const [run] = await db
    .select({
      agentId: runs.agentId,
      triggerId: runs.triggerId,
      workspaceId: runs.workspaceId,
      builtIn: agents.builtIn,
      config: triggers.config,
      enabled: triggers.enabled,
    })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(triggers, eq(triggers.id, runs.triggerId))
    .where(and(eq(runs.id, runId), eq(runs.ownerId, ownerId)));
  if (!run) return null;
  const w = new URLSearchParams({ w: run.workspaceId });
  const chat = run.enabled === true && run.config?.kind === "manual" && run.config.placement === "chat";
  if (!chat || !run.agentId || !run.triggerId) return `/settings/workflows/runs/${encodeURIComponent(runId)}?${w.toString()}`;
  const search = new URLSearchParams({ run: runId });
  if (run.builtIn !== "assistant") {
    search.set("agent", run.agentId);
    search.set("trigger", run.triggerId);
  }
  search.set("w", run.workspaceId);
  return `/assistant?${search.toString()}`;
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
