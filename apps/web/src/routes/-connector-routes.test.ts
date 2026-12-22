import { memoryRateLimits } from "@dispand/domain";
import { expect, test, vi } from "vitest";

// `/mcp` and its protected resource metadata, as the app serves them: from the app's own URL.
const handler = vi.fn(async () => new Response("better-auth"));
vi.mock("../server/app.ts", () => ({ getApp: async () => ({ rateLimits: memoryRateLimits(), appUrl: "https://dispand.test", auth: { handler } }) }));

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
