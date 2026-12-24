import { expect, test } from "vitest";
import type { JobCause, RunTrigger } from "../db/schema.ts";
import { runs } from "../db/schema.ts";
import { ownActor, ownWork } from "./grants.ts";
import { ownerContext, personContext } from "./test-support.ts";

// Whose own work a run is, and how: one answer for subscriptions (`ownActor`) and for each person's own tool sign-in.

type Facts = Parameters<typeof ownWork>[1];
const at = new Date(0).toISOString();
const BY_HAND: JobCause = { kind: "user", depth: 0 };

async function setup() {
  const owner = await ownerContext();
  await personContext(owner, "pat", "member");
  await personContext(owner, "sam", "member");
  const { db, workspaceId } = owner;
  const facts = (values: Partial<Facts> = {}): Facts => ({
    source: "agent",
    cause: BY_HAND,
    trigger: { type: "manual" },
    ownerId: "pat",
    workspaceId,
    triggerId: null,
    workflowId: null,
    ...values,
  });
  /** A run kept, so a consult can name it as its asker. */
  const kept = async (id: string, values: Partial<Facts> = {}) => {
    await db.insert(runs).values({ id, version: 0, status: "running", ...facts(values), source: (values.source ?? "agent") as "agent" });
    return id;
  };
  const consultOf = (jobId: string, ownerId = "pat"): Partial<Facts> => ({
    ownerId,
    cause: { kind: "consult", questionId: "q", jobId, depth: 1 },
    trigger: { type: "consult", questionId: "q", outputs: {} },
  });
  return { db, facts, kept, consultOf };
}

test("a run is its person's own work when they started it, or when a trigger or schedule of theirs did", async () => {
  const { db, facts } = await setup();
  const of = (values: Partial<Facts>) => ownWork(db, facts(values));
  const trigger = (type: RunTrigger, cause: JobCause) => of({ trigger: type, cause });
  expect(await of({})).toEqual({ person: "pat", how: "hand" });
  expect(await of({ trigger: { type: "connector", grantId: "g" } })).toEqual({ person: "pat", how: "hand", connector: true });
  expect(await of({ source: "workflow", cause: null, trigger: { type: "manual", own: true } })).toEqual({ person: "pat", how: "workflow" });
  const fired = { person: "pat", how: "trigger" };
  expect(await trigger({ type: "schedule", scheduledFor: at }, { kind: "schedule", scheduledFor: at, depth: 0 })).toEqual(fired);
  expect(await of({ source: "workflow", cause: null, trigger: { type: "schedule", scheduledFor: at } })).toEqual(fired);
  expect(await trigger({ type: "event", eventId: "e", outputs: {} }, { kind: "event", eventId: "e", depth: 0 })).toEqual(fired);
  const item = { triggerId: "t", itemId: "i" };
  expect(await trigger({ type: "poll", ...item, toolId: "x", action: "a", outputs: {} }, { kind: "poll", ...item, depth: 0 })).toEqual(fired);
  expect(await trigger({ type: "webhook", ...item, outputs: {} }, { kind: "webhook", ...item, depth: 0 })).toEqual(fired);

  // No one's own: a page's code, a workflow run they didn't start themselves, a hand-off to Stem, a person gone.
  expect(await of({ cause: { kind: "page", pageId: "p", depth: 0 } })).toBeNull();
  expect(await of({ source: "workflow", cause: null })).toBeNull();
  expect(await trigger({ type: "stem", pluginId: "p", outputs: {} }, { kind: "stem", pluginId: "p", depth: 0 })).toBeNull();
  expect(await of({ ownerId: null })).toBeNull();
});

test("a consult is its asker chain's person's, when every Job up the chain is theirs and they started the first by hand", async () => {
  const { db, facts, kept, consultOf } = await setup();
  const of = async (jobId: string) => ownWork(db, facts(consultOf(jobId)));
  const first = await kept("first");
  expect(await of(first)).toEqual({ person: "pat", how: "consult" });
  expect(await of(await kept("second", consultOf(first)))).toEqual({ person: "pat", how: "consult" });
  expect(await of(await kept("sams", { ownerId: "sam" }))).toBeNull();
  expect(await of(await kept("under_sams", consultOf("sams")))).toBeNull();
  const schedule = { trigger: { type: "schedule", scheduledFor: at }, cause: { kind: "schedule", scheduledFor: at, depth: 0 } } as const;
  expect(await of(await kept("scheduled", schedule))).toBeNull();
  expect(await of(await kept("host", { trigger: { type: "connector", grantId: "g" } }))).toEqual({ person: "pat", how: "consult", connector: true });
});

test("a connected AI app's conversation, and what it consults, gets no subscription", async () => {
  const { db, facts, kept, consultOf } = await setup();
  const host = { trigger: { type: "connector", grantId: "g" } } as const;
  expect(await ownActor(db, facts(), "codex")).toBe("pat");
  expect(await ownActor(db, facts(host), "codex")).toBeNull();
  expect(await ownActor(db, facts(consultOf(await kept("host", host))), "codex")).toBeNull();
  expect(await ownActor(db, facts(consultOf(await kept("first"))), "codex")).toBe("pat");
});
