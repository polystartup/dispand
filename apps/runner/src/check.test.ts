import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckRunMessage } from "@dispand/runner-protocol";
import { afterEach, expect, test } from "vitest";
import { CHECK_BUSY, CHECK_NO_SANDBOX, CHECK_STOPPING, runCheck, Tail } from "./check.ts";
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

/** A runner root with a run folder holding a copy of `origin` (a local bare repository, standing for a public one) in `shop`. */
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dispand-check-")));
  dirs.push(root);
  const origin = join(root, "origin.git");
  git(root, "init", "-q", "--bare", origin);
  const folder = join(root, "runs", "run_1");
  const shop = join(folder, "shop");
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
  // Not committed: never in the copy that is checked.
  writeFileSync(join(shop, "loose.txt"), "loose\n");
  const sha = git(shop, "rev-parse", "HEAD");
  const msg = (command: string, more: Partial<CheckRunMessage> = {}): CheckRunMessage => ({
    ...{ type: "check.run", requestId: "req_1", runKey: "run_1", repository: origin, branch: "fix/login", directory: "shop" },
    ...{ command, timeoutMs: 60_000, ...more },
  });
  return { root, folder, shop, sha, msg };
}

/**
 * A sandbox whose worker runs on this machine, standing for the runner image's container: what it was given, a process
 * group of its own, and a removal that ends it (`removals` counted).
 */
function localSandbox() {
  const made: { mounts: string[]; options: unknown }[] = [];
  let removals = 0;
  const sandbox = {
    worker: async (work: string, _cli: string, mounts: string[], options: unknown) => {
      made.push({ mounts, options });
      let pid: number | undefined;
      return {
        probe: (argv: string[]) => {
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
    removals: () => removals,
    deps: (root: string, more: object = {}) => ({ root, sandbox, remove: (w: Worker) => w.remove(), ...more }),
  };
}

test("a check runs on a clean copy of the branch's commit, and says the commit, its exit code and the end of its output", async () => {
  const s = setup();
  const local = localSandbox();
  // That commit alone: none of the copy's history.
  const passed = await runCheck(
    s.msg('test -f fix.txt && test ! -f loose.txt && test "$(git rev-list --count HEAD)" = 1 && echo fine'),
    s.folder,
    local.deps(s.root),
  );
  expect(passed).toMatchObject({ type: "check.ran", requestId: "req_1", sha: s.sha, exitCode: 0, output: "fine\n" });
  expect(passed.error).toBeUndefined();
  const failed = await runCheck(s.msg("echo broken >&2; exit 3"), s.folder, local.deps(s.root));
  expect(failed).toMatchObject({ sha: s.sha, exitCode: 3, output: "broken\n" });
  // Nothing of it is left behind.
  expect(readdirSync(join(s.root, "checks"))).toEqual([]);
});

test("a check past its time limit is stopped, with what it wrote so far", async () => {
  const s = setup();
  const local = localSandbox();
  const ran = await runCheck(s.msg("echo started; sleep 30", { timeoutMs: 1500 }), s.folder, local.deps(s.root));
  expect(ran).toMatchObject({ sha: s.sha, timedOut: true, output: "started\n" });
  expect(ran.exitCode).toBeUndefined();
});

test("a check the runner's stop ends is stopped at once, and says the runner is stopping", async () => {
  const s = setup();
  const local = localSandbox();
  const stop = new AbortController();
  const started = Date.now();
  const running = runCheck(s.msg("echo started; sleep 30"), s.folder, local.deps(s.root, { signal: stop.signal }));
  setTimeout(() => stop.abort(), 1000);
  expect(await running).toMatchObject({ error: CHECK_STOPPING });
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(readdirSync(join(s.root, "checks"))).toEqual([]);
});

test("a check that can't run says why, and runs nothing: another repository, no such branch, no such folder", async () => {
  const s = setup();
  const local = localSandbox();
  const marker = join(s.root, "ran");
  const command = `touch ${marker}`;
  const other = join(s.root, "other.git");
  git(s.root, "init", "-q", "--bare", other);
  for (const more of [{ repository: other }, { branch: "nope" }, { directory: "missing" }]) {
    const ran = await runCheck(s.msg(command, more), s.folder, local.deps(s.root));
    expect(ran.error).toMatch(/^The check couldn't run: /);
    expect(ran.sha).toBeUndefined();
  }
  expect(readdirSync(s.root)).not.toContain("ran");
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
  // A plain install runs none, even with allowBypass: it has no sandbox to run a Job's commit in.
  expect(await sessions().runCheck(s.msg("true"))).toMatchObject({ error: CHECK_NO_SANDBOX });
  const runner = sessions(local.sandbox);
  expect(await runner.runCheck(s.msg("echo fine"))).toMatchObject({ sha: s.sha, exitCode: 0 });
  // Its worker sees the run folder, reaches only the public internet with no model key, and was removed after.
  expect(local.made.at(-1)).toEqual({ mounts: [s.folder], options: { model: false, publicOnly: true } });
  expect(local.removals()).toBe(1);
  // A file where the folder was: refused, not thrown.
  expect(await runner.runCheck(s.msg("true", { directory: "shop/README.md/x" }))).toMatchObject({ error: expect.any(String) });
  const running = [1, 2, 3, 4].map(() => runner.runCheck(s.msg("sleep 30")));
  expect(await runner.runCheck(s.msg("true"))).toMatchObject({ error: CHECK_BUSY });
  setTimeout(() => runner.stopAll("revoked"), 1000);
  for (const ran of await Promise.all(running)) expect(ran).toMatchObject({ error: CHECK_STOPPING });
});
