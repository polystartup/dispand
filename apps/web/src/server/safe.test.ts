import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ORPCError, os } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { redirect } from "@tanstack/react-router";
import { afterEach, expect, test, vi } from "vitest";
import { startTelemetry, stopTelemetry } from "@dispand/domain";
import { safe } from "./safe.ts";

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

test("unexpected errors are logged without their words and replaced by a generic one", async () => {
  startTelemetry({ console: true });
  const printed: unknown[] = [];
  for (const method of ["log", "info", "warn", "error", "dir"] as const)
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void printed.push(...args));
  for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation((chunk) => (printed.push(String(chunk)), true));
  const run = safe(async () => {
    // A failed query's message holds its parameters: a session token here.
    throw new Error('Failed query: select * from "session" where "token" = $1\nparams: tok_SECRET_0123456789');
  });
  const error = await run().catch((e: unknown) => e);
  vi.restoreAllMocks();
  expect(error).toEqual(new Error("Something went wrong"));
  expect(String((error as Error).message)).not.toMatch(/query|select|user/i);
  const out = printed.map((p) => (p instanceof Error ? `${p.stack}` : typeof p === "object" ? JSON.stringify(p) : String(p))).join(" ");
  expect(logError).toHaveBeenCalledWith("server function failed", expect.any(Error));
  expect(out).toContain("server function failed");
  expect(out).not.toContain("tok_SECRET");
  expect(out).not.toContain("Failed query");
});

test("redirects and client-facing API errors pass through", async () => {
  const to = redirect({ to: "/login" });
  await expect(
    safe(async () => {
      throw to;
    })(),
  ).rejects.toBe(to);
  const forbidden = new ORPCError("FORBIDDEN");
  await expect(safe(async () => Promise.reject(forbidden))()).rejects.toBe(forbidden);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(safe(async () => Promise.reject(new ORPCError("INTERNAL_SERVER_ERROR", { message: "db at 10.0.0.5" })))()).rejects.toThrow(
    "Something went wrong",
  );
});

test("every createServerFn handler goes through safe()", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [],
    );
  const offenders: string[] = [];
  let found = 0;
  for (const file of files(join(import.meta.dirname, ".."))) {
    const text = readFileSync(file, "utf8");
    if (!text.includes("createServerFn(") || file.endsWith("safe.ts")) continue;
    const handlers = text.match(/\.handler\(/g)?.length ?? 0;
    const wrapped = text.match(/\.handler\(\s*safe\(/g)?.length ?? 0;
    found += handlers;
    if (handlers !== wrapped) offenders.push(file);
  }
  expect(found).toBeGreaterThan(0);
  expect(offenders).toEqual([]);
});

test("oRPC hides the message of a plain Error", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const handler = new RPCHandler({
    boom: os.handler(() => {
      throw new Error('Failed query: select count(*) from "user"');
    }),
  });
  const { response } = await handler.handle(
    new Request("http://localhost/api/rpc/boom", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
    { prefix: "/api/rpc", context: {} },
  );
  expect(response?.status).toBe(500);
  const text = await response!.text();
  expect(text).toContain("INTERNAL_SERVER_ERROR");
  expect(text).not.toMatch(/query|select|user"/i);
});
