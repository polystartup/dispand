import { call } from "@orpc/server";
import { afterEach, expect, test, vi } from "vitest";
import { toolSignIns } from "../db/schema.ts";
import { storedText } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { defaultUnasked } from "./catalog.ts";
import { finishToolAuthorization } from "./oauth.ts";
import { fixedDiscovery, GRAPH_URL, MICROSOFT_ISSUER, providedKind } from "./oauth-provider.ts";
import { openState } from "./oauth-store.ts";
import { APP, AUTHORIZE, callAction, carried, connect, LOOKALIKE, OPERATOR, OWN, PNG, row, setup, TOKEN } from "./test-support-microsoft.ts";

let printed: ReturnType<typeof vi.spyOn>[] = [];
afterEach(() => {
  const all = JSON.stringify(printed.map((spy) => spy.mock.calls));
  for (const spy of printed) spy.mockRestore();
  printed = [];
  expect(all).not.toContain(OPERATOR.client_secret);
});
const watchConsole = () => (printed = (["log", "warn", "error", "info"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined)));

test("the binding: the catalog's Microsoft mail entry at Graph's address, exactly", () => {
  expect(providedKind({ catalogId: "microsoft-mail", url: GRAPH_URL })).toBe("microsoft-mail");
  expect(fixedDiscovery({ catalogId: "microsoft-mail", url: GRAPH_URL })?.authorizationServerUrl).toBe(MICROSOFT_ISSUER);
  for (const tool of [
    { catalogId: null, url: GRAPH_URL },
    { catalogId: "microsoft-365", url: GRAPH_URL },
    { catalogId: "gmail", url: GRAPH_URL },
    { catalogId: "microsoft-mail", url: LOOKALIKE },
    { catalogId: "microsoft-mail", url: `${GRAPH_URL}/` },
    { catalogId: "microsoft-mail", url: null },
    { catalogId: "toString", url: GRAPH_URL },
  ]) {
    expect(providedKind(tool)).toBeUndefined();
    expect(fixedDiscovery(tool)).toBeUndefined();
  }
});

test("connecting with the install's client: Microsoft's fixed endpoints, its secret to the token endpoint alone, its tokens to Graph alone", async () => {
  watchConsole();
  const s = await setup();
  expect(s.view).toMatchObject({ providedClient: true, enteredClientId: null, auth: "oauth" });
  const { url: started } = await call(router.tools.authorize, { id: s.id }, { context: s.ctx });
  const url = new URL(started);
  // Nothing is discovered: the browser is sent to Microsoft before any request.
  expect(s.ms.seen).toEqual([]);
  expect(url.origin + url.pathname).toBe(AUTHORIZE);
  expect(Object.fromEntries(url.searchParams)).toMatchObject({
    client_id: OPERATOR.client_id,
    scope: "Mail.ReadWrite Mail.Send offline_access User.Read",
    prompt: "select_account",
    code_challenge_method: "S256",
    redirect_uri: `${APP}/oauth/callback`,
  });
  expect(url.searchParams.has("resource")).toBe(false);
  expect(await finishToolAuthorization(s.ctx, s.ctx.ownerId, s.ms.signIn(started))).toEqual({ toolId: s.id, ok: true });
  const tool = await row(s);
  expect(tool.oauthStatus).toBe("connected");
  expect(tool.actions.map((a) => a.name)).toEqual(["search_messages", "get_message", "get_attachment", "create_draft", "send_message"]);
  const state = openState(s.ctx.secrets, s.id, tool.oauthSealed);
  expect(state.provided).toBe(OPERATOR.client_id);
  expect(JSON.stringify(state)).not.toContain(OPERATOR.client_secret);

  const search = await callAction(s, "search_messages", {});
  expect(search).toMatchObject({ ok: true, result: { isError: false, structured: { messages: [{ id: "m2", from: "Ada <ada@example.com>" }] } } });
  const next = search.result.structured?.next as string;
  expect(await callAction(s, "search_messages", { pageToken: next })).toMatchObject({ result: { structured: { messages: [{ id: "m1" }] } } });
  // A query searches every folder.
  expect(await callAction(s, "search_messages", { query: "older" })).toMatchObject({ result: { structured: { messages: [{ id: "m1" }] } } });
  // HTML bodies come as text: Graph is asked for it.
  expect(await callAction(s, "get_message", { id: "m1" })).toMatchObject({
    result: {
      structured: { isRead: true, body: 'Hello (outlook.body-content-type="text")', attachments: [{ id: "a1", name: "dot.png" }, { id: "a2" }, { id: "a3" }] },
    },
  });
  const file = await callAction(s, "get_attachment", { messageId: "m1", attachmentId: "a1" });
  expect(file).toMatchObject({ ok: true, result: { isError: false } });
  expect(file.result.files?.map((f) => [f.name, [...f.bytes]])).toEqual([["dot.png", [...PNG]]]);

  expect(carried(s.ms, OPERATOR.client_secret)).toEqual([TOKEN]);
  const bearers = s.ms.seen.filter((r) => r.authorization?.startsWith("Bearer"));
  expect(bearers.length).toBeGreaterThan(0);
  expect(bearers.every((r) => r.url.startsWith(`${GRAPH_URL}/`))).toBe(true);
});

test("an expired token is refreshed once at Microsoft and the call retried; a revoked consent asks to connect again", async () => {
  const s = await setup();
  await connect(s);
  s.ms.expire();
  expect(await callAction(s, "search_messages", {})).toMatchObject({ result: { isError: false } });
  expect(s.ms.seen.filter((r) => r.url === TOKEN)).toHaveLength(2);
  s.ms.revoke();
  expect(await callAction(s, "search_messages", {})).toMatchObject({ result: { isError: true, text: expect.stringMatching(/sign in again/) } });
  expect((await row(s)).oauthStatus).toBe("reauthorize");
});

test("Graph's own words never reach the agent, and a page token elsewhere gets no token", async () => {
  const s = await setup();
  await connect(s);
  const before = s.ms.seen.length;
  const gone = await callAction(s, "get_message", { id: "nope" });
  expect(gone).toMatchObject({ result: { isError: true, text: "Not found in this mailbox." } });
  for (const pageToken of [`${LOOKALIKE}/messages`, "https://evil.example/x", `${GRAPH_URL}.evil.example/x`, `${GRAPH_URL}/x\\..\\..\\..\\beta/me/messages`])
    expect(await callAction(s, "search_messages", { pageToken })).toMatchObject({
      result: { isError: true, text: "That page token isn't one of this mailbox's." },
    });
  // The message and its attachments are asked for together, in no set order.
  expect(s.ms.seen.slice(before).map((r) => new URL(r.url).pathname)).toEqual(
    expect.arrayContaining(["/v1.0/me/messages/nope", "/v1.0/me/messages/nope/attachments"]),
  );
  expect(s.ms.seen.length - before).toBe(2);
  expect(await callAction(s, "get_attachment", { messageId: "m1", attachmentId: "a2" })).toMatchObject({
    result: { isError: true, text: expect.stringMatching(/isn't a file/) },
  });
  expect(await callAction(s, "get_attachment", { messageId: "m1", attachmentId: "a3" })).toMatchObject({
    result: { isError: true, text: expect.stringMatching(/larger than 10 MiB/) },
  });
  expect(s.ms.seen.some((r) => r.url.endsWith("/a3/$value"))).toBe(false);
});

test("Graph's refusals, a busy Graph or an unreachable one are told in fixed words; `since` keeps only newer mail", async () => {
  const s = await setup();
  await connect(s);
  const said = async (id: string) => ((await callAction(s, "get_message", { id })).result as { text: string }).text;
  expect(await said("forbidden")).toMatch(/^Microsoft refused/);
  expect(await said("throttled")).toMatch(/^Microsoft is busy/);
  expect(await said("busy")).toMatch(/^Microsoft is busy/);
  expect(await said("down")).toBe("Microsoft couldn't be reached: try again in a moment.");
  expect(await callAction(s, "get_attachment", { messageId: "m1", attachmentId: "a4" })).toMatchObject({
    result: { isError: true, text: expect.stringMatching(/larger than 10 MiB/) },
  });
  const since = "2026-12-10T00:00:00Z";
  expect((await callAction(s, "search_messages", { since })).result.structured?.messages).toEqual([expect.objectContaining({ id: "m2" })]);
  expect(new URL(s.ms.seen.at(-1)!.url).searchParams.get("$filter")).toBe(`receivedDateTime ge ${new Date(since).toISOString()}`);
  expect((await callAction(s, "search_messages", { query: "older", since })).result.structured?.messages).toEqual([]);
});

test("a client the workspace enters signs in at the same fixed endpoints, and the install's is never sent", async () => {
  const s = await setup();
  const { url, done } = await connect(s, OWN);
  expect(url.origin + url.pathname).toBe(AUTHORIZE);
  expect(url.searchParams.get("client_id")).toBe(OWN.clientId);
  expect(done.ok).toBe(true);
  expect(carried(s.ms, OWN.clientSecret)).toEqual([TOKEN]);
  expect(carried(s.ms, OPERATOR.client_secret)).toEqual([]);
});

test("without the setting, the entry asks for a client of the workspace's own", async () => {
  const s = await setup(null);
  expect(s.view).toMatchObject({ providedClient: false });
  await expect(call(router.tools.authorize, { id: s.id }, { context: s.ctx })).rejects.toThrow(/supports neither client metadata documents nor registration/);
  expect(s.ms.seen).toEqual([]);
});

test("a look-alike address, or a custom tool at Graph's address, gets neither the install's client nor the in-process server", async () => {
  const s = await setup();
  await call(router.tools.update, { id: s.id, url: LOOKALIKE }, { context: s.ctx });
  expect(await call(router.tools.get, { id: s.id }, { context: s.ctx })).toMatchObject({ providedClient: false });
  await expect(call(router.tools.authorize, { id: s.id }, { context: s.ctx })).rejects.toThrow();
  const custom = await call(
    router.tools.create,
    { name: "Mail", url: GRAPH_URL, transport: "streamable-http", headers: {}, auth: "oauth" },
    { context: s.ctx },
  );
  expect(custom).toMatchObject({ providedClient: false });
  await expect(call(router.tools.authorize, { id: custom.id }, { context: s.ctx })).rejects.toThrow();
  expect(JSON.stringify(s.ms.seen)).not.toContain(OPERATOR.client_id);
  expect(carried(s.ms, OPERATOR.client_secret)).toEqual([]);
  // Neither reached Microsoft's sign-in.
  expect(s.ms.seen.some((r) => r.url.startsWith("https://login.microsoftonline.com/"))).toBe(false);
});

test("a refusal at Microsoft (an administrator's approval needed, or a cancel) is told in plain words", async () => {
  const s = await setup();
  const { url } = await call(router.tools.authorize, { id: s.id }, { context: s.ctx });
  const back = new URLSearchParams({
    error: "access_denied",
    error_subcode: "cancel",
    error_description: "AADSTS65004",
    state: new URL(url).searchParams.get("state")!,
  });
  expect(await finishToolAuthorization(s.ctx, s.ctx.ownerId, back)).toEqual({ toolId: s.id, ok: false });
  expect(storedText((await row(s)).actionsError!)).toMatchObject({ key: "tools.fail.microsoftRefused" });
  expect(s.ms.seen).toEqual([]);
});

test("drafts wait in the mailbox and run unasked; sending carries the whole message, keeps a copy in Sent, and asks by default", async () => {
  const s = await setup();
  await connect(s);
  const tool = await row(s);
  expect(defaultUnasked(tool)).toEqual(["search_messages", "get_message", "get_attachment", "create_draft"]);

  expect(await callAction(s, "create_draft", { to: ["ada@example.com"], subject: "Hi", body: "Hello" })).toMatchObject({
    result: { isError: false, structured: { id: "draft-1", draft: true } },
  });
  expect(await callAction(s, "create_draft", { replyToMessageId: "m1", body: "Thanks" })).toMatchObject({ result: { isError: false } });
  expect(await callAction(s, "send_message", { to: ["ada@example.com"], cc: ["bob@example.com"], subject: "Hi", body: "Hello" })).toMatchObject({
    result: { isError: false, structured: { sent: true } },
  });
  expect(await callAction(s, "send_message", { replyToMessageId: "m1", to: ["bob@example.com"], subject: "Re: Older", body: "Done" })).toMatchObject({
    result: { isError: false },
  });
  const ada = [{ emailAddress: { address: "ada@example.com" } }];
  const bob = [{ emailAddress: { address: "bob@example.com" } }];
  expect(s.ms.posted).toEqual([
    { path: "/messages", body: { subject: "Hi", toRecipients: ada, body: { contentType: "Text", content: "Hello" } } },
    // A draft reply keeps the original's subject, and quotes it under the text.
    { path: "/messages/m1/createReply", body: { comment: "Thanks" } },
    {
      path: "/sendMail",
      body: { message: { subject: "Hi", toRecipients: ada, ccRecipients: bob, body: { contentType: "Text", content: "Hello" } }, saveToSentItems: true },
    },
    // A reply sent is exactly the message approved, in one request: its addresses, subject and text, without quoting.
    { path: "/messages/m1/reply", body: { message: { subject: "Re: Older", toRecipients: bob, body: { contentType: "Text", content: "Done" } } } },
  ]);
});

test("a write Graph may have taken without an answer says so and where to look, never to try again", async () => {
  const s = await setup();
  await connect(s);
  const message = { to: ["ada@example.com"], subject: "Hi", body: "Hello" };
  const said = async (action: string) => (await callAction(s, action, message)).result;
  // Marked unanswered too: the call's record says its outcome is unknown (`tool_effects`).
  const sent = { isError: true, unanswered: true, text: "Microsoft didn't confirm: the message may have been sent. Check Sent Items before sending it again." };
  const saved = { isError: true, unanswered: true, text: "Microsoft didn't confirm: the draft may have been saved. Check Drafts before saving it again." };
  for (const how of ["lost", 500, 503] as const) {
    s.ms.answer(how);
    expect(await said("send_message")).toEqual(sent);
    expect(await said("create_draft")).toEqual(saved);
  }
  s.ms.answer("cut");
  expect(await said("create_draft")).toEqual(saved);
  // Lost on the second try, after the token was refreshed: the sign-in isn't what failed.
  s.ms.answer("lost");
  s.ms.expire();
  expect(await said("send_message")).toEqual(sent);
  // One Graph turned away wasn't taken.
  s.ms.answer(429);
  expect(await said("send_message")).toEqual({ isError: true, text: "Microsoft is busy: try again in a moment." });
});

test("a write Graph takes and never answers says so before the call's own deadline", async () => {
  const s = await setup();
  await connect(s);
  s.ms.answer("never");
  const message = { to: ["ada@example.com"], subject: "Hi", body: "Hello" };
  // Every deadline a hundred times shorter, in the same order. Rounded: the call's is what is left of it (`left()`), 299999 ms
  // once a millisecond has passed, and a delay that isn't whole throws.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const shorter = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(Math.ceil(ms / 100)));
  try {
    expect(await callAction(s, "send_message", message)).toMatchObject({ result: { isError: true, text: expect.stringContaining("Check Sent Items") } });
    expect(await callAction(s, "create_draft", message)).toMatchObject({ result: { isError: true, text: expect.stringContaining("Check Drafts") } });
  } finally {
    shorter.mockRestore();
  }
  expect(s.ms.posted.map((p) => p.path)).toEqual(["/sendMail", "/messages"]);
});

test("a new message needs an address, and a malformed one is refused before Graph is asked", async () => {
  const s = await setup();
  await connect(s);
  const before = s.ms.seen.length;
  expect(await callAction(s, "create_draft", { body: "Hello" })).toMatchObject({ result: { isError: true, text: "Give at least one address in `to`." } });
  // Sending names every address and the subject, a reply's too: nothing Graph would pick from the original.
  expect(await callAction(s, "send_message", { replyToMessageId: "m1", subject: "Re", body: "Hello" })).toMatchObject({ result: { isError: true } });
  expect(await callAction(s, "send_message", { to: ["ada@example.com"], body: "Hello" })).toMatchObject({ result: { isError: true } });
  expect(await callAction(s, "create_draft", { to: ["not an address"], body: "Hello" })).toMatchObject({ result: { isError: true } });
  expect(await callAction(s, "send_message", { replyToMessageId: "gone", to: ["ada@example.com"], subject: "Re", body: "Hi" })).toMatchObject({
    result: { isError: true, text: "Not found in this mailbox." },
  });
  expect(s.ms.posted).toEqual([]);
  expect(s.ms.seen.slice(before).map((r) => new URL(r.url).pathname)).toEqual(["/v1.0/me/messages/gone/reply"]);
});

test.each([
  ["microsoft-mail", "/v1.0/me?$select=id", "Mail.ReadWrite Mail.Send offline_access User.Read", { id: "user-eve" }],
  ["microsoft-calendar", "/v1.0/me/calendar?$select=owner", "Calendars.ReadWrite offline_access", { address: "eve@example.com" }],
])("a private %s account signed in to again is told apart by what Graph says of it, once per sign-in, with no scope more", async (entry, path, scope, eve) => {
  const { ms, ctx, id } = await setup(undefined, entry);
  const asked = () => ms.seen.filter((r) => r.url === `https://graph.microsoft.com${path}`).length;
  const signIn = async () => {
    const { url, toolId } = await call(router.tools.connect, { id, account: "private" }, { context: ctx });
    expect(new URL(url).searchParams.get("scope")).toBe(scope);
    expect(await finishToolAuthorization(ctx, ctx.ownerId, ms.signIn(url))).toMatchObject({ ok: true });
    const [own] = await ctx.db.select().from(toolSignIns);
    return [own!.id, (await call(router.tools.get, { id: toolId }, { context: ctx })).mine?.renewed];
  };
  const again = async () => {
    await ctx.db.update(toolSignIns).set({ oauthStatus: "reauthorize" });
    return signIn();
  };
  const [first] = await signIn();
  expect(asked()).toBe(1);
  expect(await again()).toEqual([first, "kept"]);
  Object.assign(ms.person, eve);
  const [other, said] = await again();
  expect([other === first, said]).toEqual([false, "ended"]);
  expect(asked()).toBe(3);
});
