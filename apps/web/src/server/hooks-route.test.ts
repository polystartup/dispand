import { expect, test, vi } from "vitest";

const handleWebhook = vi.fn(async () => new Response(null, { status: 202 }));
vi.mock("./webhooks.ts", () => ({ handleWebhook }));
vi.mock("./app.ts", () => ({ getApp: async () => ({ db: "the app's db", secrets: "the secret box" }) }));
const { Route } = await import("../routes/hooks/$secret.ts");

test("POST /hooks/<secret> hands the request, the app's database and secret box, and the secret to the webhook handler", async () => {
  const request = new Request("http://localhost/hooks/abc", { method: "POST", body: "{}" });
  const post = (Route.options.server!.handlers as { POST: (ctx: unknown) => Promise<Response> }).POST;
  const response = await post({ request, params: { secret: "abc" } });
  expect(response.status).toBe(202);
  expect(handleWebhook).toHaveBeenCalledWith(request, "the app's db", "the secret box", "abc");
});
