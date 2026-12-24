import { expect, test } from "vitest";
import { OLDEST_PROTOCOL_VERSION, parseRunnerMessage, PROTOCOL_VERSION, ProtocolError } from "./index.ts";

const disk = { type: "runner.disk", freeBytes: 12e9, totalBytes: 40e9, runsBytes: 3.1e9, keepRunsDays: 90 };
const parsed = (over: Record<string, unknown> = {}) => parseRunnerMessage(JSON.stringify({ ...disk, ...over }));

test("a runner's disk report, with cleanup on or off, came with protocol 57, which still takes older runners", () => {
  expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(57);
  expect(OLDEST_PROTOCOL_VERSION).toBeLessThan(57);
  expect(parsed()).toEqual(disk);
  expect(parsed({ keepRunsDays: null })).toEqual({ ...disk, keepRunsDays: null });
  // Not measured yet.
  expect(parsed({ runsBytes: null })).toEqual({ ...disk, runsBytes: null });
  expect(parsed({ freeBytes: 0, runsBytes: 0 })).toMatchObject({ freeBytes: 0, runsBytes: 0 });
  expect(parsed({ freeBytes: 40e9 })).toMatchObject({ freeBytes: 40e9 });
});

test("only whole numbers from 0, and no more free than there is, pass; anything else named never comes through", () => {
  for (const key of ["freeBytes", "totalBytes", "runsBytes", "keepRunsDays"])
    for (const bad of [-1, 1.5, "1", undefined, Number.MAX_SAFE_INTEGER + 1]) expect(() => parsed({ [key]: bad }), `${key} ${bad}`).toThrow(ProtocolError);
  for (const key of ["freeBytes", "totalBytes"]) expect(() => parsed({ [key]: null }), key).toThrow(ProtocolError);
  expect(() => parsed({ freeBytes: 40e9 + 1 })).toThrow(ProtocolError);
  expect(parsed({ path: "/srv/work" })).toEqual(disk);
});
