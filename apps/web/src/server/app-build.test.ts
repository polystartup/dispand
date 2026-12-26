import { Engine, PushSender, Scheduler } from "@dispand/domain";
import { cookiesOf, enrollTwoFactor, ownerContext, recordingDb, recordScopes } from "@dispand/domain/test-support";
import { verifyPassword } from "better-auth/crypto";
import { buildApp as buildThroughEntry } from "../server.ts";
import { expect, onTestFinished, test, vi } from "vitest";
import { buildApp } from "./app.ts";
import { loadServerConfig } from "./config.ts";

test("buildApp builds on a database without migrating, recovering or starting anything", async () => {
  const { db, statements } = await recordingDb();
  const config = loadServerConfig({ DATABASE_URL: "pglite://memory" }, "development");
  const timers = vi.spyOn(globalThis, "setInterval");
  const recover = vi.spyOn(Engine.prototype, "recover");
  const scheduler = vi.spyOn(Scheduler.prototype, "start");
  const push = vi.spyOn(PushSender.prototype, "start");
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const app = buildApp(db, config);
  const other = buildApp(db, config);
  onTestFinished(async () => {
    for (const built of [app, other]) {
      await built.hub.close();
      await built.engine.stop();
    }
  });
  expect(app.db).toBe(db);
  // No query at all: no migration, sync, recovery or sweep.
  expect(statements).toEqual([]);
  expect(timers).not.toHaveBeenCalled();
  expect(recover).not.toHaveBeenCalled();
  expect(scheduler).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
  // Each build owns its instances: nothing is shared through the process.
  for (const key of ["hub", "engine", "scheduler", "dataEvents", "push"] as const) expect(other[key]).not.toBe(app[key]);
});

test("buildApp with authDb sends Better Auth's queries there", async () => {
  const owner = await ownerContext();
  const domain = await recordScopes(owner.db);
  const identity = await recordingDb(owner.db);
  const config = loadServerConfig({ DATABASE_URL: "pglite://memory" }, "development");
  // Through the entry other servers build with, so its option reaches the app.
  const app = await buildThroughEntry(domain.db, { ...config, baseURL: "https://dispand.test" }, { authDb: identity.db });
  onTestFinished(async () => {
    await app.hub.close();
    await app.engine.stop();
  });
  expect(app.authDb).toBe(identity.db);
  // The test contexts' owner has a test hash, which the app can't check: the app hashes the password again.
  const auth = await app.auth.$context;
  await auth.internalAdapter.updatePassword(owner.ownerId, await auth.password.hash("correct horse battery"));
  const signIn = await app.auth.api.signInEmail({ body: { email: "ada@example.com", password: "correct horse battery" }, returnHeaders: true });
  const cookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const session = await app.auth.api.getSession({ headers: new Headers({ cookie }) });
  expect(session?.user.email).toBe("ada@example.com");
  expect(identity.statements.some((s) => s.includes('"session"'))).toBe(true);
  expect(identity.statements.filter((s) => s.includes('"audit"'))).toEqual([]);
  // The guarded domain database (a statement with no scope would have thrown) saw the sign-in's Audit row alone: the workspaces it goes to, then the row.
  const seen = domain.statements.map((s) => JSON.stringify(s));
  expect(seen.filter((s) => s.includes("insert into")).map((s) => s.includes('insert into \\"audit\\"'))).toEqual([true]);
  expect(seen.filter((s) => /(from|join|into|update) \\"(session|account|verification|two_factor)\\"/.test(s))).toEqual([]);
});

test("turning two-factor on through a separate authDb writes its Audit row on the domain database, as the person", async () => {
  const owner = await ownerContext();
  const domain = await recordScopes(owner.db);
  const identity = await recordingDb(owner.db);
  const config = loadServerConfig({ DATABASE_URL: "pglite://memory" }, "development");
  const app = buildApp(domain.db, { ...config, baseURL: "https://dispand.test" }, { authDb: identity.db });
  onTestFinished(async () => {
    await app.hub.close();
    await app.engine.stop();
  });
  const { password, internalAdapter } = await app.auth.$context;
  await internalAdapter.updatePassword(owner.ownerId, await password.hash("correct horse battery"));
  const signIn = await app.auth.api.signInEmail({ body: { email: "ada@example.com", password: "correct horse battery" }, returnHeaders: true });
  await enrollTwoFactor({ auth: app.auth, headers: new Headers({ cookie: cookiesOf(signIn.headers) }) }, "correct horse battery");
  expect(identity.statements.some((s) => s.includes('update "two_factor"'))).toBe(true);
  expect(identity.statements.filter((s) => s.includes('"audit"'))).toEqual([]);
  // The guarded domain database refuses a statement with no scope: the sign-in's row and this one were written in the person's.
  expect(domain.statements.filter((s) => JSON.stringify(s).includes("insert into")).length).toBe(2);
});

test("the app hashes passwords with Better Auth's scrypt, never the tests' fast hasher", async () => {
  const { db } = await recordingDb();
  const config = loadServerConfig(
    {
      DATABASE_URL: "pglite://memory",
      BETTER_AUTH_URL: "https://dispand.test",
      BETTER_AUTH_SECRET: "production-secret-production-secret",
      DISPAND_SETUP_CODE: "production-setup-code",
      DISPAND_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
      DISPAND_FILES_DIR: "/nonexistent",
    },
    "production",
  );
  // Through the entry other servers build with too.
  const app = await buildThroughEntry(db, config);
  onTestFinished(async () => {
    await app.hub.close();
    await app.engine.stop();
  });
  const hash = await (await app.auth.$context).password.hash("correct horse battery");
  // scrypt's salt:key, in hex.
  expect(hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
  expect(await verifyPassword({ hash, password: "correct horse battery" })).toBe(true);
});

test("buildApp keeps first-run setup on unless told otherwise", async () => {
  const { db } = await recordingDb();
  const config = loadServerConfig({ DATABASE_URL: "pglite://memory" }, "development");
  const [on, off] = [buildApp(db, config), buildApp(db, config, { setup: false })];
  onTestFinished(async () => {
    for (const built of [on, off]) {
      await built.hub.close();
      await built.engine.stop();
    }
  });
  expect([on.setup, off.setup]).toEqual([true, false]);
});

test("buildApp gives the procedures the invitation e-mail an entry sends, and none by default", async () => {
  const { db } = await recordingDb();
  const config = loadServerConfig({ DATABASE_URL: "pglite://memory" }, "development");
  const inviteEmail = async () => "sent" as const;
  // Through the entry other servers build with, so its option reaches the app.
  const [given, plain] = [await buildThroughEntry(db, config, { inviteEmail }), buildApp(db, config)];
  onTestFinished(async () => {
    for (const built of [given, plain]) {
      await built.hub.close();
      await built.engine.stop();
    }
  });
  expect([given.inviteEmail, plain.inviteEmail]).toEqual([inviteEmail, undefined]);
});

test("buildApp's cloud calls reserve on the connection its embedder names", async () => {
  const { db } = await recordingDb();
  const config = loadServerConfig({ DATABASE_URL: "pglite://memory" }, "development");
  // Through the entry other servers build with, so its option reaches the engine.
  const app = await buildThroughEntry(db, config, { connection: "process-lease_1" });
  onTestFinished(async () => {
    await app.hub.close();
    await app.engine.stop();
  });
  expect((app.engine as unknown as { cloud: { connection: string } }).cloud.connection).toBe("process-lease_1");
});

test("buildApp hands sign-in throttling to a given storage; without one, the memory store throttles as today", async () => {
  const { db } = await recordingDb();
  const config = { ...loadServerConfig({ DATABASE_URL: "pglite://memory" }, "development"), rateLimit: true };
  const storage = { consume: vi.fn(async () => ({ allowed: false, retryAfter: 5 })) };
  // Through the entry other servers build with, so its option reaches Better Auth.
  const given = await buildThroughEntry(db, config, { rateLimitStorage: storage });
  const plain = buildApp(db, config);
  onTestFinished(async () => {
    for (const built of [given, plain]) {
      await built.hub.close();
      await built.engine.stop();
    }
  });
  const attempt = (app: typeof plain) =>
    app.auth.handler(
      new Request(new URL("/api/auth/sign-in/email", config.baseURL), {
        method: "POST",
        headers: { "content-type": "application/json", origin: config.baseURL, "x-real-ip": "192.0.2.31" },
        body: JSON.stringify({ email: "ada@example.com", password: "wrong password" }),
      }),
    );
  expect((await attempt(given)).status).toBe(429);
  expect(storage.consume).toHaveBeenCalledOnce();
  const statuses: number[] = [];
  for (let i = 0; i < 4; i++) statuses.push((await attempt(plain)).status);
  expect(statuses.slice(0, 3)).not.toContain(429);
  expect(statuses[3]).toBe(429);
  expect(storage.consume).toHaveBeenCalledOnce();
});
