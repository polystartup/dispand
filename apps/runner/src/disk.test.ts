import { mkdtemp, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRunnerMessage } from "@dispand/runner-protocol";
import { expect, onTestFinished, test, vi } from "vitest";
import { diskReport } from "./disk.ts";

vi.mock("node:fs/promises", { spy: true });

test("the report holds the first root's file system, what the run folders hold and the cleanup's days: none when it is off", async () => {
  const root = await mkdtemp(join(tmpdir(), "disk-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const report = (keepRunsDays?: number) => diskReport({ roots: [root, "/nowhere"], ...(keepRunsDays === undefined ? {} : { keepRunsDays }) }, () => 1234);
  const said = await report(90);
  expect(said).toEqual({ type: "runner.disk", freeBytes: expect.any(Number), totalBytes: expect.any(Number), runsBytes: 1234, keepRunsDays: 90 });
  expect(said.totalBytes).toBeGreaterThan(0);
  expect(parseRunnerMessage(JSON.stringify(said))).toEqual(said);
  expect((await report(0)).keepRunsDays).toBeNull();
  expect((await report()).keepRunsDays).toBeNull();
});

test("a file system of 8 PiB or more is reported at the most the protocol takes", async () => {
  const bsize = 1024 ** 2;
  vi.mocked(statfs).mockResolvedValueOnce({ bavail: 2 ** 40, blocks: 2 ** 41, bsize } as Awaited<ReturnType<typeof statfs>>);
  const said = await diskReport({ roots: ["/"] }, () => 0);
  expect(said).toMatchObject({ freeBytes: Number.MAX_SAFE_INTEGER, totalBytes: Number.MAX_SAFE_INTEGER });
  expect(parseRunnerMessage(JSON.stringify(said))).toEqual(said);
});
