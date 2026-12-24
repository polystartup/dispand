import { expect, test } from "vitest";
import { ALL_TOOLS } from "../platform/call.ts";
import { procedurePaths } from "../platform/tools.ts";
import { APART, changes, FOR_RUNNING, READS, toolChanges, TOOL_READS, TOOL_WRITES, WRITES } from "./kinds.ts";
import { router } from "./router.ts";

/** Each of `names` that isn't in exactly one of `lists`, and each listed one that is none of them. */
function unclassed(names: string[], lists: string[][]): string[] {
  const listed = lists.flat();
  return [...names.filter((n) => listed.filter((l) => l === n).length !== 1), ...listed.filter((l) => !names.includes(l))];
}

// The connector's own tools, besides Stem's (`connector/mcp.ts`): `workspace/hold.test.ts` holds its live list to this.
const CONNECTOR = ["stem_start", "request_approval", "answer_status"];

test("every procedure of the router is classed once: it reads a workspace, changes one, or leaves them alone", () => {
  expect(unclassed(procedurePaths(router), [READS, WRITES, FOR_RUNNING, APART])).toEqual([]);
  // A new one, listed nowhere, fails the line above.
  const added = { ...router, tables: { ...router.tables, empty: router.tables.delete } };
  expect(unclassed(procedurePaths(added), [READS, WRITES, FOR_RUNNING, APART])).toEqual(["tables.empty"]);
});

test("every tool that is no procedure is classed once, as reading or changing the workspace", () => {
  const own = [...ALL_TOOLS.filter((t) => !t.path).map((t) => t.name), ...CONNECTOR];
  expect(unclassed(own, [TOOL_READS, TOOL_WRITES])).toEqual([]);
  expect(unclassed([...own, "new_tool"], [TOOL_READS, TOOL_WRITES])).toEqual(["new_tool"]);
  // One an approval or a proposal guards as a write is never classed as a read.
  expect(ALL_TOOLS.filter((t) => (t.write || t.grant) && !toolChanges(t)).map((t) => t.name)).toEqual([]);
});

test("a procedure or a tool that isn't classed is taken for a change", () => {
  expect([changes({}), changes(router.tables.list), changes(router.tables.create), changes(router.profile.update)]).toEqual([true, false, true, false]);
  expect([toolChanges({ name: "new_tool" }), toolChanges({ name: "pages_get" })]).toEqual([true, false]);
});

test("a tool that adds to the chat, and a preview that reads a marketplace again and keeps it, are changes", () => {
  expect(toolChanges({ name: "jobs_show" })).toBe(true);
  expect([changes(router.plugins.updatePreview), changes(router.plugins.nativePreview)]).toEqual([true, true]);
});
