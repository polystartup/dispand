import { statfs } from "node:fs/promises";
import type { RunnerDiskMessage } from "@dispand/runner-protocol";
import type { RunnerConfig } from "./config.ts";
import type { Connection } from "./connection.ts";
import type { Sessions } from "./sessions.ts";

/** The runner's disk as it tells Dispand (`runner.disk`): numbers only. `runsBytes` is read last, so the latest report has the latest sum. */
export async function diskReport(config: Pick<RunnerConfig, "roots" | "keepRunsDays">, runsBytes: () => number | null): Promise<RunnerDiskMessage> {
  // What a program without root's reserve can still write (`bavail`), as `df` says it.
  const { bavail, blocks, bsize } = await statfs(config.roots[0]!);
  // 8 PiB and up is past the whole numbers the protocol takes.
  const bytes = (count: number) => Math.min(count * bsize, Number.MAX_SAFE_INTEGER);
  return { type: "runner.disk", freeBytes: bytes(bavail), totalBytes: bytes(blocks), runsBytes: runsBytes(), keepRunsDays: config.keepRunsDays || null };
}

/** Sends the report when connected, and only then: the next `hello` is followed by another. Never throws. */
export async function sendDiskReport(config: RunnerConfig, sessions: Sessions, conn: Connection): Promise<void> {
  try {
    conn.reply(await diskReport(config, () => sessions.runsBytes));
  } catch (err) {
    // A file error's text names local paths: its code only.
    console.error(`dispand-runner: can't read its disk: ${(err as NodeJS.ErrnoException).code}`);
  }
}
