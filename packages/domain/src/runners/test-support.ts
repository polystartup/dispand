import { createHmac, randomBytes, scryptSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { onTestFinished, vi } from "vitest";
import type { AuditAction } from "../audit/model.ts";
import { type Auth, createAuth } from "../auth.ts";
import { DataEvents } from "../data/events.ts";
import { localFiles } from "../data/file-store.ts";
import { closeDb, createDb, openDb, type Db, type Tx } from "../db/client.ts";
import { setTenancy, tenancyOf, type OrganizationRefusal } from "../db/scope.ts";
import * as schema from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import type { Engine } from "../engine/engine.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { createSecretBox } from "../secrets.ts";
import { pgliteClient } from "../db/test-support.ts";
import { createMcpConnector } from "../tools/mcp.ts";
import { RunnerHub } from "./hub.ts";
import { approvePairing, collectPairing, requestPairing } from "./pairing.ts";
import type { ServerToRunner } from "@dispand/runner-protocol";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import { auditPerson } from "../workspace/profile.ts";
import { lockHold, markHeld } from "../workspace/hold.ts";

// On globalThis, not in this module: a test that resets modules (`vi.resetModules()`) loads it again
// in the worker, and a second `workerDb()` would remake the database under the first one's pool.
// `__dispandTestUsers`: what still works on that database (a context's hub and engine), each stopped once.
const worker = globalThis as { __dispandTestDb?: Promise<Db>; __dispandTestUsers?: Set<() => Promise<void>>; __dispandEmptyDbs?: Promise<void> };
const users = (worker.__dispandTestUsers ??= new Set());

/**
 * The worker's database, emptied: call it once per test. A PGlite takes seconds and hundreds of MB
 * to boot, so each worker opens one, migrated once, and truncates every public table (as the
 * database lists them, so new tables are covered) for each test that asks for it. Fixtures insert
 * several workspaces, so the one-workspace limit is off; `limitOn` turns it on for the test.
 */
export async function testDb(): Promise<Db> {
  const db = await (worker.__dispandTestDb ??= workerDb());
  // What an earlier context still runs on it (a test that asks for a second one) stops first: the
  // truncation would deadlock with its statements on PostgreSQL, and it would write into the new tables.
  for (const stop of [...users]) await stop();
  // Every table's lock at once or none (`nowait`), tried again until free: a statement still under
  // way (an earlier test's) may hold one table and ask for another, and a truncation that took some
  // tables and waited for the rest would deadlock with it on PostgreSQL.
  await db.execute(sql`do $$
  declare
    tables text := (select string_agg(format('%I', tablename), ', ' order by tablename) from pg_tables where schemaname = 'public');
  begin
    loop
      begin
        execute 'lock table ' || tables || ' in access exclusive mode nowait';
        execute 'truncate ' || tables || ' restart identity cascade';
        return;
      exception when lock_not_available then
        perform pg_sleep(0.01);
      end;
    end loop;
  end $$`);
  await db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  return db;
}

/**
 * A PGlite, or with `DISPAND_TEST_DATABASE_URL` (`postgres://…`, a server for these tests only:
 * `dispand_test_<worker>` is dropped and made afresh) a database of that server behind a
 * connection pool: what a PGlite's one connection never shows (two transactions interleaving)
 * happens there. The fixtures that wrap PGlite's client (`pgliteClient`) need PGlite: their tests
 * are tagged `pglite-only`, which a server skips (`test-tags.ts`).
 */
async function workerDb(): Promise<Db> {
  // The database session runs outside UTC, so a time written or read in the wrong zone fails a test.
  const zone = "America/Phoenix";
  if (!process.env.DISPAND_TEST_DATABASE_URL) {
    const db = await createDb("pglite://memory");
    await db.execute(sql.raw(`set timezone to '${zone}'`));
    return db;
  }
  return createDb(await serverDb(`dispand_test_${process.env.VITEST_POOL_ID ?? "0"}`, zone));
}

/** The database `name` of the server of `DISPAND_TEST_DATABASE_URL`, dropped and made afresh, its sessions in `zone` if given. */
async function serverDb(name: string, zone?: string): Promise<string> {
  await onServer(
    `drop database if exists ${name} with (force)`,
    `create database ${name}`,
    ...(zone ? [`alter database ${name} set timezone to '${zone}'`] : []),
  );
  const own = new URL(process.env.DISPAND_TEST_DATABASE_URL!);
  own.pathname = `/${name}`;
  return own.toString();
}

async function onServer(...statements: string[]) {
  const server = await openDb(process.env.DISPAND_TEST_DATABASE_URL!);
  try {
    for (const statement of statements) await server.execute(sql.raw(statement));
  } finally {
    await closeDb(server);
  }
}

/**
 * A database of its own, not migrated, closed when the test ends: what an upgrade test migrates step by step. A PGlite,
 * or with `DISPAND_TEST_DATABASE_URL` a database of that server, as `workerDb`. A server's are dropped by the worker's
 * first call in the next run, not after each test: a drop waits for a checkpoint of the whole server, seconds under load.
 */
export async function emptyDb(): Promise<Db> {
  const prefix = `dispand_test_${process.env.VITEST_POOL_ID ?? "0"}_`;
  if (process.env.DISPAND_TEST_DATABASE_URL) await (worker.__dispandEmptyDbs ??= dropAll(prefix));
  const db = await openDb(process.env.DISPAND_TEST_DATABASE_URL ? await serverDb(prefix + randomBytes(4).toString("hex")) : "pglite://memory");
  onTestFinished(() => closeDb(db));
  return db;
}

/** Drops the databases whose names start with `prefix`. */
async function dropAll(prefix: string) {
  const server = await openDb(process.env.DISPAND_TEST_DATABASE_URL!);
  try {
    const { rows } = (await server.execute(sql`select datname from pg_database where starts_with(datname, ${prefix})`)) as unknown as {
      rows: { datname: string }[];
    };
    for (const { datname } of rows) await server.execute(sql.raw(`drop database ${datname} with (force)`));
  } finally {
    await closeDb(server);
  }
}

/**
 * The install refuses the organization `organizationId` with `refusal` (`Tenancy.refusal`) until
 * the test ends, or until the function it returns lifts it, on the database's own tenancy (how it
 * splits work stays as it was).
 */
export function refusing(db: Db, organizationId: string, refusal: OrganizationRefusal): () => void {
  const current = tenancyOf(db);
  const lift = () => setTenancy(db, current);
  setTenancy(db, { ...current, refusal: (id) => (id === organizationId ? refusal : undefined) });
  onTestFinished(lift);
  return lift;
}

/** Turns the install's one-workspace limit back on in the worker's database until the next `testDb()`. */
export async function limitOn(db: Db): Promise<void> {
  await db.execute(sql`alter table workspaces enable trigger workspaces_limit`);
}

/**
 * `db` (default: the worker's database, emptied) through a client that records the statements it sends (PGlite's:
 * `pgliteClient`), and in `bound` each with its parameters.
 */
export async function recordingDb(over?: Db) {
  const statements: string[] = [];
  const bound: { query: string; params: unknown[] }[] = [];
  const logQuery = (query: string, params: unknown[]) => (statements.push(query), bound.push({ query, params }));
  const db = drizzle(pgliteClient(over ?? (await testDb())), { schema, logger: { logQuery } }) as unknown as Db;
  return { db, statements, bound };
}

/**
 * scrypt at its lowest cost: a hash in microseconds, where Better Auth's takes about 80 ms, and most
 * tests sign someone in. A fixed salt: these hashes guard nothing.
 */
const cheapHash = (password: string) => `test:${scryptSync(password, "dispand-tests", 32, { N: 2 }).toString("hex")}`;
const testPasswords = {
  hash: async (password: string) => cheapHash(password),
  verify: async ({ hash, password }: { hash: string; password: string }) => hash === cheapHash(password),
};

/**
 * Runs `stop` once: when the test ends, or before a later `testDb()` of the same test empties the
 * database under what it stops (a context's hub and engine, or an engine a test built on it).
 */
export function stopsBeforeEmptied(stop: () => Promise<void>): void {
  let stopped: Promise<void> | undefined;
  const once = () => {
    users.delete(once);
    return (stopped ??= stop());
  };
  users.add(once);
  onTestFinished(once);
}

/**
 * The context requests get, on an emptied database with no owner yet. When the test ends, or a later
 * context of it empties the database (`testDb`), it stops what still uses the database, in the order
 * the server shuts down: the hub's sockets, then the engine's starts and deliveries still under way,
 * which would write into the next context's tables. `over`: a database of the test's own instead (an upgraded one).
 */
export async function emptyContext(over?: Db) {
  const db = over ?? (await testDb());
  const auth = createAuth(db, {
    baseURL: "https://dispand.test",
    secret: "test-secret-test-secret-test-secret",
    rateLimit: false,
    testPasswords,
    audit: (...did) => auditPerson(db, ...did),
  });
  const hub = new RunnerHub(db);
  const secrets = createSecretBox(randomBytes(32));
  const dataEvents = new DataEvents();
  // No cloud session reaches a provider: a turn waits until its Job is stopped, so a Job on a test
  // harness stays running for the whole test instead of failing whenever the provider answers.
  const engine = createEngine(db, hub, secrets, dataEvents, { client: () => ({ turn: () => new Promise(() => {}) }) });
  stopsBeforeEmptied(async () => {
    await hub.close();
    await engine.stop();
  });
  // The store on a temp directory, which tests also read on disk.
  const filesDir = await mkdtemp(join(tmpdir(), "dispand-files-"));
  onTestFinished(() => rm(filesDir, { recursive: true, force: true }));
  const setupCode = "test-setup-code-0123456789";
  return {
    db,
    authDb: db,
    auth,
    hub,
    engine,
    dataEvents,
    secrets,
    tools: createMcpConnector(),
    files: localFiles(filesDir),
    filesDir,
    setupCode,
    headers: new Headers(),
    resHeaders: new Headers(),
  };
}

/** An emptied database with the owner signed in: the context their requests get. */
export async function ownerContext() {
  const context = await emptyContext();
  const owner = { name: "Ada", email: "ada@example.com", password: "correct horse battery", setupCode: context.setupCode };
  const { ownerId } = await call(router.auth.setup, owner, { context });
  const res = await context.auth.api.signInEmail({ body: { email: owner.email, password: owner.password }, returnHeaders: true });
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  await forgetSignIn(context.db, ownerId);
  const [workspace] = await context.db.select({ workspaceId: schema.workspaces.id, organizationId: schema.workspaces.organizationId }).from(schema.workspaces);
  return { ...context, ownerId, ...workspace!, headers: new Headers({ cookie }) };
}

/**
 * A second workspace of the owner's organization, and the owner's requests pinned to each (with two,
 * a request names its workspace). What a test makes through `b` is the second workspace's, and so is
 * every row it names: a database may keep each reference within one workspace.
 */
export async function secondWorkspace(owner: Awaited<ReturnType<typeof ownerContext>>, workspaceId = "ws_b") {
  await owner.db.insert(schema.workspaces).values({ id: workspaceId, organizationId: owner.organizationId });
  const at = (id: string) => ({
    ...owner,
    workspaceId: id,
    headers: new Headers({ cookie: owner.headers.get("cookie")!, [ORGANIZATION_HEADER]: owner.organizationId, [WORKSPACE_HEADER]: id }),
  });
  return { a: at(owner.workspaceId), b: at(workspaceId) };
}

/** Holds (`hold`), or releases, the owner's workspace, as its procedure does. */
export const setHeld = (
  { db, workspaceId, ownerId }: Pick<Awaited<ReturnType<typeof ownerContext>>, "db" | "workspaceId" | "ownerId">,
  hold: boolean,
  now = new Date(),
) =>
  db.transaction(async (tx) => {
    await lockHold(tx, workspaceId);
    await markHeld(tx, { workspaceId, ownerId, hold, now });
  });

/** Has the runner report containers, or none: without, what its sessions started may go on, and it keeps every hold away. */
export const contained = (db: Db, runnerId: string, sandboxed = true) =>
  db
    .update(schema.runners)
    .set({ clis: { claude: "2.1.337", modelKeys: ["anthropic"], sandboxed } })
    .where(eq(schema.runners.id, runnerId));

/** A runner and a harness on it, inserted in `workspaceId`, for a fixture's agent of that workspace. */
export async function harnessIn(db: Db, workspaceId: string, ownerId: string, harnessId = `harness_${workspaceId}`) {
  const runnerId = `runner_${harnessId}`;
  await db.insert(schema.runners).values({ id: runnerId, workspaceId, ownerId, name: "Elsewhere", openSessions: {} });
  await db
    .insert(schema.harnesses)
    .values({ id: harnessId, workspaceId, ownerId, name: "Elsewhere", runnerId, kind: "claude-code", permissionMode: "default" });
  return { runnerId, harnessId };
}

/**
 * Another person of the owner's organization, signed in on the same app: an organization member
 * with `role` in the owner's workspace. Gives the context their requests get.
 */
export async function personContext(owner: Awaited<ReturnType<typeof ownerContext>>, id: string, role: "manager" | "member" | "reader") {
  await owner.db.insert(schema.user).values({ id, name: id, email: `${id}@example.com` });
  await owner.db.insert(schema.organizationMembers).values({ organizationId: owner.organizationId, userId: id, role: "member" });
  await owner.db.insert(schema.workspaceMembers).values({ workspaceId: owner.workspaceId, userId: id, role });
  return signedInAs(owner, id);
}

/** The context the requests of `id` get, who is in the database (`<id>@example.com`) and has no account yet. */
export async function signedInAs<C extends Pick<Awaited<ReturnType<typeof emptyContext>>, "db" | "auth">>(context: C, id: string) {
  const password = `${id}'s password`;
  await context.db.insert(schema.account).values({
    id: `acct_${id}`,
    accountId: id,
    providerId: "credential",
    userId: id,
    password: await (await context.auth.$context).password.hash(password),
  });
  const res = await context.auth.api.signInEmail({ body: { email: `${id}@example.com`, password }, returnHeaders: true });
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  await forgetSignIn(context.db, id);
  return { ...context, ownerId: id, headers: new Headers({ cookie }) };
}

/** A fixture's own sign-in leaves no Audit row: a test reads the rows of what it does itself. */
const forgetSignIn = (db: Db, userId: string) =>
  db.delete(schema.audit).where(and(eq(schema.audit.ownerId, userId), eq(schema.audit.action, "profile.signedIn")));

/** The code an authenticator app shows now for the secret in `totpURI` (RFC 6238: SHA-1, 30 s, six digits). */
export function totpCode(totpURI: string): string {
  const bits = [...new URL(totpURI).searchParams.get("secret")!]
    .map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0"))
    .join("");
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const mac = createHmac("sha1", Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2))))
    .update(counter)
    .digest();
  return String((mac.readUInt32BE(mac.at(-1)! & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** Turns two-factor on for the signed-in person of `context`, whose password is `password`: their secret's URI, backup codes and new session. */
export async function enrollTwoFactor({ auth, headers }: { auth: Auth; headers: Headers }, password: string) {
  const made = await auth.api.enableTwoFactor({ headers, body: { password } });
  if (made.method !== "totp") throw new Error("no authenticator secret made");
  const confirmed = await auth.api.verifyTOTP({ headers, body: { code: totpCode(made.totpURI) }, returnHeaders: true });
  return { totpURI: made.totpURI, backupCodes: made.backupCodes, headers: new Headers({ cookie: cookiesOf(confirmed.headers) }) };
}

/** The cookies an answer sets, as the next request sends them. */
export const cookiesOf = (headers: Headers) =>
  headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

/** Until restored, writing an Audit row of `action` in a transaction fails, as a statement on a lost connection would. */
export function failingAudit(db: Db, action: AuditAction) {
  const failing = <T extends Pick<Db, "insert" | "transaction">>(tx: T): T => {
    const insert = tx.insert.bind(tx);
    tx.insert = ((table: Parameters<typeof insert>[0]) => {
      const into = insert(table);
      if (table !== schema.audit) return into;
      return {
        values: (row: { action?: string }) => {
          if (row.action === action) throw new Error(`${action} not written`);
          return into.values(row as never);
        },
      };
    }) as typeof tx.insert;
    // In a savepoint too.
    const nested = tx.transaction.bind(tx);
    tx.transaction = ((work: (inner: Tx) => Promise<unknown>, config?: never) => nested((inner) => work(failing(inner)), config)) as typeof tx.transaction;
    return tx;
  };
  const transaction = db.transaction.bind(db);
  return vi.spyOn(db, "transaction").mockImplementation((work, config) => transaction((tx) => work(failing(tx)), config));
}

/**
 * Approves a Job's proposal as `userId`'s answer to its approval does (`questions.answer`), straight
 * in the rows: the proposal approved, its approval answered by them, so a manager's item checks them.
 */
export async function approveAs(db: Db, proposalId: string, userId: string) {
  const [proposal] = await db.select({ runId: schema.proposals.runId }).from(schema.proposals).where(eq(schema.proposals.id, proposalId));
  const questionId = `q_${proposalId}`;
  await db.insert(schema.questions).values({
    id: questionId,
    ownerId: userId,
    addresseeId: userId,
    runId: proposal!.runId,
    placement: "notifications",
    kind: "approval",
    status: "answered",
    proposalId,
    payload: { kind: "permission", toolName: "request_approval", input: { proposal: proposalId }, canAlwaysAllow: false },
    answer: { kind: "permission", decision: "allow" },
    answeredAt: new Date(),
    answeredBy: { type: "user", userId },
  });
  await db.update(schema.proposals).set({ status: "approved", questionId }).where(eq(schema.proposals.id, proposalId));
}

/**
 * A hub that records what it writes, for tests of the CLI adapter without a runner: its runner is
 * online while `online` says so, on one connection that never ends, where a numbered input
 * (`sendInput`, protocol 43) is written once.
 */
export function recordingHub(sent: ServerToRunner[], online = () => true): RunnerHub {
  // One connection that never ends: each session's highest number written on it.
  const written = new Map<string, number>();
  const hub: Pick<RunnerHub, "isOnline" | "isConnected" | "readyConnection" | "draining" | "send" | "sendInput" | "inputOnItsWay" | "decided" | "decide"> = {
    isOnline: () => online(),
    isConnected: () => online(),
    draining: async () => null,
    readyConnection: () => (online() ? "conn_test" : null),
    send: async (_runnerId, msg) => (online() ? (sent.push(msg), "conn_test") : false),
    sendInput: async (_runnerId, msg) => {
      if (!online()) return "offline";
      const sessionId = msg.type === "session.start" ? msg.start.sessionId : msg.sessionId;
      if (msg.n <= (written.get(sessionId) ?? 0)) return "carried";
      written.set(sessionId, msg.n);
      sent.push(msg);
      return "written";
    },
    inputOnItsWay: (_runnerId, sessionId, n) => online() && n <= (written.get(sessionId) ?? 0),
    // No catch-up runs on it: nothing waits for one.
    decided: () => null,
    decide: () => {},
  };
  return hub as RunnerHub;
}

// Any signed-in context: the owner's, a person's, or one pinned to a workspace.
type Approver = { db: Db; headers: Headers };

/** A machine's pairing request, approved by `context`'s person in their workspace as a runner named `name`: not yet collected. */
export async function addRunner(context: Approver, name = "Workstation", enroll = false) {
  const secret = randomBytes(32).toString("base64url");
  const { code } = await requestPairing(context.db, secret, { name: "box", os: "linux 6.8", arch: "x64", version: "0.0.0-test" }, "192.0.2.1");
  const { runnerId } = await call(router.runners.approvePairing, { code, name, enroll }, { context: context as never });
  return { runnerId, code, secret };
}

/** Collects an approved request as a machine whose operator confirms it does: shown, then accepted for that approval. */
export async function collectAccepted(db: Db, secret: string) {
  const shown = await collectPairing(db, secret);
  return shown.status === "approved" ? collectPairing(db, secret, { runnerId: shown.runnerId, accept: true }) : shown;
}

/** A runner paired as a machine pairs: requested, approved by `context`'s person, and collected with its secret. */
export async function pairRunner(context: Approver, name = "Workstation") {
  const { runnerId, secret } = await addRunner(context, name);
  const collected = await collectAccepted(context.db, secret);
  if (collected.status !== "paired") throw new Error(`pairing ${collected.status}`);
  return { runnerId, token: collected.token };
}

/** A runner paired by `actorId`, a manager of `scope`'s workspace, without a request context. */
export async function pairIn(db: Db, actorId: string, scope: { organizationId: string; workspaceId: string }, name = "Workstation") {
  const secret = randomBytes(32).toString("base64url");
  const { code } = await requestPairing(db, secret, { name: "box", os: "linux 6.8", arch: "x64", version: "0.0.0-test" }, null);
  const { runnerId } = await approvePairing(db, actorId, { code, name, enroll: false }, scope);
  const collected = await collectAccepted(db, secret);
  if (collected.status !== "paired") throw new Error(`pairing ${collected.status}`);
  return { runnerId, token: collected.token };
}

/** A fixture runner whose last report detected both CLIs, and listed no session. */
export async function runnerWithClis(context: Approver, name = "Workstation") {
  const runner = await pairRunner(context, name);
  await context.db
    .update(schema.runners)
    .set({
      clis: { claude: "2.1.248", codex: { version: "0.166.0", signedIn: true } },
      lastSeenAt: new Date(),
      openSessions: {},
    })
    .where(eq(schema.runners.id, runner.runnerId));
  return runner;
}

/** Starts a real Job in the owner's workspace so owner-session tests reach the procedure's guard. */
export async function jobIdentity(context: Awaited<ReturnType<typeof ownerContext>>, agentId?: string) {
  if (!agentId) {
    const { runnerId } = await runnerWithClis(context, "Job runner");
    const harness = await call(router.harnesses.create, { name: "Job harness", runnerId, kind: "codex", permissionMode: "default" }, { context });
    const agent = await call(router.agents.create, { name: "Job agent", harnessId: harness.id, systemPrompt: "" }, { context });
    agentId = agent.id;
  }
  const trigger = await call(
    router.triggers.create,
    { name: "Start", agentId, instructions: "Start the job", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  return { runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId };
}

/**
 * The step of the Job that holds its session, once it has one. A button's Job has two steps, its
 * trigger's (no session) and the agent's, and a select without an order may give either: the
 * first row read is not the Job's session.
 */
export async function launchedStep(db: Db, runId: string) {
  return vi.waitFor(
    async () => {
      const steps = await db.select().from(schema.stepRuns).where(eq(schema.stepRuns.runId, runId));
      const step = steps.find((s) => s.sessionId);
      if (!step) throw new Error("no step has a session yet");
      return step as typeof step & { sessionId: string };
    },
    { timeout: 15_000 },
  );
}

/**
 * A Job's own step, by its node (`JOB_STEP`). A Job made from a trigger has its trigger's step too,
 * and a select without an order gives either first: on PostgreSQL, the trigger's once the table has
 * statistics and is read in a sequential scan.
 */
export async function jobStepOf(db: Db, runId: string) {
  const [step] = await db
    .select()
    .from(schema.stepRuns)
    .where(and(eq(schema.stepRuns.runId, runId), eq(schema.stepRuns.nodeId, JOB_STEP)));
  if (!step) throw new Error(`no Job step in ${runId}`);
  return step;
}

/** Makes a test Job one a schedule fired: no person stands behind it, so it has no person's rights. */
export async function firedBySchedule(context: { db: Db }, runId: string) {
  await context.db
    .update(schema.runs)
    .set({ cause: { kind: "schedule", scheduledFor: new Date().toISOString(), depth: 0 } })
    .where(eq(schema.runs.id, runId));
}

/**
 * What `read` gives once it gives something, read again at each event of the run (each published
 * once its change is written): it waits as long as the run's work takes, where a poll gives up
 * after a fixed time.
 */
export function whenRun<T>(engine: Engine, runId: string, read: () => Promise<T | undefined>): Promise<T> {
  return new Promise((resolve, reject) => {
    const check = () =>
      read().then((value) => {
        if (value === undefined) return;
        unsubscribe();
        resolve(value);
      }, reject);
    const unsubscribe = engine.events.subscribe(runId, () => void check());
    void check();
  });
}

/** The run once it has ended (`whenRun`). */
export function runEnded(engine: Engine, runId: string): Promise<typeof schema.runs.$inferSelect> {
  return whenRun(engine, runId, async () => {
    const [run] = await engine.db.select().from(schema.runs).where(eq(schema.runs.id, runId));
    return run && !ACTIVE_RUN.includes(run.status) ? run : undefined;
  });
}

/** The run's pending question once it asks one (`whenRun`). */
export function pendingQuestion(engine: Engine, runId: string): Promise<typeof schema.questions.$inferSelect> {
  return whenRun(engine, runId, async () => {
    const [q] = await engine.db
      .select()
      .from(schema.questions)
      .where(and(eq(schema.questions.runId, runId), eq(schema.questions.status, "pending")));
    return q;
  });
}

/** Narrows a harness view to a CLI one, for tests that made it so. */
/** `text` as a prompt shows someone else's text (`engine/prompt-data.ts`): alone in a block of a fresh tag. */
export function inDataBlock(text: string): RegExp {
  return new RegExp(`<(data-[0-9a-f]{32})>\\n${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n</\\1>`);
}

/**
 * `text` with each data block's random tag masked, by order of first use (`data-tag-1`…): two texts
 * that differ only by their tags are equal, and a block closed by another tag than its own is not.
 */
export function untagged(text: string): string {
  const seen = new Map<string, number>();
  return text.replaceAll(/data-[0-9a-f]{32}/g, (tag) => `data-tag-${seen.get(tag) ?? (seen.set(tag, seen.size + 1), seen.size)}`);
}

export function asCli<H extends { type: string }>(harness: H): Extract<H, { type: "cli" }> {
  if (harness.type !== "cli") throw new Error("expected a CLI harness");
  return harness as Extract<H, { type: "cli" }>;
}
export { openGuardedDb, pgliteClient, recordScopes } from "../db/test-support.ts";

/** The caller's Stem, made on `harnessId` if they had none, with the chat and the review it is made with. */
export async function stemOf(context: Awaited<ReturnType<typeof ownerContext>>, harnessId: string) {
  const stem = await call(router.agents.ensureAssistant, { harnessId }, { context });
  const { triggers } = schema;
  const [review] = await context.db
    .select({ id: triggers.id })
    .from(triggers)
    .where(and(eq(triggers.agentId, stem.agentId), eq(triggers.kind, "schedule")));
  return { ...stem, triggerId: stem.triggerId!, reviewId: review!.id };
}

/**
 * The Job's session as a cloud harness runs it (`onCloudHarness`): what may read text from outside
 * the workspace (`PlatformTool.steers`) until a CLI session can run steered.
 */
export async function onCloudSession(db: Db, runId: string): Promise<void> {
  await db
    .update(schema.stepRuns)
    .set({ harness: { type: "cloud" } as never })
    .where(eq(schema.stepRuns.runId, runId));
}

/**
 * A running session of `agentId`'s Job on `runnerId` (its run's snapshot null: the agent's skills and plugins as they are
 * now): what lets that runner fetch them (`skills/runner-access.ts`). Its session id.
 */
export async function liveSession(db: Db, place: { workspaceId: string; ownerId: string }, runnerId: string, agentId: string, id = `run_live_${runnerId}`) {
  await db.insert(schema.runs).values({ id, ...place, source: "agent", agentId, version: 1, status: "running" });
  await db.insert(schema.stepRuns).values({ id: `${id}_step`, runId: id, nodeId: "job", status: "running", runnerId, sessionId: `${id}_ses` });
  return `${id}_ses`;
}
