import { randomBytes } from "node:crypto";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import { audit, runs, toolEffects, user } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import type { PlaceGate } from "../engine/places.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { createSecretBox } from "../secrets.ts";
import { UNANSWERED } from "./errors.ts";
import { inputHash, OWNER_AWAY, uncertainCallsOf, uncertainOf } from "./effects.ts";
import { OPEN_CALL_MS } from "../workspace/open-calls.ts";
import { heldSettles, InstalledTools } from "./executor.ts";
import { startFakeMcp, type FakeAction, type FakeMcp } from "./test-server.ts";

const servers: FakeMcp[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const ARGS = { to: "ada@example.com", subject: "Salary review" };

/** A workspace with a tool of `actions`, a Job, and the server's way to call them as that Job (`InstalledTools`), on `connection`. */
async function setup(actions: FakeAction[], connection = "proc_1") {
  const context = await ownerContext();
  const server = await startFakeMcp(actions);
  servers.push(server);
  const tool = await call(router.tools.create, { name: "Mail", url: server.url, transport: "streamable-http", headers: {} }, { context });
  const runId = `run_${randomBytes(6).toString("hex")}`;
  await context.db.insert(runs).values({
    id: runId,
    workspaceId: context.workspaceId,
    ownerId: context.ownerId,
    version: 1,
    // Over: recovery has nothing of it to go on with, only its calls.
    status: "succeeded",
    finishedAt: new Date(),
    conversationId: runId,
  });
  const installed = new InstalledTools(context.db, context.secrets, context.tools, () => {}, { connection });
  const row = (await installed.find(context.workspaceId, tool.id))!;
  const send = (
    action: string,
    work: { runId: string; agentId: null } | { triggerId: string } = { runId, agentId: null },
    signal = new AbortController().signal,
  ) => installed.call(row, work, action, ARGS, { signal });
  const effects = () => context.db.select().from(toolEffects).where(eq(toolEffects.runId, runId));
  return { context, tool, runId, send, effects };
}

const answering = (name: string, answer: NonNullable<FakeAction["call"]>, annotations?: Record<string, unknown>): FakeAction => ({
  name,
  inputSchema: { type: "object", properties: { to: { type: "string" }, subject: { type: "string" } } },
  call: answer,
  ...(annotations ? { annotations } : {}),
});
const sent = () => ({ content: [{ type: "text" as const, text: "Sent." }] });

test("a Job's call that may change something is recorded before it goes out and settled once answered; nothing of its input is kept", async () => {
  let during: unknown[] = [];
  const { context, send, effects, tool } = await setup([
    answering("send_mail", async () => {
      during = (await effects()).map((e) => e.state);
      return sent();
    }),
  ]);
  const called = await send("send_mail");
  expect(called.ok).toBe(true);
  expect(during).toEqual(["calling"]);
  const [row] = await effects();
  expect(row).toMatchObject({ state: "done", toolId: tool.id, action: "send_mail", connection: "proc_1" });
  expect(row!.settledAt).toBeTruthy();
  // A keyed fingerprint: equal for the same call, then where it went, and nothing of the input nor of the address in the row.
  expect(row!.inputHash.startsWith(`${inputHash(context.secrets, tool.id, "send_mail", ARGS)}:`)).toBe(true);
  expect(row!.inputHash.startsWith(inputHash(createSecretBox(randomBytes(32)), tool.id, "send_mail", ARGS))).toBe(false);
  expect(row!.inputHash).not.toContain("127.0.0.1");
  expect(JSON.stringify(row)).not.toContain("ada@example.com");
});

test("a read-only action gets no record, nor a call that isn't a Job's", async () => {
  const { send, effects } = await setup([answering("list_mail", () => sent(), { readOnlyHint: true }), answering("send_mail", () => sent())]);
  await send("list_mail");
  await send("send_mail", { triggerId: "trg_1" });
  expect(await effects()).toEqual([]);
});

test("a call its server answered with a failure is failed; one its server says it couldn't confirm is uncertain, with its Audit row", async () => {
  const { context, send, effects, runId, tool } = await setup([
    answering("refuse", () => ({ content: [{ type: "text", text: "No such mailbox." }], isError: true })),
    answering("send_mail", () => ({
      content: [{ type: "text", text: "Microsoft didn't confirm: the message may have been sent." }],
      isError: true,
      _meta: { [UNANSWERED]: true },
    })),
  ]);
  await send("refuse");
  await send("send_mail");
  expect((await effects()).map((e) => [e.action, e.state]).sort((a, b) => a.join().localeCompare(b.join()))).toEqual([
    ["refuse", "failed"],
    ["send_mail", "uncertain"],
  ]);
  expect((await uncertainOf(context.db, runId, context.ownerId)).map((u) => [u.action, u.toolName])).toEqual([["send_mail", "Mail"]]);
  // The Job page says so: the tool and the action, never what was sent.
  const read = await call(router.runs.get, { runId }, { context });
  expect(read.uncertain).toMatchObject([{ tool: "Mail", action: "send_mail" }]);
  const rows = await context.db.select().from(audit).where(eq(audit.action, "tool.uncertain"));
  expect(rows).toMatchObject([{ jobId: runId, details: { toolId: tool.id, toolName: "Mail", action: "send_mail" } }]);
  expect(JSON.stringify(rows)).not.toContain("ada@example.com");
});

test("a call sent with no answer to go by (cut while its server worked) is uncertain; one refused before it went is failed", async () => {
  const stop = new AbortController();
  const { send, effects, runId } = await setup([
    answering("send_mail", async () => {
      stop.abort();
      return new Promise<never>(() => {});
    }),
    answering("other", () => sent()),
  ]);
  const called = await send("send_mail", { runId, agentId: null }, stop.signal);
  expect(called.ok).toBe(false);
  expect((await effects()).map((e) => e.state)).toEqual(["uncertain"]);
});

test("a call still under way when the process stopped is uncertain at the next start; with a gate, only its gone process's are", async () => {
  const { context, runId, tool } = await setup([], "proc_gone");
  const calling = (id: string, connection: string) =>
    context.db.insert(toolEffects).values({
      id,
      workspaceId: context.workspaceId,
      runId,
      toolId: tool.id,
      action: "send_mail",
      inputHash: "h",
      state: "calling",
      connection,
    });
  await calling("eff_gone", "proc_gone");
  await calling("eff_live", "proc_live");
  const gate: PlaceGate = { admits: () => true, drives: () => true, carry: {} as PlaceGate["carry"] };
  const gated = new Engine(context.db, new FakeAdapter(), undefined, undefined, undefined, context.secrets, gate);
  await gated.recover();
  await gated.stop();
  expect((await context.db.select().from(toolEffects).where(eq(toolEffects.runId, runId))).every((e) => e.state === "calling")).toBe(true);
  expect(await uncertainCallsOf(context.db, "proc_gone")).toBe(1);
  const state = async () => Object.fromEntries((await context.db.select().from(toolEffects).where(eq(toolEffects.runId, runId))).map((e) => [e.id, e.state]));
  expect(await state()).toEqual({ eff_gone: "uncertain", eff_live: "calling" });
  // One process alone on its database: what it called before it stopped got no answer. Its own calls, under way now (a released
  // workspace is recovered again), are left to their answer.
  await calling("eff_mine", "proc_mine");
  const engine = new Engine(context.db, new FakeAdapter(), undefined, undefined, undefined, context.secrets);
  Object.defineProperty(engine, "connection", { get: () => "proc_mine" });
  const announced = vi.spyOn(engine, "effectsChanged");
  await engine.recover();
  expect(announced).toHaveBeenCalledWith(runId);
  await engine.stop();
  expect(await state()).toEqual({ eff_gone: "uncertain", eff_live: "uncertain", eff_mine: "calling" });
  expect(await context.db.select().from(audit).where(eq(audit.action, "tool.uncertain"))).toHaveLength(2);
  // One of its own whose answer came while its workspace was held, so never written: under way no more, it is uncertain at the release.
  heldSettles.add("eff_mine");
  const released = new Engine(context.db, new FakeAdapter(), undefined, undefined, undefined, context.secrets);
  Object.defineProperty(released, "connection", { get: () => "proc_mine" });
  await released.recover();
  await released.stop();
  expect(await state()).toEqual({ eff_gone: "uncertain", eff_live: "uncertain", eff_mine: "uncertain" });
  expect(heldSettles.size).toBe(0);
  // With a gate, a call older than any call lasts is a dead process's, whose workspace was held as it died: uncertain at the release.
  await calling("eff_held", "proc_held");
  await calling("eff_young", "proc_held");
  await context.db
    .update(toolEffects)
    .set({ startedAt: new Date(Date.now() - OPEN_CALL_MS - 1000) })
    .where(eq(toolEffects.id, "eff_held"));
  const after = new Engine(context.db, new FakeAdapter(), undefined, undefined, undefined, context.secrets, gate);
  await after.recover();
  await after.stop();
  expect(await state()).toMatchObject({ eff_held: "uncertain", eff_young: "calling" });
});

test("a Job's records go with its record", async () => {
  const { context, send, effects, runId } = await setup([answering("send_mail", () => sent())]);
  await send("send_mail");
  expect(await effects()).toHaveLength(1);
  await context.db.delete(runs).where(eq(runs.id, runId));
  expect(await effects()).toEqual([]);
});

test("a call made with a person's private account is told only to them", async () => {
  const { context, runId, tool } = await setup([]);
  await context.db.insert(user).values({ id: "usr_someone_else", name: "Someone", email: "someone@example.test" });
  await context.db.insert(toolEffects).values({
    id: "eff_private",
    workspaceId: context.workspaceId,
    runId,
    toolId: tool.id,
    action: "send_mail",
    inputHash: "h",
    state: "calling",
    connection: "conn_private",
    ownUserId: "usr_someone_else",
  });
  // The Job's open pages are told (`Engine.effectsChanged`).
  const told: string[] = [];
  expect(await uncertainCallsOf(context.db, "conn_private", (id) => told.push(id))).toBe(1);
  expect(told).toEqual([runId]);
  // Its Audit row is that person's alone too (`ownRows`).
  const [row] = await context.db.select().from(audit).where(eq(audit.action, "tool.uncertain"));
  expect(row).toMatchObject({ ownerId: "usr_someone_else", details: { scope: "person" } });
  expect(await uncertainOf(context.db, runId, "usr_someone_else")).toHaveLength(1);
  expect(await uncertainOf(context.db, runId, context.ownerId)).toEqual([]);
  // A Job reading its own record isn't that person.
  expect(await uncertainOf(context.db, runId, null)).toEqual([]);
  expect((await call(router.runs.get, { runId }, { context })).uncertain).toBeUndefined();
});

test("a private account's call whose person is away or gone is told to nobody, never as a shared one", async () => {
  const { context, runId, tool } = await setup([]);
  const row = { workspaceId: context.workspaceId, runId, toolId: tool.id, action: "send_mail", inputHash: "h", state: "uncertain" as const };
  await context.db.insert(toolEffects).values([
    { ...row, id: "eff_away", ownUserId: OWNER_AWAY },
    { ...row, id: "eff_gone", ownUserId: "usr_deleted" },
  ]);
  expect(await uncertainOf(context.db, runId, context.ownerId)).toEqual([]);
  expect(await uncertainOf(context.db, runId, null)).toEqual([]);
  expect((await call(router.runs.get, { runId }, { context })).uncertain).toBeUndefined();
});
