import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { tools } from "../db/schema.ts";
import { ownerContext } from "../runners/test-support.ts";
import { createMcpConnector } from "../tools/mcp.ts";
import { GMAIL_URL, GOOGLE_ISSUER, type OAuthState } from "../tools/oauth-provider.ts";
import { newSignIn, openState, sealState } from "../tools/oauth-store.ts";
import { toolMailbox } from "./mailbox.ts";
import { MailboxError } from "./provider.ts";

const TOKEN = "SENTINEL-ACCESS-TOKEN";

async function setup() {
  const ctx = { ...(await ownerContext()), tools: createMcpConnector({ appUrl: "https://dispand.example" }) };
  const calls: { url: string; auth: string | null }[] = [];
  const fakeGmail = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
    return Response.json({ emailAddress: "office@firm.example" });
  }) as typeof fetch;
  const state = (issuer: string): OAuthState => ({
    issuers: { [issuer]: { tokens: { access_token: TOKEN, token_type: "Bearer" } } },
    current: issuer,
    signIn: "s1",
    signedInBy: ctx.ownerId,
  });
  let n = 0;
  const tool = async (values: Partial<typeof tools.$inferInsert> = {}, issuer = GOOGLE_ISSUER) => {
    const id = `tool_${++n}`;
    await ctx.db.insert(tools).values({
      id,
      workspaceId: ctx.workspaceId,
      name: `Gmail ${n}`,
      kind: "http",
      catalogId: "gmail",
      url: GMAIL_URL,
      transport: "streamable-http",
      auth: "oauth",
      oauthStatus: "connected",
      ...sealState(ctx.secrets, id, state(issuer)),
      ...values,
    });
    return id;
  };
  return { ctx, calls, fakeGmail, tool };
}

test("the catalog's Gmail tool, signed in at Google, opens its mailbox: the token goes to Gmail's API alone, and its signer is known", async () => {
  const { ctx, calls, fakeGmail, tool } = await setup();
  const id = await tool();
  const opened = (await toolMailbox(ctx, id, fakeGmail))!;
  expect(await opened.mailbox.account()).toBe("office@firm.example");
  expect(calls).toEqual([{ url: "https://gmail.googleapis.com/gmail/v1/users/me/profile", auth: `Bearer ${TOKEN}` }]);
  expect(await opened.signer()).toBe(ctx.ownerId);
  // A sign-in made or ended since drops who made the last one: nobody saves or sends until someone signs in again.
  const [row] = await ctx.db.select().from(tools).where(eq(tools.id, id));
  const state = openState(ctx.secrets, id, row!.oauthSealed);
  newSignIn(state);
  await ctx.db
    .update(tools)
    .set(sealState(ctx.secrets, id, state))
    .where(eq(tools.id, id));
  expect(await opened.signer()).toBeNull();
});

test("a custom tool at Gmail's address, a look-alike address, or another kind of sign-in has no mailbox", async () => {
  const { ctx, fakeGmail, tool } = await setup();
  expect(await toolMailbox(ctx, await tool({ catalogId: null }), fakeGmail)).toBeNull();
  expect(await toolMailbox(ctx, await tool({ url: "https://gmailmcp.googleapis.com.example/mcp/v1" }), fakeGmail)).toBeNull();
  expect(await toolMailbox(ctx, await tool({ auth: "headers", oauthSealed: null }), fakeGmail)).toBeNull();
  expect(await toolMailbox(ctx, null, fakeGmail)).toBeNull();
});

test("a token another authorization server issued never goes to Gmail's API", async () => {
  const { ctx, calls, fakeGmail, tool } = await setup();
  const opened = (await toolMailbox(ctx, await tool({}, "https://accounts.example"), fakeGmail))!;
  await expect(opened.mailbox.account()).rejects.toEqual(new MailboxError("signIn"));
  expect(calls).toEqual([]);
});

test("a sign-in that can't be refreshed asks to sign in again; a refresh that fails is unreachable", async () => {
  const { ctx, calls, fakeGmail, tool } = await setup();
  const id = await tool();
  const { ReauthorizeError } = await import("../tools/oauth-provider.ts");
  const { ToolError } = await import("../tools/errors.ts");
  const failing = (error: unknown) => ({ ...ctx, tools: { ...ctx.tools, accessToken: async () => Promise.reject(error) } });
  const none = { ...ctx, tools: { ...ctx.tools, accessToken: async () => null } };
  await expect((await toolMailbox(failing(new ReauthorizeError("tools.fail.reauthorize")), id, fakeGmail))!.mailbox.account()).rejects.toEqual(
    new MailboxError("signIn"),
  );
  await expect((await toolMailbox(failing(new ToolError("tools.fail.renewFailed")), id, fakeGmail))!.mailbox.account()).rejects.toEqual(
    new MailboxError("unreachable"),
  );
  await expect((await toolMailbox(none, id, fakeGmail))!.mailbox.account()).rejects.toEqual(new MailboxError("signIn"));
  expect(calls).toEqual([]);
  // A connector that can't give tokens opens no mailbox.
  expect(await toolMailbox({ ...ctx, tools: { ...ctx.tools, accessToken: undefined } }, id, fakeGmail)).toBeNull();
});
