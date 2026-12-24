import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRunnerMessage } from "@dispand/runner-protocol";
import { expect, onTestFinished, test } from "vitest";
import { diskReport } from "./disk.ts";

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
