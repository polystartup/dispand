import { afterEach, expect, test, vi } from "vitest";
import { startTelemetry, stopTelemetry } from "@dispand/domain";

// What a route throws, as Better Auth's handler throws a failed query: its message, cause and stack hold the parameters.
const SECRET = "tok_0123456789abcdefSECRET";
let thrown: unknown;
// Start's own handler throws it, inside Start's real `createServerEntry`, whose catch would print it.
vi.mock("@tanstack/react-start/server", async (actual) => ({
  ...(await actual<typeof import("@tanstack/react-start/server")>()),
  createStartHandler: () => async () => {
    throw thrown;
  },
}));

const logError = vi.hoisted(() => vi.fn());
// Calls through, so the output checks see what the real logger prints.
vi.mock("@dispand/domain", async (actual) => {
  const domain = await actual<typeof import("@dispand/domain")>();
  return { ...domain, logError: logError.mockImplementation(domain.logError) };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await stopTelemetry();
});

/** Everything printed while `run` runs: the console's methods and both streams. */
async function printed<T>(run: () => T): Promise<{ out: string; result: Awaited<T> }> {
  const out: string[] = [];
  const keep = (...args: unknown[]) =>
    void out.push(args.map((a) => (a instanceof Error ? `${a.stack} ${String(a.cause)}` : typeof a === "object" ? JSON.stringify(a) : String(a))).join(" "));
  for (const method of ["log", "info", "warn", "error", "debug", "dir"] as const) vi.spyOn(console, method).mockImplementation(keep);
  for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => (keep(String(chunk)), true));
  const result = await run();
  vi.restoreAllMocks();
  return { out: out.join("\n"), result };
}

test("an error a route throws is answered 500 and logged without its message, cause or stack", async () => {
  const { default: entry } = await import("../server.ts");
  thrown = Object.assign(new Error(`Failed query: select "session"."id" where "token" = $1\nparams: ${SECRET}`), {
    cause: Object.assign(new Error(`relation "session" does not exist (${SECRET})`), { code: "42P01" }),
  });
  startTelemetry({ console: true });
  const { out, result } = await printed(() => entry.fetch(new Request("https://dispand.test/api/auth/get-session")));
  expect(result.status).toBe(500);
  expect(logError).toHaveBeenCalledWith("request failed", thrown);
  expect(out).toContain("request failed");
  expect(out).not.toContain(SECRET);
  expect(out).not.toContain("Failed query");
});

test("a thrown Response or an error with an HTTP status is still Start's to answer", async () => {
  const { default: entry } = await import("../server.ts");
  thrown = new Response("gone", { status: 410 });
  expect((await entry.fetch(new Request("https://dispand.test/x"))).status).toBe(410);
  thrown = Object.assign(new Error("not here"), { status: 404 });
  expect((await printed(() => entry.fetch(new Request("https://dispand.test/x")))).result.status).toBe(404);
});
