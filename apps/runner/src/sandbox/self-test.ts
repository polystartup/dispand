// The container runner's self-test at each start: until it passes, the runner starts nothing.
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { withCleanup } from "../sessions.ts";
import { NOT_RUN, type Sandbox } from "./worker.ts";

/**
 * Does this host give what the sandbox contract needs? Checked at each start, in a probe worker under
 * `root`. A test that couldn't run (a full disk, Docker down) is run again until it does, as nothing
 * else lifts the refusal; a check the host failed is final until the next start.
 */
export async function selfTest(sandbox: Sandbox, root: string, configPath: string, done: (passed: boolean) => void, retryMs = 30_000): Promise<void> {
  const again = () => setTimeout(() => void selfTest(sandbox, root, configPath, done, retryMs), retryMs).unref();
  try {
    const key = `self-test-${randomUUID()}`;
    const workspace = join(root, "runs", key);
    const cliHome = join(root, "cli", key);
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    const failed = await withCleanup(sandbox.selfTest(workspace, cliHome, configPath), () =>
      Promise.all([workspace, cliHome].map((d) => rm(d, { recursive: true, force: true }))),
    );
    if (failed.length > 0) console.error(`dispand-runner: this host failed the sandbox self-test (${failed.join(", ")}): every session is refused`);
    else console.log(`dispand-runner: sandbox self-test passed on ${sandbox.runtime}`);
    done(failed.length === 0);
    if (failed.some((check) => Object.values(NOT_RUN).includes(check))) again();
  } catch (err) {
    console.error(`dispand-runner: the sandbox self-test didn't run, every session is refused: ${(err as Error).message}`);
    if ((err as NodeJS.ErrnoException).code === "ENOSPC") again();
  }
}
