import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { selfTest } from "./self-test.ts";
import { Sandbox } from "./worker.ts";

const CHECKS =
  "non-root no-capability no-new-privileges read-only-image no-runner-config no-docker-socket no-direct-metadata metadata-refused-by-the-route no-host";

/** A sandbox on a stand-in docker, whose `run` of `broken` (the host's addresses, or the probe) fails until `<dir>/fixed` exists; the probe then passes `checks`. */
async function setup(broken: "helper" | "probe" | "none", checks = CHECKS) {
  // A sandbox refuses to run as root, which a container's tests may.
  vi.spyOn(process, "getuid").mockReturnValue(1000);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const dir = await realpath(await mkdtemp(join(tmpdir(), "self-test-")));
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });
  const docker = join(dir, "docker");
  await writeFile(
    docker,
    `#!/bin/sh
case "$1" in
  run)
    case "$*" in *"--network host"*) kind=helper;; *) kind=probe;; esac
    [ $kind != ${broken} ] || [ -e "${dir}/fixed" ] || { echo "no space left on device" >&2; exit 125; }
    if [ $kind = helper ]; then read _; echo '["192.0.2.1"]'; else for c in ${checks}; do echo "pass:$c"; done; fi;;
  container) echo "No such container" >&2; exit 1;;
esac
`,
  );
  await chmod(docker, 0o755);
  const sandbox = new Sandbox({ image: "worker", runtime: "runsc", stateDir: dir, stateSource: dir, network: "none", docker });
  await sandbox.sweep();
  const results: boolean[] = [];
  await selfTest(sandbox, join(dir, "root"), join(dir, "config.json"), (passed) => results.push(passed), 20);
  return { results, errors, fix: () => writeFile(join(dir, "fixed"), "") };
}

test.each([
  ["the host's addresses couldn't be read", "helper", "host-addresses"],
  ["its probe worker didn't start", "probe", "probe-worker"],
] as const)("a self-test that didn't run because %s runs again until it does", async (_name, broken, check) => {
  const { results, errors, fix } = await setup(broken);
  expect(results).toEqual([false]);
  expect(errors.mock.calls[0]![0]).toContain(`failed the sandbox self-test (${check})`);
  await fix();
  await vi.waitFor(() => expect(results.at(-1)).toBe(true), { timeout: 5000 });
});

test("a host that failed a check isn't tested again", async () => {
  const { results } = await setup("none", CHECKS.replace(" no-host", ""));
  await new Promise((r) => setTimeout(r, 300));
  expect(results).toEqual([false]);
});

test.each([
  ["a full disk", "ENOSPC", true],
  ["any other error", "EACCES", false],
])("a self-test that threw on %s (%s) is run again: %s", async (_name, code, again) => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => void vi.restoreAllMocks());
  const dir = await realpath(await mkdtemp(join(tmpdir(), "self-test-")));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  let runs = 0;
  const sandbox = {
    runtime: "runsc",
    selfTest: async () => {
      if (runs++ === 0) throw Object.assign(new Error("no space left"), { code });
      return [];
    },
  } as unknown as Sandbox;
  const results: boolean[] = [];
  await selfTest(sandbox, dir, join(dir, "config.json"), (passed) => results.push(passed), 20);
  expect(errors.mock.calls[0]![0]).toContain("didn't run");
  await new Promise((r) => setTimeout(r, 300));
  expect(results).toEqual(again ? [true] : []);
});
