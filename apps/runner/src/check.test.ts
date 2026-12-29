import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECK_REFUSALS, type CheckRunMessage } from "@dispand/runner-protocol";
import { afterEach, expect, test } from "vitest";
import { CHECK_BUSY, CHECK_NO_SANDBOX, CHECK_SCRATCH, CHECK_STOPPING, runCheck, Tail } from "./check.ts";
import type { Narrowing } from "./sandbox/egress.ts";
import type { Sandbox, Worker } from "./sandbox/worker.ts";
import { Sessions } from "./sessions.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe" })
    .toString()
    .trim();

/** A runner root and a repository (a local bare one, standing for a public one) whose `fix/login` was pushed. */
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dispand-check-")));
  dirs.push(root);
  const origin = join(root, "origin.git");
  git(root, "init", "-q", "--bare", origin);
  const shop = join(root, "shop");
  mkdirSync(shop, { recursive: true });
  git(shop, "init", "-q");
  git(shop, "remote", "add", "origin", origin);
  writeFileSync(join(shop, "README.md"), "hello\n");
  git(shop, "add", ".");
  git(shop, "commit", "-q", "-m", "one");
  git(shop, "push", "-q", "origin", "HEAD:main");
  git(shop, "checkout", "-q", "-b", "fix/login");
  writeFileSync(join(shop, "fix.txt"), "fixed\n");
  git(shop, "add", ".");
  git(shop, "commit", "-q", "-m", "fix");
  git(shop, "push", "-q", "origin", "fix/login");
  const sha = git(shop, "rev-parse", "HEAD");
  // Committed, never pushed: not what is checked.
  writeFileSync(join(shop, "loose.txt"), "loose\n");
  git(shop, "add", ".");
  git(shop, "commit", "-q", "-m", "loose");
  const msg = (command: string, more: Partial<CheckRunMessage> = {}): CheckRunMessage => ({
    ...{ type: "check.run", requestId: "req_1", repository: `file://${origin}`, branch: "fix/login" },
    ...{ command, timeoutMs: 60_000, ...more },
  });
  return { root, shop, sha, msg };
}

/**
 * A sandbox whose worker runs on this machine, standing for the runner image's container: what it was given, a process
 * group of its own, and a removal that ends it (`removals` counted).
 */
function localSandbox() {
  const made: { mounts: string[]; options: unknown }[] = [];
  const probes: string[][] = [];
  let removals = 0;
  const sandbox = {
    runtime: "runsc",
    worker: async (work: string, _cli: string, mounts: string[], options: unknown) => {
      made.push({ mounts, options });
      let pid: number | undefined;
      return {
        probe: (argv: string[]) => {
          probes.push(argv);
          const child = spawn(argv[0]!, argv.slice(1), { cwd: work, env: { PATH: process.env.PATH, HOME: work }, detached: true, stdio: "pipe" });
          pid = child.pid;
          return child;
        },
        remove: async () => {
          removals += 1;
          try {
            if (pid) process.kill(-pid, "SIGKILL");
          } catch {
            // Gone already.
          }
        },
      } as unknown as Worker;
    },
  } as unknown as Sandbox;
  return {
    sandbox,
    made,
    probes,
    removals: () => removals,
    deps: (root: string, more: object = {}) => ({ root, sandbox, remove: (w: Worker) => w.remove(), ...more }),
  };
}

test("a check runs on the branch's pushed commit, cloned alone, and says the commit, its exit code and the end of its output", async () => {
  const s = setup();
  const local = localSandbox();
  // That commit alone: none of the history, nothing that wasn't pushed.
  const passed = await runCheck(s.msg('test -f fix.txt && test ! -f loose.txt && test "$(git rev-list --count HEAD)" = 1 && echo fine'), local.deps(s.root));
  expect(passed).toMatchObject({ type: "check.ran", requestId: "req_1", sha: s.sha, exitCode: 0, output: "fine\n" });
  expect(passed.error).toBeUndefined();
  const failed = await runCheck(s.msg("echo broken >&2; exit 3"), local.deps(s.root));
  expect(failed).toMatchObject({ sha: s.sha, exitCode: 3, output: "broken\n" });
  // Nothing of it is left behind.
  expect(readdirSync(join(s.root, "checks"))).toEqual([]);
});

test("a check past its time limit is stopped, with what it wrote so far", async () => {
  const s = setup();
  const local = localSandbox();
  const ran = await runCheck(s.msg("echo started; sleep 30", { timeoutMs: 1500 }), local.deps(s.root));
  expect(ran).toMatchObject({ sha: s.sha, timedOut: true, output: "started\n" });
  expect(ran.exitCode).toBeUndefined();
  // Its worker ends itself soon after, its supervisor gone: its first process kills the rest.
  expect(local.probes[0]!.slice(0, 5)).toEqual(["timeout", "-s", "KILL", "32s", "sh"]);
});

test("a check whose worker took all of its time limit to make runs nothing", async () => {
  const s = setup();
  const local = localSandbox();
  let at = 0;
  const ran = await runCheck(s.msg("echo ran", { timeoutMs: 1000 }), local.deps(s.root, { now: () => (at += 1000) }));
  expect(ran.error).toMatch(/didn't start within its time limit/);
  expect(local.probes).toEqual([]);
});

test("a check the runner's stop ends is stopped at once, and says the runner is stopping", async () => {
  const s = setup();
  const local = localSandbox();
  const stop = new AbortController();
  const started = Date.now();
  const running = runCheck(s.msg("echo started; sleep 30"), local.deps(s.root, { signal: stop.signal }));
  setTimeout(() => stop.abort(), 1000);
  expect(await running).toMatchObject({ error: CHECK_STOPPING });
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(readdirSync(join(s.root, "checks"))).toEqual([]);
});

test("a check stopped before Docker made its container is removed again once it is made", async () => {
  const s = setup();
  const local = localSandbox();
  const stop = new AbortController();
  // The first removal finds no container yet, as when the stop comes just after `docker run` starts.
  let early = true;
  const deps = local.deps(s.root, {
    signal: stop.signal,
    remove: async (w: Worker) => {
      if (early) return void (early = false);
      await w.remove();
    },
  });
  const started = Date.now();
  const running = runCheck(s.msg("echo started; sleep 30"), deps);
  setTimeout(() => stop.abort(), 1000);
  expect(await running).toMatchObject({ error: CHECK_STOPPING });
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(local.removals()).toBeGreaterThanOrEqual(1);
});

test("a check that can't run says why, and runs nothing: a repository it can't reach, no such branch", async () => {
  const s = setup();
  const local = localSandbox();
  const marker = join(s.root, "ran");
  const command = `touch ${marker}`;
  for (const more of [{ repository: `file://${join(s.root, "missing.git")}` }, { branch: "nope" }]) {
    const ran = await runCheck(s.msg(command, more), local.deps(s.root));
    expect(ran.error).toMatch(/^The check couldn't run: /);
    expect(ran.sha).toBeUndefined();
  }
  expect(readdirSync(s.root)).not.toContain("ran");
});

test("a check through the gateway clones by the supervisor with its token, its worker narrowed", async () => {
  const s = setup();
  const local = localSandbox();
  const gateway = { token: "dc_check", narrow: ["registry.npmjs.org"] };
  expect(await runCheck(s.msg("echo fine", { gateway }), local.deps(s.root, { server: "https://dispand.test" }))).toMatchObject({ exitCode: 0 });
  const { options } = local.made.at(-1) as { options: { git: { server: string; token: () => string }; narrowing: Narrowing; publicOnly: boolean } };
  expect(options).toMatchObject({ model: false, publicOnly: true, scratch: CHECK_SCRATCH, git: { server: "https://dispand.test" } });
  // Taken back once it cloned: the command ran with none of the gateway's access.
  expect(options.git.token()).toBeUndefined();
  expect([options.narrowing.allows("registry.npmjs.org", 443), options.narrowing.allows("example.com", 443)]).toEqual([true, false]);
  // A repository the gateway didn't serve says so, not that it isn't public; with no server, none runs.
  const missing = { repository: `file://${join(s.root, "missing.git")}`, gateway };
  expect(await runCheck(s.msg("true", missing), local.deps(s.root, { server: "https://dispand.test" }))).toMatchObject({ error: CHECK_REFUSALS.served });
  expect(await runCheck(s.msg("true", { gateway }), local.deps(s.root))).toMatchObject({ error: CHECK_REFUSALS.notStarted });
});

test("an output's tail keeps its last characters, storable", () => {
  const tail = new Tail(5);
  tail.push(Buffer.from("abc"));
  tail.push("def\u0000g");
  expect(tail.value()).toBe("defg");
});

test("a runner takes a check only with a sandbox, at most a few at once; never rejects; a revocation stops it", async () => {
  const s = setup();
  const local = localSandbox();
  const sessions = (sandbox?: Sandbox) =>
    new Sessions({ server: "http://127.0.0.1:9", roots: [s.root], allowBypass: true }, () => undefined, {
      resumeMap: join(s.root, "state", "sessions.json"),
      claudeVersion: "2.1.311",
      ...(sandbox ? { sandbox } : {}),
    });
  // A plain install runs none, even with allowBypass, nor a runner image on runc: only gVisor runs a Job's commit.
  expect(await sessions().runCheck(s.msg("true"))).toMatchObject({ error: CHECK_NO_SANDBOX });
  expect(await sessions({ ...local.sandbox, runtime: "runc" } as Sandbox).runCheck(s.msg("true"))).toMatchObject({ error: CHECK_NO_SANDBOX });
  const runner = sessions(local.sandbox);
  expect(await runner.runCheck(s.msg("echo fine"))).toMatchObject({ sha: s.sha, exitCode: 0 });
  // Its worker sees no run folder, reaches only the public internet with no model key, and was removed after.
  expect(local.made.at(-1)).toEqual({ mounts: [], options: { model: false, publicOnly: true, scratch: CHECK_SCRATCH } });
  expect(local.removals()).toBe(1);
  // A stopped Job's check is removed at once (`check.stop`), the others run on; a stop for one that ended changes nothing.
  const one = runner.runCheck(s.msg("sleep 30", { requestId: "req_job" }));
  setTimeout(() => runner.stopCheck({ type: "check.stop", requestId: "req_job" }), 1000);
  expect(await one).toMatchObject({ error: CHECK_STOPPING });
  runner.stopCheck({ type: "check.stop", requestId: "req_job" });
  const running = [1, 2, 3, 4].map((n) => runner.runCheck(s.msg("sleep 30", { requestId: `req_${n}` })));
  expect(await runner.runCheck(s.msg("true"))).toMatchObject({ error: CHECK_BUSY });
  // Among several, only the one named stops.
  setTimeout(() => runner.stopCheck({ type: "check.stop", requestId: "req_1" }), 1000);
  expect(await running[0]).toMatchObject({ error: CHECK_STOPPING });
  setTimeout(() => runner.stopAll("revoked"), 200);
  for (const ran of await Promise.all(running.slice(1))) expect(ran).toMatchObject({ error: CHECK_STOPPING });
});
