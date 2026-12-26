import { expect, test, vi } from "vitest";

const app = { db: "the app's db" };
const handleApi = vi.fn(async () => new Response("{}"));
vi.mock("@dispand/domain", () => ({ handleApi }));
vi.mock("./app.ts", () => ({ getApp: async () => app }));
const { Route } = await import("../routes/api/v1.$.ts");

test("every request to /api/v1/*, whatever its method, goes to the read API with the app, never to a page", async () => {
  const handlers = Route.options.server!.handlers as { ANY: (ctx: unknown) => Promise<Response> };
  expect(Object.keys(handlers)).toEqual(["ANY"]);
  for (const method of ["GET", "POST"]) {
    const request = new Request("http://localhost/api/v1/tables", { method });
    expect((await handlers.ANY({ request })).status).toBe(200);
    expect(handleApi).toHaveBeenLastCalledWith(request, app);
  }
});
