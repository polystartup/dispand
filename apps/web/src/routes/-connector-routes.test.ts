import { memoryRateLimits } from "@dispand/domain";
import { expect, test, vi } from "vitest";

// `/mcp` and its protected resource metadata, as the app serves them: from the app's own URL.
const handler = vi.fn(async () => new Response("better-auth"));
const secrets = vi.hoisted(() => ({ seal: (plain: string) => `sealed.${Buffer.from(plain).toString("base64url")}`, open: () => "{}" }));
vi.mock("../server/app.ts", () => ({ getApp: async () => ({ rateLimits: memoryRateLimits(), appUrl: "https://dispand.test", auth: { handler }, secrets }) }));

type Handler = (ctx: { request: Request }) => Promise<Response>;
const handlersOf = (route: unknown) => (route as { options: { server: { handlers: Record<string, Handler> } } }).options.server.handlers;

test("/mcp answers a request without a token with the sign-in 401, and its metadata names the app's /mcp", async () => {
  const { Route: Mcp } = await import("./mcp/index.ts");
  const { Route: Metadata } = await import("./[.]well-known/oauth-protected-resource/mcp.ts");
  for (const method of ["GET", "POST", "DELETE"]) {
    const response = await handlersOf(Mcp)[method]!({ request: new Request("https://dispand.test/mcp", { method }) });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('resource_metadata="https://dispand.test/.well-known/oauth-protected-resource/mcp"');
  }
  const metadata = await handlersOf(Metadata).GET!({ request: new Request("https://dispand.test/.well-known/oauth-protected-resource/mcp") });
  expect(((await metadata.json()) as { resource: string }).resource).toBe("https://dispand.test/mcp");
});

test("Better Auth's routes are served through the authorization server's gate", async () => {
  const { Route: Auth } = await import("./api/auth.$.ts");
  const refused = await handlersOf(Auth).GET!({ request: new Request("https://dispand.test/api/auth/oauth2/authorize?client_id=x") });
  expect(refused.status).toBe(404);
  expect(handler).not.toHaveBeenCalled();
  const session = await handlersOf(Auth).GET!({ request: new Request("https://dispand.test/api/auth/get-session") });
  expect(await session.text()).toBe("better-auth");
});

const authorizeUrl = (over: Record<string, string> = {}) =>
  `https://dispand.test/connect/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
    redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    code_challenge: "c".repeat(43),
    code_challenge_method: "S256",
    state: "host-state",
    resource: "https://dispand.test/mcp",
    ...over,
  }).toString()}`;

test("authorize keeps a well-shaped request in its own cookie and goes to its page; a malformed one stays on Dispand's page", async () => {
  const { Route: Authorize } = await import("./connect/authorize.ts");
  const kept = await handlersOf(Authorize).GET!({ request: new Request(authorizeUrl()) });
  expect(kept.status).toBe(302);
  const handle = /^\/connect\/([A-Za-z0-9_-]{22})$/.exec(kept.headers.get("location")!)?.[1];
  expect(handle).toBeDefined();
  const cookies = kept.headers.getSetCookie();
  expect(cookies).toHaveLength(1);
  expect(cookies[0]!.startsWith(`dispand_connect_${handle}=sealed.`)).toBe(true);
  expect(cookies[0]!.split(";")[0]!.length).toBeGreaterThan(`dispand_connect_${handle}=sealed.`.length);
  expect(cookies[0]!.endsWith("; Path=/connect; Max-Age=3600; HttpOnly; SameSite=Lax; Secure")).toBe(true);

  const refused = await handlersOf(Authorize).GET!({ request: new Request(authorizeUrl({ state: "s".repeat(513) })) });
  expect(refused.status).toBe(400);
  expect(refused.headers.get("location")).toBeNull();
  expect(refused.headers.getSetCookie()).toEqual([]);
  expect(await refused.text()).toContain("This connection request can't be used.");
});

test("a press from another site, or not as JSON, is refused before anything is read", async () => {
  const { Route: Request_ } = await import("./connect/request.$handle.ts");
  const press = (headers: Record<string, string>, body: string) =>
    handlersOf(Request_).POST!({
      request: new Request(`https://dispand.test/connect/request/${"h".repeat(22)}`, { method: "POST", headers, body }),
      params: { handle: "h".repeat(22) },
    } as never);
  const crossSite = await press({ "content-type": "application/json", origin: "https://attacker.example" }, JSON.stringify({ workspaceId: "ws_1" }));
  expect(crossSite.status).toBe(403);
  expect(await crossSite.json()).toEqual({ refused: "origin" });
  const asForm = await press({ "content-type": "application/x-www-form-urlencoded", origin: "https://dispand.test" }, "workspaceId=ws_1");
  expect(asForm.status).toBe(415);
});

test("the page's calls for a request this browser doesn't hold find nothing", async () => {
  const { Route: Request_ } = await import("./connect/request.$handle.ts");
  const handle = "h".repeat(22);
  const url = `https://dispand.test/connect/request/${handle}`;
  const view = await handlersOf(Request_).GET!({ request: new Request(url), params: { handle } } as never);
  expect(await view.json()).toEqual({ state: "lost" });
  const headers = { "content-type": "application/json", origin: "https://dispand.test" };
  const pressed = await handlersOf(Request_).POST!({
    request: new Request(url, { method: "POST", headers, body: JSON.stringify({ cancel: true }) }),
    params: { handle },
  } as never);
  expect(pressed.status).toBe(409);
  expect(await pressed.json()).toEqual({ refused: "lost" });
  const unclear = await handlersOf(Request_).POST!({
    request: new Request(url, { method: "POST", headers, body: JSON.stringify({ workspaceId: 1 }) }),
    params: { handle },
  } as never);
  expect(unclear.status).toBe(400);
});
