import { call } from "@orpc/server";
import { sql } from "drizzle-orm";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { router } from "./rpc/router.ts";
import { emptyContext } from "./runners/test-support.ts";

// A failed sign-in or session query never prints its parameters (session tokens, e-mail addresses,
// password hashes): Better Auth's own printing and its router's are off, and what it logs goes
// through `logError`, which keeps only the error's kind.

afterEach(() => vi.restoreAllMocks());

const BASE = "https://dispand.test";
const owner = { name: "Ada", email: "ada@example.com", password: "correct horse battery", setupCode: "test-setup-code-0123456789" };

/** Everything printed while `run` runs: the console's methods and both streams. */
async function printed(run: () => Promise<unknown>): Promise<string> {
  const out: string[] = [];
  const keep = (...args: unknown[]) =>
    void out.push(args.map((a) => (a instanceof Error ? `${a.stack} ${String(a.cause)}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation(keep);
  for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => (keep(String(chunk)), true));
  await run();
  vi.restoreAllMocks();
  return out.join("\n");
}

const post = (path: string, body: unknown, cookie?: string) =>
  new Request(`${BASE}/api/auth${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });

test("a failed session or sign-in query prints no token, e-mail or password hash", async () => {
  const context = await emptyContext();
  await call(router.auth.setup, owner, { context });
  const signedIn = await context.auth.handler(post("/sign-in/email", { email: owner.email, password: owner.password }));
  const cookie = signedIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const token = decodeURIComponent(/session_token=([^.;]+)/.exec(cookie)![1]!);
  const { rows } = (await context.db.execute(sql`select password as hash from account`)) as unknown as { rows: { hash: string }[] };
  const hash = rows[0]!.hash;
  expect(token.length).toBeGreaterThan(10);

  // Every query on sessions fails from now on, as when the database goes away.
  await context.db.execute(sql`alter table "session" rename column "token" to "token_gone"`);
  let renamed = true;
  // The schema outlives the test on a shared PostgreSQL server: put it back whatever happens.
  onTestFinished(async () => {
    if (renamed) await context.db.execute(sql`alter table "session" rename column "token_gone" to "token"`);
    await context.db.execute(sql`drop trigger if exists refuse on account`);
    await context.db.execute(sql`drop function if exists refuse()`);
  });
  // Each failure on its own: one that throws doesn't keep the next from running.
  const failures = [
    () => context.auth.handler(new Request(`${BASE}/api/auth/get-session`, { headers: { cookie, origin: BASE } })),
    () => context.auth.handler(post("/sign-in/email", { email: owner.email, password: owner.password })),
    () => context.auth.api.getSession({ headers: new Headers({ cookie }) }),
  ];
  for (const fail of failures) {
    const failed = vi.fn();
    const whileBroken = await printed(() => fail().then((r) => (r instanceof Response && r.status >= 500 ? failed() : undefined), failed));
    expect(failed, String(failures.indexOf(fail))).toHaveBeenCalled();
    for (const secret of [token, owner.email, hash]) expect(whileBroken).not.toContain(secret);
    expect(whileBroken).not.toMatch(/Failed query|params:/);
  }

  // A password change whose write fails: its new hash is in the failed query.
  await context.db.execute(sql`alter table "session" rename column "token_gone" to "token"`);
  renamed = false;
  await context.db.execute(sql`create function refuse() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$`);
  await context.db.execute(sql`create trigger refuse before update on account for each row execute function refuse()`);
  const failed = vi.fn();
  const changing = await printed(() =>
    context.auth
      .handler(post("/change-password", { currentPassword: owner.password, newPassword: "another long password" }, cookie))
      .then((r) => (r.status >= 500 ? failed() : undefined), failed),
  );
  expect(failed).toHaveBeenCalled();
  for (const secret of [token, owner.email, hash, "another long password"]) expect(changing).not.toContain(secret);
  expect(changing).not.toMatch(/test:[0-9a-f]{64}|Failed query|params:/);
});
