import { router } from "@dispand/domain";
import { emptyContext, ownerContext } from "@dispand/domain/test-support";
import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { createRpcHandler, handleRpc, STREAM_HEARTBEAT_MS } from "./rpc.ts";

const body = { json: { name: "Ada", email: "ada@example.com", password: "correct horse battery", setupCode: "test-setup-code-0123456789" } };

function post(headers: Record<string, string>, content: string, contentType: string, procedure = "setup") {
  return new Request(`http://localhost:3000/api/rpc/auth/${procedure}`, {
    method: "POST",
    headers: { origin: "http://evil.example", "content-type": contentType, ...headers },
    body: content,
  });
}

test("a cross-origin form-style request is refused and creates no owner", async () => {
  const app = await emptyContext();
  const res = await handleRpc(post({}, JSON.stringify(body), "text/plain"), app);
  expect(res.status).toBe(403);
  const status = await handleRpc(post({ "x-csrf-token": "orpc" }, "{}", "application/json", "status"), app).then((r) => r.json());
  expect(status).toMatchObject({ json: { needsSetup: true } }); // the refused request created nothing
});

test("with setup turned off, the setup call is refused and the status never sends the web app to the setup screen", async () => {
  const app = { ...(await emptyContext()), setup: false };
  const csrf = { "x-csrf-token": "orpc", origin: "http://localhost:3000" };
  expect((await handleRpc(post(csrf, JSON.stringify(body), "application/json"), app)).status).toBe(403);
  const status = await handleRpc(post(csrf, "{}", "application/json", "status"), app).then((r) => r.json());
  expect(status).toMatchObject({ json: { needsSetup: false } });
});

test("a request with the client's CSRF header works", async () => {
  const app = await emptyContext();
  const res = await handleRpc(post({ "x-csrf-token": "orpc" }, JSON.stringify(body), "application/json"), app);
  expect(res.status).toBe(200);
  const again = await handleRpc(post({ "x-csrf-token": "orpc" }, JSON.stringify(body), "application/json"), app);
  expect(again.status).toBe(403);
});

test("wrong setup codes are counted by X-Real-IP, whatever X-Forwarded-For says: the sixth try is refused with 429, the right code too", async () => {
  const app = await emptyContext();
  const attempt = (setupCode: string, forwardedFor: string) =>
    handleRpc(
      post(
        { "x-csrf-token": "orpc", origin: "http://localhost:3000", "x-real-ip": "203.0.113.9", "x-forwarded-for": forwardedFor },
        JSON.stringify({ json: { ...body.json, setupCode } }),
        "application/json",
      ),
      app,
    );
  for (let i = 0; i < 5; i++) expect((await attempt("wrong-code-wrong-code", `198.51.100.${i}`)).status).toBe(403);
  expect((await attempt(body.json.setupCode, "198.51.100.99")).status).toBe(429);
});

test("an idle stream sends a heartbeat comment, well within a proxy's read timeout", async () => {
  expect(STREAM_HEARTBEAT_MS).toBeLessThanOrEqual(30_000);
  const app = await emptyContext();
  const csrf = { "x-csrf-token": "orpc", origin: "http://localhost:3000" };
  expect((await handleRpc(post(csrf, JSON.stringify(body), "application/json"), app)).status).toBe(200);
  const signIn = await app.auth.api.signInEmail({ body: { email: "ada@example.com", password: "correct horse battery" }, returnHeaders: true });
  const cookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const abort = new AbortController();
  const res = await handleRpc(
    new Request("http://localhost:3000/api/rpc/questions/stream", {
      method: "POST",
      headers: { ...csrf, cookie, "content-type": "application/json" },
      body: "{}",
      signal: abort.signal,
    }),
    app,
    createRpcHandler(50),
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("x-accel-buffering")).toBe("no");
  expect(res.headers.get("cache-control")).toContain("no-transform");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + 2000;
  // The first event (the pending count), then nothing happens: comments keep the stream alive.
  while (Date.now() < deadline && (text.match(/^:.*$/gm)?.length ?? 0) < 3) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  abort.abort();
  await reader.cancel().catch(() => {});
  expect(text).toMatch(/^event: message$/m);
  expect(text.match(/^:.*$/gm)?.length ?? 0).toBeGreaterThanOrEqual(3);
});

test("every API response names the build, for open tabs to compare", async () => {
  const app = await emptyContext();
  const res = await handleRpc(post({ "x-csrf-token": "orpc" }, "{}", "application/json", "status"), app);
  expect(res.headers.get("dispand-build")).toBe("development");
});

test("the 404 of a procedure that no longer exists names the build too", async () => {
  const res = await handleRpc(post({ "x-csrf-token": "orpc" }, "{}", "application/json", "gone"), await emptyContext());
  expect(res.status).toBe(404);
  expect(res.headers.get("dispand-build")).toBe("development");
});

test("an access token is no session: with one alone, a member's procedure answers as with nothing", async () => {
  const owner = await ownerContext();
  const { token } = await call(router.accessTokens.create, { name: "Export", days: 30, groups: ["jobs"] }, { context: owner });
  const agents = (headers: Record<string, string>) =>
    handleRpc(
      new Request("http://localhost:3000/api/rpc/agents/list", {
        method: "POST",
        headers: { "x-csrf-token": "orpc", origin: "http://localhost:3000", "content-type": "application/json", ...headers },
        body: "{}",
      }),
      owner,
    );
  expect((await agents({ cookie: owner.headers.get("cookie")! })).status).toBe(200);
  const [bare, withToken] = [await agents({}), await agents({ authorization: `Bearer ${token}` })];
  expect(bare.status).toBe(401);
  expect(withToken.status).toBe(401);
  expect(await withToken.json()).toEqual(await bare.json());
});
