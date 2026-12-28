// A check's worker (`check.ts`): its folder a bounded tmpfs where the repository's own scripts run, and nothing of it on
// the host's disk. Real gVisor in CI (DISPAND_SANDBOX_RUNTIME=runsc, DISPAND_SANDBOX_IMAGE).
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { CHECK_SCRATCH } from "../../src/check.ts";
import { Sandbox } from "../../src/sandbox/worker.ts";
import { sandboxState, type SandboxState } from "./state.ts";

const RUNTIME = process.env.DISPAND_SANDBOX_RUNTIME;
const IMAGE = process.env.DISPAND_SANDBOX_IMAGE ?? "";

const output = (child: ChildProcessWithoutNullStreams) =>
  new Promise<string>((done) => {
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    child.on("exit", () => done(out));
  });

describe.skipIf(!RUNTIME)(`a check's worker on ${RUNTIME}`, () => {
  let state: SandboxState;
  beforeAll(async () => {
    state = await sandboxState();
  });
  afterAll(async () => {
    await state?.done();
  });

  test("runs a script its command wrote in its folder, and leaves nothing of it on the host", async () => {
    const sandbox = new Sandbox({
      owner: `test-${process.pid}`,
      image: IMAGE,
      runtime: RUNTIME!,
      stateDir: state.stateDir,
      stateSource: state.stateSource,
      network: "none",
    });
    await sandbox.sweep();
    const work = join(state.base, "checks", "c1");
    await mkdir(work, { recursive: true });
    const worker = await sandbox.worker(work, join(work, ".cli"), [], { model: false, scratch: CHECK_SCRATCH });
    try {
      const child = worker.probe(["sh", "-c", `cd "${work}" && printf '#!/bin/sh\\necho ran\\n' > run.sh && chmod +x run.sh && ./run.sh`]);
      child.stdin.end();
      expect(await output(child)).toBe("ran\n");
      expect(await readdir(work)).toEqual([]);
    } finally {
      await worker.remove();
    }
  });
});
