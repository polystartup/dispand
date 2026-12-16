import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { tools } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import type { ownerContext } from "../runners/test-support.ts";
import type { OAuthState } from "./oauth-provider.ts";
import { emptyState, openState, sealState } from "./oauth-store.ts";

// What can change of a tool between an approval and its call, for the tests of both kinds of session.

type Context = Awaited<ReturnType<typeof ownerContext>>;

const ISSUER = "https://as.test";

async function saveTokens(context: Context, id: string, token: string, signIn?: string) {
  const [tool] = await context.db.select().from(tools).where(eq(tools.id, id));
  const state: OAuthState = tool!.oauthSealed ? openState(context.secrets, id, tool!.oauthSealed) : emptyState();
  Object.assign(state, {
    ...(signIn ? { signIn } : {}),
    current: ISSUER,
    issuers: { [ISSUER]: { tokens: { access_token: token, token_type: "Bearer", issuer: ISSUER } } },
  });
  await context.db
    .update(tools)
    .set({ auth: "oauth", oauthStatus: "connected", headersSealed: {}, ...sealState(context.secrets, id, state) })
    .where(eq(tools.id, id));
}

/** Signs the tool in through OAuth as `account`, as a callback leaves it. */
export const signInAs = (context: Context, id: string, account: string) => saveTokens(context, id, `at-${account}`, account);

/** Saves other tokens for the same sign-in, as a refresh does. */
export const refreshTokens = (context: Context, id: string) => saveTokens(context, id, "at-refreshed");

type Change = (context: Context, id: string, otherUrl: string) => Promise<unknown>;
const key = { authorization: "Bearer next" };

/** Each with how the tool is before the approval. */
export const changesOfTool: [string, { before: Change; change: Change }][] = [
  ["account", { before: (context, id) => signInAs(context, id, "first"), change: (context, id) => signInAs(context, id, "second") }],
  ["key", { before: async () => undefined, change: (context, id) => call(router.tools.update, { id, headers: key }, { context }) }],
  ["address", { before: async () => undefined, change: (context, id, url) => call(router.tools.update, { id, url, headers: key }, { context }) }],
];
