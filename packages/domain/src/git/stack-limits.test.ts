import { expect, test } from "vitest";
import type { LimitsNow } from "../agents/limits.ts";
import { judgeCall } from "../engine/tooling.ts";
import { PUBLISH_BRANCH, servedActions } from "./actions.ts";

const action = servedActions("github").find((a) => a.name === PUBLISH_BRANCH)!;
const tool = (limits: Omit<LimitsNow, "ended">, unasked = false, catalogId: string | null = "github") => ({
  catalogId,
  actions: [action] as never,
  unasked: unasked ? [PUBLISH_BRANCH] : [],
  limits: new Map([[PUBLISH_BRANCH, { ...limits, ended: null }]]),
});
const layer = (branch: string) => ({ branch, staged: "push_01JZ0000000000000000000000" });
const stack = (...branches: string[]) => ({ repository: "acme/api", stack: branches.map(layer) });

test("limits on a stack of publish_branch judge each branch as published alone", () => {
  // One branch a "never when" names refuses the whole stack, never asks about it.
  const never = tool({ runWhen: [], neverWhen: [{ argument: "branch", operator: "oneOf", value: ["release"] }] });
  expect(judgeCall(never, PUBLISH_BRANCH, stack("dispand/a", "release"))).toMatchObject({ do: "refuse" });
  expect(judgeCall(never, PUBLISH_BRANCH, stack("dispand/a", "dispand/b"))).toMatchObject({ do: "ask" });
  // "Run when": only if every branch holds.
  const within = tool({ runWhen: [{ argument: "branch", operator: "endsWith", value: "-wip" }], neverWhen: [] });
  expect(judgeCall(within, PUBLISH_BRANCH, stack("a-wip", "b-wip"))).toMatchObject({ do: "run", limited: true });
  expect(judgeCall(within, PUBLISH_BRANCH, stack("a-wip", "b"))).toMatchObject({ do: "ask" });
  // A rule on the repository reads the stack's.
  const repo = tool({ runWhen: [], neverWhen: [{ argument: "repository", operator: "oneOf", value: ["acme/api"] }] }, true);
  expect(judgeCall(repo, PUBLISH_BRANCH, stack("a", "b"))).toMatchObject({ do: "refuse" });
  // Another server's action of the same name is judged on its own arguments, as any action.
  expect(judgeCall({ ...never, catalogId: null }, PUBLISH_BRANCH, stack("dispand/a", "release"))).toMatchObject({ do: "ask" });
  // One branch, as before.
  expect(judgeCall(never, PUBLISH_BRANCH, { repository: "acme/api", ...layer("release") })).toMatchObject({ do: "refuse" });
});
