import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { call } from "@orpc/server";
import { PROTOCOL_VERSION } from "@dispand/runner-protocol";
import { type SQL, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { WebSocket } from "ws";
import { runs, stepRuns } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { upgradeRunner } from "../runners/upgrade.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { ownerContext, pairRunner } from "../runners/test-support.ts";

// A frame of the Browser's live view goes from the runner's connection to whoever watches and nowhere else
// (docs/security/sessions.md, "Watching it live"): after a watched session, neither its bytes nor its origin is in any
// table, in telemetry or in anything printed.

// The frame as it comes, base64 (a JPEG's start, then a mark of its own), and its origin.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from("frame bytes of a watched browser")]).toString("base64");
const MARK = JPEG.slice(4, 24);
const ORIGIN = "https://frame-origin.example";

/** Everything printed while the test runs: the console's methods and both streams. */
function printed(): () => string {
  const out: string[] = [];
  const keep = (...args: unknown[]) =>
    void out.push(args.map((a) => (typeof a === "string" ? a : a instanceof Error ? `${a.stack}` : JSON.stringify(a))).join(" "));
  for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation(keep);
  for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => (keep(String(chunk)), true));
  onTestFinished(() => void vi.restoreAllMocks());
  return () => out.join("\n");
}

test("a watched Browser's frames are stored nowhere, logged nowhere and in no telemetry", async () => {
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const context = await ownerContext();
  const { runnerId, token } = await pairRunner(context, "Workstation");
  const server = createServer();
  server.on("upgrade", (req, socket, head) => upgradeRunner(req, socket, head, async () => context.hub));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/runner/ws`, {
    headers: { authorization: `Bearer ${token}`, "dispand-protocol": String(PROTOCOL_VERSION) },
  });
  onTestFinished(() => (ws.terminate(), void server.close()));
  await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
  const received: { type: string }[] = [];
  ws.on("message", (data) => received.push(JSON.parse(String(data))));
  ws.send(JSON.stringify({ type: "hello", runnerVersion: "0.1.0", clis: {}, tools: [], sessions: [], lastSeq: 0 }));
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  await context.db
    .insert(runs)
    .values({ id: "run_watched", workspaceId: context.workspaceId, ownerId: context.ownerId, source: "workflow", version: 1, status: "running" });
  await context.db
    .insert(stepRuns)
    .values({ id: "step_watched", runId: "run_watched", nodeId: "job", status: "running", sessionId: "s1", runnerId, startedAt: new Date() });
  const output = printed();
  const abort = new AbortController();
  const stream = await call(router.runs.browser, { runId: "run_watched" }, { context, signal: abort.signal });
  onTestFinished(async () => {
    abort.abort();
    await stream.return?.(undefined);
  });
  const next = stream.next();
  // The server asks the runner for frames; the runner sends one, which the watcher gets as it came.
  await vi.waitFor(() => expect(received.map((m) => m.type)).toContain("browser.watch"));
  ws.send(JSON.stringify({ type: "browser.frame", sessionId: "s1", jpeg: JPEG, origin: ORIGIN }));
  expect((await next).value).toEqual({ type: "frame", jpeg: JPEG, origin: ORIGIN });
  await stream.return?.(undefined);
  // Every table of the database, row by row as text.
  const rowsOf = async <T>(query: SQL) => ((await context.db.execute(query)) as unknown as { rows: T[] }).rows;
  const tables = await rowsOf<{ name: string }>(
    sql`select quote_ident(table_name) as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`,
  );
  expect(tables.length).toBeGreaterThan(50);
  for (const { name } of tables) {
    const [found] = await rowsOf<{ n: number }>(
      sql.raw(`select count(*)::int as n from ${name} t where t::text like '%${MARK}%' or t::text like '%frame-origin%'`),
    );
    expect({ table: name, n: found!.n }).toEqual({ table: name, n: 0 });
  }
  for (const text of [await t.all(), output()]) {
    expect(text).not.toContain(MARK);
    expect(text).not.toContain("frame-origin");
  }
});
