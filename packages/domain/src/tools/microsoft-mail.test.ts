import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import { tools } from "../db/schema.ts";
import { storedText } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { defaultUnasked } from "./catalog.ts";
import { InstalledTools } from "./executor.ts";
import { graphMailServer, MAX_ATTACHMENT_BYTES } from "./graph-mail.ts";
import { createMcpConnector } from "./mcp.ts";
import { finishToolAuthorization } from "./oauth.ts";
import { fixedDiscovery, GRAPH_URL, MICROSOFT_ISSUER, providedKind, type ProvidedClient } from "./oauth-provider.ts";
import { openState } from "./oauth-store.ts";

// Made-up clients and mailbox: no real Microsoft account is reached.
const OPERATOR: ProvidedClient = { client_id: "00000000-1111-2222-3333-444444444444", client_secret: "operator-s3cret-value" };
const OWN = { clientId: "55555555-6666-7777-8888-999999999999", clientSecret: "own-s3cret-value" };
const CLIENTS = new Map([
  [OPERATOR.client_id, OPERATOR.client_secret],
  [OWN.clientId, OWN.clientSecret],
]);
const AUTHORIZE = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
const TOKEN = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const APP = "https://dispand.test";
/** Bytes that aren't valid UTF-8, as a real file's are: they must reach the agent unchanged. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff]);
const LOOKALIKE = "https://graph.microsoft.com.evil.example/v1.0/me";

type Seen = { url: string; body: string; authorization: string | null };

/** Microsoft's identity platform and Graph, answered in process at their real addresses (never reached). */
function fakeMicrosoft() {
  const seen: Seen[] = [];
  const posted: { path: string; body: unknown }[] = [];
  const codes = new Map<string, string>();
  const access = new Set<string>();
  const refresh = new Map<string, string>();
  /** What becomes of a write Graph took: its answer is lost on the way, or an error comes instead. */
  let answers: "well" | "lost" | "cut" | "never" | number = "well";
  let n = 0;
  const messages = [
    { id: "m2", subject: "Newer", receivedDateTime: "2026-12-20T10:00:00Z", from: { emailAddress: { name: "Ada", address: "ada@example.com" } } },
    { id: "m1", subject: "Older", receivedDateTime: "2026-12-01T10:00:00Z", from: { emailAddress: { address: "bob@example.com" } } },
  ];
  const attachments = [
    { "@odata.type": "#microsoft.graph.fileAttachment", id: "a1", name: "dot.png", contentType: "image/png", size: 5, isInline: false },
    { "@odata.type": "#microsoft.graph.itemAttachment", id: "a2", name: "Forwarded", contentType: null, size: 900, isInline: false },
    {
      "@odata.type": "#microsoft.graph.fileAttachment",
      id: "a3",
      name: "big.bin",
      contentType: "application/octet-stream",
      size: MAX_ATTACHMENT_BYTES + 1,
      isInline: false,
    },
  ];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const body = req.method === "POST" ? await req.clone().text() : "";
    seen.push({ url: req.url, body, authorization: req.headers.get("authorization") });
    const url = new URL(req.url);
    if (req.url === TOKEN) {
      const form = new URLSearchParams(body);
      const [id, secret] = [form.get("client_id"), form.get("client_secret")];
      if (!id || CLIENTS.get(id) !== secret) return Response.json({ error: "invalid_client", error_description: "AADSTS7000215: bad secret" }, { status: 401 });
      // Microsoft's v2.0 endpoint refuses a resource indicator.
      if (form.has("resource")) return Response.json({ error: "invalid_request" }, { status: 400 });
      const grant = form.get("grant_type") === "authorization_code" ? codes.get(form.get("code") ?? "") : refresh.get(form.get("refresh_token") ?? "");
      if (grant !== id) return Response.json({ error: "invalid_grant", error_description: "AADSTS70000: consent revoked" }, { status: 400 });
      n++;
      const [accessToken, refreshToken] = [`at-${n}`, `rt-${n}`];
      access.add(accessToken);
      refresh.set(refreshToken, id);
      return Response.json({
        token_type: "Bearer",
        scope: "Mail.ReadWrite Mail.Send User.Read",
        expires_in: 3600,
        // The fake's own throwaway tokens (a Semgrep hard-coded-token false positive).
        // nosemgrep
        access_token: accessToken,
        // nosemgrep
        refresh_token: refreshToken,
        id_token: "x.y.z",
      });
    }
    if (url.origin === "https://graph.microsoft.com" && url.pathname.startsWith("/v1.0/me/")) {
      const token = req.headers.get("authorization")?.replace(/^Bearer /, "");
      if (!token || !access.has(token))
        return Response.json({ error: { code: "InvalidAuthenticationToken", message: `token ${token} expired` } }, { status: 401 });
      const path = url.pathname.slice("/v1.0/me".length);
      if (req.method === "POST") {
        const known = ["/messages", "/messages/m1/createReply", "/messages/m1/reply", "/sendMail"];
        if (!known.includes(path)) return Response.json({ error: { code: "ErrorItemNotFound", message: "nope" } }, { status: 404 });
        if (answers !== 429) posted.push({ path, body: JSON.parse(body) as unknown });
        if (answers === "lost") throw new TypeError("fetch failed: other side closed");
        if (answers === "never") return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
        if (answers === "cut") return new Response('{"id":', { status: 201 });
        if (typeof answers === "number") return Response.json({ error: { code: "x" } }, { status: answers });
        return path.endsWith("/reply") || path === "/sendMail"
          ? new Response(null, { status: 202 })
          : Response.json({ id: `draft-${posted.length}` }, { status: 201 });
      }
      if (path === "/messages" && url.searchParams.get("$search") === '"older"') return Response.json({ value: [messages[1]] });
      if (path === "/mailFolders/inbox/messages") {
        if (url.searchParams.get("$skiptoken") === "2") return Response.json({ value: [messages[1]] });
        return Response.json({ value: [messages[0]], "@odata.nextLink": `${GRAPH_URL}/mailFolders/inbox/messages?$skiptoken=2` });
      }
      if (path === "/messages/m1")
        return Response.json({
          ...messages[1],
          isRead: url.searchParams.get("$select")?.includes("isRead"),
          body: { contentType: "text", content: `Hello (${req.headers.get("prefer")})` },
        });
      if (path === "/messages/m1/attachments") return Response.json({ value: attachments });
      const attachment = attachments.find((a) => path === `/messages/m1/attachments/${a.id}`);
      if (attachment) return Response.json(attachment);
      if (path === "/messages/m1/attachments/a1/$value") return new Response(PNG, { headers: { "content-type": "image/png" } });
      // An attachment whose bytes outgrow what its metadata said.
      if (path === "/messages/m1/attachments/a4") return Response.json({ ...attachments[0], id: "a4" });
      if (path === "/messages/m1/attachments/a4/$value") return new Response(new Uint8Array(MAX_ATTACHMENT_BYTES + 1));
      // The message and its attachments are asked for together: both answer alike, or the first answer would win a race.
      const [, , failing] = path.split("/");
      const status = { forbidden: 403, throttled: 429, busy: 503 }[failing ?? ""];
      if (status) return Response.json({ error: { code: "x", message: `secret detail ${token}` } }, { status });
      if (failing === "down") throw new TypeError(`fetch failed: secret detail ${token}`);
      return Response.json({ error: { code: "ErrorItemNotFound", message: `secret detail ${token}` } }, { status: 404 });
    }
    return new Response("not found", { status: 404 });
  };
  return {
    fetch,
    seen,
    posted,
    answer: (how: typeof answers) => (answers = how),
    expire: () => access.clear(),
    revoke: () => (access.clear(), refresh.clear()),
    /** The person's browser at Microsoft: signs in, and comes back with a code for the client asked for. */
    signIn(authorizationUrl: string) {
      const asked = new URL(authorizationUrl);
      const code = `code-${++n}`;
      codes.set(code, asked.searchParams.get("client_id")!);
      return new URLSearchParams({ code, state: asked.searchParams.get("state")!, session_state: "s" });
    },
  };
}

type Microsoft = ReturnType<typeof fakeMicrosoft>;

const connector = (ms: Microsoft, client: ProvidedClient | null = OPERATOR) =>
  createMcpConnector({ appUrl: APP, fetch: ms.fetch, inProcess: [graphMailServer()], ...(client ? { microsoftClient: client } : {}) });

async function setup(client: ProvidedClient | null = OPERATOR) {
  const ms = fakeMicrosoft();
  const ctx = { ...(await ownerContext()), tools: connector(ms, client) };
  const installed = await call(router.tools.installFromCatalog, { catalogId: "microsoft-mail", settings: {} }, { context: ctx });
  if (!("tool" in installed)) throw new Error("expected a tool");
  return { ms, ctx, id: installed.tool.id, view: installed.tool };
}

type Setup = Awaited<ReturnType<typeof setup>>;

const row = async ({ ctx, id }: Pick<Setup, "ctx" | "id">) => (await ctx.db.select().from(tools).where(eq(tools.id, id)))[0]!;

async function connect(s: Setup, client?: typeof OWN) {
  const { url } = await call(router.tools.authorize, { id: s.id, ...(client ? { client } : {}) }, { context: s.ctx });
  return { url: new URL(url), done: await finishToolAuthorization(s.ctx, s.ctx.ownerId, s.ms.signIn(url)) };
}

/** A call that reached the server; its result may still be the server's refusal (`isError`). */
async function callAction(s: Setup, action: string, args: Record<string, unknown>) {
  const called = await new InstalledTools(s.ctx.db, s.ctx.secrets, s.ctx.tools).call(await row(s), action, args, new AbortController().signal);
  if (!called.ok) throw new Error(JSON.stringify(storedText(called.error)));
  return called;
}

/** Where a secret went: the address of every request that carried it. */
const carried = (ms: Microsoft, secret: string) => ms.seen.filter((r) => r.body.includes(secret) || r.authorization?.includes(secret)).map((r) => r.url);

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
  for (const pageToken of [`${LOOKALIKE}/messages`, "https://evil.example/x", `${GRAPH_URL}.evil.example/x`])
    expect(await callAction(s, "search_messages", { pageToken })).toMatchObject({
      result: { isError: true, text: "That page token isn't one of this mailbox's." },
    });
  expect(s.ms.seen.slice(before).map((r) => new URL(r.url).pathname)).toEqual(["/v1.0/me/messages/nope", "/v1.0/me/messages/nope/attachments"]);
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
  expect(await callAction(s, "create_draft", { replyToMessageId: "m1", body: "Thanks", subject: "ignored" })).toMatchObject({ result: { isError: false } });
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
  const sent = { isError: true, text: "Microsoft didn't confirm: the message may have been sent. Check Sent Items before sending it again." };
  const saved = { isError: true, text: "Microsoft didn't confirm: the draft may have been saved. Check Drafts before saving it again." };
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
  // Every deadline a hundred times shorter, in the same order.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const shorter = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms / 100));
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
