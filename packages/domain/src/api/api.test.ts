import type { OpenAPI } from "@orpc/openapi";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { memoryRateLimits, TOKEN_CALLS } from "../connector/limits.ts";
import type { Db } from "../db/client.ts";
import { accessTokens, runs, spendingCalls, stepRuns, workspaceMembers } from "../db/schema.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, refusing, runnerWithClis, secondWorkspace } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import type { TokenGroup } from "../tokens/model.ts";
import { receiveDelivery } from "../triggers/webhooks.ts";
import { type ApiApp, handleApi } from "./http.ts";

type Person = Awaited<ReturnType<typeof ownerContext>>;
const ALL: TokenGroup[] = ["jobs", "rows", "audit", "usage"];
/** An answer, its rows typed for the tests that read into them. */
type Body = { rows: { values: Record<string, unknown> }[]; next: string | null };
const UNAUTHORIZED = { status: 401, body: { error: "unauthorized" } };
const FORBIDDEN = { status: 403, body: { error: "forbidden" } };
const NOT_FOUND = { status: 404, body: { error: "not_found" } };
const EVERY = ["/jobs/run_x", "/triggers/t/deliveries/k", "/tables", "/tables/t/rows", "/audit", "/audit/daily", "/usage"];
const RANGE = "from=2026-01-01&to=2026-01-02";

const tokenOf = async (context: Person, groups: TokenGroup[]) =>
  (await call(router.accessTokens.create, { name: "Export", days: 30, groups }, { context, path: ["accessTokens", "create"] })).token;

/** The API of an app on `db`: what a GET answers, sent with these headers. */
function apiOn(db: Db) {
  const app: ApiApp = { db, rateLimits: memoryRateLimits() };
  const send = (path: string, headers: Record<string, string> = {}) => handleApi(new Request(`https://dispand.example.com/api/v1${path}`, { headers }), app);
  const get = async (path: string, token: string) => {
    const response = await send(path, { authorization: `Bearer ${token}` });
    return { status: response.status, body: (await response.json()) as Body };
  };
  return { send, get };
}

/** The owner's workspace, with a member (pat), another (bo) and a manager (mia), and its API. */
async function setup() {
  const owner = await ownerContext();
  const [pat, bo, mia] = [
    await personContext(owner, "pat", "member"),
    await personContext(owner, "bo", "member"),
    await personContext(owner, "mia", "manager"),
  ];
  return { owner, db: owner.db, pat, bo, mia, ...apiOn(owner.db) };
}

/** A run of `ownerId` in `workspaceId`, of an agent since deleted, with what its trigger was told and what its agent gave. */
async function runOf(db: Db, workspaceId: string, ownerId: string, id: string, more: Partial<typeof runs.$inferInsert> = {}) {
  const createdAt = new Date("2026-03-01T10:00:00Z");
  const finishedAt = new Date("2026-03-01T10:05:00Z");
  await db.insert(runs).values({ id, workspaceId, ownerId, source: "agent", version: 1, status: "succeeded", createdAt, finishedAt, ...more });
  await db.insert(stepRuns).values([
    { id: `${id}_trigger`, runId: id, nodeId: "trg", status: "succeeded", outputs: { body: "what was sent" } },
    { id: `${id}_job`, runId: id, nodeId: JOB_STEP, status: "succeeded", outputs: { result: "Filed." } },
  ]);
}

test("a member's token reads a workspace Job, whoever started it: its status, times and outputs, never what its trigger was told", async () => {
  const s = await setup();
  await runOf(s.db, s.owner.workspaceId, "bo", "run_job");
  expect(await s.get("/jobs/run_job", await tokenOf(s.pat, ["jobs"]))).toEqual({
    status: 200,
    body: { id: "run_job", status: "succeeded", startedAt: "2026-03-01T10:00:00.000Z", finishedAt: "2026-03-01T10:05:00.000Z", outputs: { result: "Filed." } },
  });
  // Its agent's step not begun: nothing, and not what its trigger holds.
  await s.db.delete(stepRuns).where(eq(stepRuns.id, "run_job_job"));
  expect((await s.get("/jobs/run_job", await tokenOf(s.pat, ["jobs"]))).body).toMatchObject({ id: "run_job", outputs: null });
});

test("a Job marked as only managers' is not found with a member's token, and is read with a manager's", async () => {
  const s = await setup();
  await runOf(s.db, s.owner.workspaceId, s.owner.ownerId, "run_marked", { managersOnly: true });
  expect(await s.get("/jobs/run_marked", await tokenOf(s.pat, ["jobs"]))).toEqual(NOT_FOUND);
  expect(await s.get("/jobs/run_marked", await tokenOf(s.mia, ["jobs"]))).toMatchObject({ status: 200, body: { id: "run_marked" } });
});

test("a run of a conversation is not found, whoever's it is, shared or not, and so is one it consulted, a workflow's and another workspace's", async () => {
  const s = await setup();
  const { a, b } = await secondWorkspace(s.owner);
  const here = s.owner.workspaceId;
  for (const person of ["pat", "bo"])
    for (const sharedAt of [null, new Date()]) {
      const chat = `chat_${person}_${sharedAt ? "shared" : "private"}`;
      await runOf(s.db, here, person, chat, { conversationId: chat, sharedAt });
      await runOf(s.db, here, person, `${chat}_consulted`, { conversationId: chat });
    }
  await runOf(s.db, here, "pat", "run_workflow", { source: "workflow" });
  await runOf(s.db, b.workspaceId, s.owner.ownerId, "run_elsewhere");
  // The owner may open the other workspace too: their token is for this one.
  const tokens = [await tokenOf(s.pat, ["jobs"]), await tokenOf(a, ["jobs"])];
  const ids = (await s.db.select({ id: runs.id }).from(runs)).map((r) => r.id);
  expect(ids).toHaveLength(10);
  for (const token of tokens) for (const id of [...ids, "run_none"]) expect(await s.get(`/jobs/${id}`, token), id).toEqual(NOT_FOUND);
});

test("a webhook's Job is found by its trigger and the key its sender chose, once it started", async () => {
  const s = await setup();
  const { owner } = s;
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  const engine = new Engine(owner.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  const webhook = async (name: string) => {
    const { id } = await call(router.triggers.create, { agentId: clerk.id, name, instructions: "File it.", config: { kind: "webhook" } }, { context: owner });
    return { id, secret: (await call(router.triggers.replaceUrl, { id }, { context: owner })).path.slice("/hooks/".length) };
  };
  const [orders, issues] = [await webhook("Orders"), await webhook("Issues")];
  const key = "order/42 a";
  const body = "{}";
  const signatures = { github: null, githubEvent: null, stripe: null, hmac: null, standard: null, standardId: null, standardTimestamp: null };
  await receiveDelivery(owner.db, owner.secrets, {
    secret: orders.secret,
    body,
    raw: Buffer.from(body),
    signatures,
    bytes: 2,
    contentType: "application/json",
    key,
  });
  const token = await tokenOf(s.pat, ["jobs"]);
  const path = (triggerId: string, k: string) => `/triggers/${triggerId}/deliveries/${encodeURIComponent(k)}`;
  // Stored, its Job not started yet.
  expect(await s.get(path(orders.id, key), token)).toEqual(NOT_FOUND);
  await new Scheduler(owner.db, engine).claim();
  const [job] = await owner.db.select({ id: runs.id }).from(runs).where(eq(runs.triggerId, orders.id));
  const found = await s.get(path(orders.id, key), token);
  expect(found).toMatchObject({ status: 200, body: { id: job!.id, finishedAt: null, outputs: null } });
  expect(found).toEqual(await s.get(`/jobs/${job!.id}`, token));
  for (const other of [path(issues.id, key), path(orders.id, "order/43"), path(orders.id, `key:${key}`)])
    expect(await s.get(other, token), other).toEqual(NOT_FOUND);
  // In a conversation, it is refused here too.
  await owner.db.update(runs).set({ conversationId: job!.id }).where(eq(runs.id, job!.id));
  expect(await s.get(path(orders.id, key), token)).toEqual(NOT_FOUND);
});

test("a table only managers open is neither listed nor read with a member's token, and is with a manager's", async () => {
  const s = await setup();
  const salaries = await call(router.tables.create, { name: "Salaries" }, { context: s.owner });
  await call(router.tables.setManagersOnly, { id: salaries.id, managersOnly: true }, { context: s.owner });
  const member = await tokenOf(s.pat, ["rows"]);
  expect(await s.get("/tables", member)).toEqual({ status: 200, body: { tables: [] } });
  expect(await s.get(`/tables/${salaries.id}/rows`, member)).toEqual(NOT_FOUND);
  const manager = await tokenOf(s.mia, ["rows"]);
  expect((await s.get("/tables", manager)).body).toEqual({ tables: [expect.objectContaining({ id: salaries.id, name: "Salaries" })] });
  expect(await s.get(`/tables/${salaries.id}/rows`, manager)).toMatchObject({ status: 200, body: { total: 0 } });
});

test("a member's token lists the workspace's tables and pages through a table's rows, with the names of their fields", async () => {
  const s = await setup();
  const table = await call(router.tables.create, { name: "Clients" }, { context: s.owner });
  const name = (await call(router.tables.get, { id: table.id }, { context: s.owner })).fields[0]!;
  for (const client of ["Acme", "Globex", "Initech"])
    await call(router.rows.create, { tableId: table.id, values: { [name.id]: client } }, { context: s.owner });
  const { b } = await secondWorkspace(s.owner);
  const elsewhere = await call(router.tables.create, { name: "Elsewhere" }, { context: b });
  const token = await tokenOf(s.pat, ["rows"]);
  expect(await s.get("/tables", token)).toEqual({
    status: 200,
    body: { tables: [{ id: table.id, name: "Clients", plugin: null, rowCount: 3, updatedAt: expect.any(String) }] },
  });
  const page = await s.get(`/tables/${table.id}/rows?limit=2&offset=1`, token);
  expect(page).toMatchObject({ status: 200, body: { total: 3, fields: [{ id: name.id, name: "Name", type: "text" }] } });
  expect(page.body.rows.map((r) => r.values[name.id])).toEqual(["Globex", "Initech"]);
  expect((await s.get(`/tables/${table.id}/rows?limit=500`, token)).body.rows).toHaveLength(3);
  expect(await s.get(`/tables/${elsewhere.id}/rows`, token)).toEqual(NOT_FOUND);
  // A wrong input says which field.
  for (const [query, field] of [
    ["limit=501", "limit"],
    ["limit=0", "limit"],
    ["offset=x", "offset"],
  ])
    expect(await s.get(`/tables/${table.id}/rows?${query}`, token)).toEqual({
      status: 400,
      body: { error: "bad_request", message: expect.stringContaining(field!) },
    });
  // What PostgreSQL can't store is refused before any query.
  expect((await s.get("/tables/%00/rows", token)).status).toBe(400);
});

test("the Audit is a manager's with the audit group: filtered, a page at a time, and counted per day", async () => {
  const s = await setup();
  // 60 rows of one action, to turn a page.
  for (let i = 0; i < 60; i++) await tokenOf(s.pat, ["jobs"]);
  const token = await tokenOf(s.mia, ["audit"]);
  const first = await s.get("/audit?action=token.created", token);
  expect(first.body.rows).toHaveLength(50);
  expect(first.body.rows[0]).toEqual({
    id: expect.any(String),
    at: expect.stringMatching(/^\d{4}-.*\.\d{6}Z$/),
    actor: { type: "user", userId: "mia" },
    actorName: "mia",
    agentName: null,
    action: "token.created",
    result: "ok",
    jobId: null,
    resourceType: "token",
    resourceId: expect.any(String),
    details: { tokenName: "Export", groups: "audit" },
  });
  const second = await s.get(`/audit?action=token.created&cursor=${first.body.next}`, token);
  expect(second.body.rows).toHaveLength(11);
  expect(second.body.next).toBeNull();
  expect((await s.get("/audit?action=job", token)).body).toEqual({ rows: [], next: null });
  expect((await s.get("/audit?cursor=nope", token)).status).toBe(400);
  const counts = { jobsFinished: 0, jobsFailed: 0, questionsAsked: 0, approvalsGranted: 0, approvalsDenied: 0 };
  expect(await s.get(`/audit/daily?${RANGE}&timeZone=UTC`, token)).toEqual({
    status: 200,
    body: {
      timeZone: "UTC",
      days: [
        { date: "2026-01-01", counts },
        { date: "2026-01-02", counts },
      ],
    },
  });
});

test("the usage of a period is a manager's with the usage group: amounts by day, harness, model and credential", async () => {
  const s = await setup();
  const at = new Date("2026-01-01T12:00:00Z");
  await s.db.insert(spendingCalls).values({
    id: "call_1",
    workspaceId: s.owner.workspaceId,
    at,
    runId: "run_1",
    stepRunId: "step_1",
    provider: "anthropic",
    model: "claude-test",
    inputTokens: 10,
    cacheReadTokens: 5,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 3,
    costMicros: 120,
    valueMicros: 120,
  });
  const token = await tokenOf(s.mia, ["usage"]);
  const usage = await s.get(`/usage?${RANGE}`, token);
  expect(usage).toMatchObject({
    status: 200,
    body: {
      from: "2026-01-01",
      to: "2026-01-02",
      rows: [{ day: "2026-01-01", model: "claude-test", credential: "key", calls: 1, inputTokens: 15, costMicros: 120 }],
    },
  });
  // As the app's own read gives it.
  expect(usage.body).toEqual(await call(router.spending.usage, { from: "2026-01-01", to: "2026-01-02" }, { context: s.mia }));
  expect((await s.get("/usage?from=2026-01-02&to=2026-01-01", token)).status).toBe(400);
});

test("a token reads only its groups, and audit and usage only while its person manages the workspace", async () => {
  const s = await setup();
  const [without, all] = [await tokenOf(s.mia, ["jobs", "rows"]), await tokenOf(s.mia, ALL)];
  const managers = ["/audit", `/audit/daily?${RANGE}&timeZone=UTC`, `/usage?${RANGE}`];
  for (const path of managers) {
    expect(await s.get(path, without), path).toEqual(FORBIDDEN);
    expect((await s.get(path, all)).status, path).toBe(200);
  }
  // Refused before its input is read.
  expect(await s.get("/usage", without)).toEqual(FORBIDDEN);
  expect(await s.get("/tables", await tokenOf(s.pat, ["jobs"]))).toEqual(FORBIDDEN);
  expect(await s.get("/jobs/run_x", await tokenOf(s.pat, ["rows"]))).toEqual(FORBIDDEN);
  await s.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "mia"));
  for (const path of managers) expect(await s.get(path, all), path).toEqual(FORBIDDEN);
  expect((await s.get("/tables", all)).status).toBe(200);
});

test("without a token that answers now, every call gets the same 401: none, malformed, unknown, a session's cookie, ended, a reader's, a removed person's", async () => {
  const s = await setup();
  const [ended, readers, removed] = [await tokenOf(s.mia, ALL), await tokenOf(s.pat, ["jobs", "rows"]), await tokenOf(s.bo, ["jobs", "rows"])];
  await s.db.update(accessTokens).set({ endsAt: new Date() }).where(eq(accessTokens.userId, "mia"));
  await s.db.update(workspaceMembers).set({ role: "reader" }).where(eq(workspaceMembers.userId, "pat"));
  const { organizationId, workspaceId } = s.owner;
  await call(router.workspace.removePerson, { organizationId, workspaceId, userId: "bo" }, { context: s.owner });
  const live = await tokenOf(s.owner, ALL);
  const refused: Record<string, string>[] = [
    {},
    { authorization: live },
    { authorization: `Basic ${live}` },
    { authorization: "Bearer " },
    { authorization: "Bearer nope" },
    { authorization: `Bearer dpt_${"a".repeat(43)}` },
    { cookie: s.owner.headers.get("cookie")!, "x-csrf-token": "orpc" },
    ...[ended, readers, removed].map((token) => ({ authorization: `Bearer ${token}` })),
  ];
  for (const headers of refused)
    for (const path of EVERY) {
      const response = await s.send(path, headers);
      expect({ status: response.status, body: await response.json() }).toEqual(UNAUTHORIZED);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  expect((await s.get("/tables", live)).status).toBe(200);
});

test("a token of an organization the install refuses reads nothing, and isn't told why; it does again once lifted", async () => {
  const s = await setup();
  const token = await tokenOf(s.mia, ALL);
  const lift = refusing(s.db, s.owner.organizationId, { key: "organization.refused", link: "https://example.com/billing" });
  for (const path of EVERY) expect(await s.get(path, token), path).toEqual(FORBIDDEN);
  lift();
  expect((await s.get("/tables", token)).status).toBe(200);
});

test("past its hour's calls a token gets a 429 with Retry-After, refused calls counted, and another token goes on", async () => {
  const s = await setup();
  const [token, other] = [await tokenOf(s.pat, ["rows"]), await tokenOf(s.pat, ["rows"])];
  expect(TOKEN_CALLS).toEqual({ window: 3600, max: 600 });
  for (let i = 0; i < TOKEN_CALLS.max; i++) await s.send(i % 2 ? "/tables" : "/audit", { authorization: `Bearer ${token}` });
  const response = await s.send("/tables", { authorization: `Bearer ${token}` });
  expect([response.status, await response.json()]).toEqual([429, { error: "too_many_requests" }]);
  expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(3000);
  expect((await s.get("/tables", other)).status).toBe(200);
});

test("the OpenAPI document needs no token, says the API is a preview, and lists exactly these paths", async () => {
  const s = await setup();
  const response = await s.send("/openapi.json");
  expect(response.status).toBe(200);
  const document = (await response.json()) as OpenAPI.Document;
  expect(document.info.description).toMatch(/preview.*may change before 1\.0/);
  expect(document.servers).toEqual([{ url: "/api/v1" }]);
  expect(Object.entries(document.paths!).map(([path, methods]) => [path, Object.keys(methods!)])).toEqual([
    ["/jobs/{id}", ["get"]],
    ["/triggers/{triggerId}/deliveries/{key}", ["get"]],
    ["/tables", ["get"]],
    ["/tables/{tableId}/rows", ["get"]],
    ["/audit", ["get"]],
    ["/audit/daily", ["get"]],
    ["/usage", ["get"]],
  ]);
  const rows = document.paths!["/tables/{tableId}/rows"]!.get!;
  const parameters = rows.parameters as OpenAPI.ParameterObject[];
  expect(parameters.map((p) => [p.name, p.in, !!p.required])).toEqual([
    ["tableId", "path", true],
    ["offset", "query", false],
    ["limit", "query", false],
  ]);
  expect(Object.keys(rows.responses!)).toEqual(["200", "400", "401", "403", "404", "429"]);
  const schema = (status: string) => (rows.responses![status] as OpenAPI.ResponseObject).content!["application/json"]!.schema;
  expect(schema("401")).toMatchObject({ properties: { error: { type: "string" } } });
  expect(schema("200")).toMatchObject({ properties: { rows: { items: { properties: { createdAt: { type: "string", format: "date-time" } } } } } });
});

test("nothing else answers: no other path, method or procedure of the app", async () => {
  const s = await setup();
  const token = await tokenOf(s.owner, ALL);
  for (const path of ["", "/", "/agents/list", "/rows/get", "/accessTokens/list", "/openapi.json/x"]) expect(await s.get(path, token), path).toEqual(NOT_FOUND);
  const posted = new Request("https://dispand.example.com/api/v1/tables", { method: "POST", headers: { authorization: `Bearer ${token}` } });
  expect((await handleApi(posted, { db: s.db, rateLimits: memoryRateLimits() })).status).toBe(404);
});

test("each call is a span and a count by group and outcome; no token, value, key or Audit detail reaches telemetry", async () => {
  const s = await setup();
  const table = await call(router.tables.create, { name: "Clients" }, { context: s.owner });
  const name = (await call(router.tables.get, { id: table.id }, { context: s.owner })).fields[0]!;
  await call(router.rows.create, { tableId: table.id, values: { [name.id]: "the sentinel value" } }, { context: s.owner });
  const [token, members] = [await tokenOf(s.owner, ALL), await tokenOf(s.pat, ["jobs", "rows"])];
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  await s.get(`/tables/${table.id}/rows`, token);
  await s.get("/audit", token);
  await s.get("/audit", members);
  await s.get("/triggers/trg_1/deliveries/the-sentinel-key", members);
  await s.get("/tables", `dpt_${"b".repeat(43)}`);
  const spans = t.spans().filter((span) => span.name.startsWith("api."));
  expect(
    spans.map((span) => [span.name, span.attributes["dispand.api.group"], span.attributes["dispand.result"], span.attributes["dispand.owner.id"]]),
  ).toEqual([
    ["api.tables.rows", "rows", "ok", s.owner.ownerId],
    ["api.audit.list", "audit", "ok", s.owner.ownerId],
    ["api.audit.list", "audit", "FORBIDDEN", "pat"],
    ["api.jobs.delivery", "jobs", "NOT_FOUND", "pat"],
    ["api.tables.list", "rows", "UNAUTHORIZED", undefined],
  ]);
  const points = (await t.metrics()).filter((m) => m.name === "dispand.api.calls").map((m) => m.attributes);
  // Let in is "ok", whatever the read then found.
  for (const [group, result] of [
    ["rows", "ok"],
    ["audit", "ok"],
    ["audit", "forbidden"],
    ["jobs", "ok"],
    ["rows", "unauthorized"],
  ])
    expect(points).toContainEqual({ "dispand.api.group": group, "dispand.result": result });
  const sent = await t.all();
  for (const secret of [token.slice(4), members.slice(4), "b".repeat(43), "sentinel", "Export"]) expect(sent).not.toContain(secret);
});

test("a call that fails says only that it did", async () => {
  const s = await setup();
  const token = await tokenOf(s.pat, ["rows"]);
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const select = s.db.select.bind(s.db) as (fields?: object) => unknown;
  // The tables' own read fails, once the token was admitted.
  const failing = vi.spyOn(s.db, "select").mockImplementation(((fields?: object) => {
    if (fields && "rowCount" in fields) throw new Error("the sentinel cause");
    return select(fields);
  }) as never);
  onTestFinished(() => failing.mockRestore());
  expect(await s.get("/tables", token)).toEqual({ status: 500, body: { error: "internal_server_error" } });
  expect(await t.all()).not.toContain("sentinel");
});
