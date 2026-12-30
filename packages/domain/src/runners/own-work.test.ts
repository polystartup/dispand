import { expect, test } from "vitest";
import type { JobCause, RunTrigger } from "../db/schema.ts";
import { runs } from "../db/schema.ts";
import { ownActor, ownWork } from "./grants.ts";
import { ownerContext, personContext } from "./test-support.ts";

// Whose own work a run is, private to them (`ownWork`): what alone may use their private account on a tool. A subscription's
// answer (`ownActor`) walks the same consults, and is another.

type Facts = Parameters<typeof ownActor>[1];
const at = new Date(0).toISOString();
const NONE = { person: null, shared: false };
const HOST = { trigger: { type: "connector", grantId: "g" } } as const;

async function setup() {
  const owner = await ownerContext();
  await personContext(owner, "pat", "member");
  await personContext(owner, "sam", "member");
  const { db, workspaceId } = owner;
  let made = 0;
  /** A run kept, in its own conversation unless said, and its facts. */
  const kept = async (values: Partial<typeof runs.$inferInsert> = {}) => {
    const id = `run_${(made += 1)}`;
    const [run] = await db
      .insert(runs)
      .values({
        id,
        workspaceId,
        version: 0,
        status: "running",
        source: "agent",
        cause: { kind: "user", depth: 0 },
        trigger: { type: "manual" },
        ownerId: "pat",
        conversationId: id,
        ...values,
      })
      .returning();
    return run!;
  };
  const consultOf = ({ id, conversationId }: typeof runs.$inferSelect, ownerId = "pat") => ({
    ownerId,
    conversationId,
    cause: { kind: "consult", questionId: "q", jobId: id, depth: 1 } as const,
    trigger: { type: "consult", questionId: "q", outputs: {} } as const,
  });
  return { db, kept, consultOf, of: (run: { id: string }) => ownWork(db, run.id) };
}

test("a person's own conversation is their own work while they haven't shared it, in a connected AI app too", async () => {
  const { kept, of } = await setup();
  expect(await of(await kept())).toEqual({ person: "pat", shared: false });
  expect(await of(await kept(HOST))).toEqual({ person: "pat", shared: false });
  expect(await of(await kept({ sharedAt: new Date() }))).toEqual({ person: null, shared: true });
  expect(await of(await kept({ ownerId: null }))).toEqual(NONE);
  expect(await of({ id: "gone" })).toEqual(NONE);
});

test("a button's, a trigger's, a workflow's or a page's work is no one's own", async () => {
  const { kept, of } = await setup();
  const fired = async (trigger: RunTrigger, cause: JobCause) => of(await kept({ conversationId: null, trigger, cause }));
  const item = { triggerId: "t", itemId: "i" };
  expect(await of(await kept({ conversationId: null }))).toEqual(NONE);
  expect(await fired({ type: "schedule", scheduledFor: at }, { kind: "schedule", scheduledFor: at, depth: 0 })).toEqual(NONE);
  expect(await fired({ type: "event", eventId: "e", outputs: {} }, { kind: "event", eventId: "e", depth: 0 })).toEqual(NONE);
  expect(await fired({ type: "poll", ...item, toolId: "x", action: "a", outputs: {} }, { kind: "poll", ...item, depth: 0 })).toEqual(NONE);
  expect(await fired({ type: "webhook", ...item, outputs: {} }, { kind: "webhook", ...item, depth: 0 })).toEqual(NONE);
  // Whatever conversation a page's code or a workflow's chat is in.
  expect(await of(await kept({ cause: { kind: "page", pageId: "p", depth: 0 } }))).toEqual(NONE);
  expect(await of(await kept({ source: "workflow", cause: null, trigger: { type: "manual", own: true } }))).toEqual(NONE);
});

test("a consult is its person's own work when every Job up its chain is theirs, from their unshared conversation", async () => {
  const { db, kept, consultOf, of } = await setup();
  const first = await kept();
  const second = await kept(consultOf(first));
  const third = await kept(consultOf(second));
  for (const run of [second, third]) expect(await of(run)).toEqual({ person: "pat", shared: false });
  expect(await of(await kept(consultOf(await kept(HOST))))).toEqual({ person: "pat", shared: false });
  // Someone else's anywhere in it, or a first Job in no conversation.
  expect(await of(await kept(consultOf(await kept(consultOf(first, "sam")))))).toEqual(NONE);
  expect(await of(await kept(consultOf(await kept({ conversationId: null }))))).toEqual(NONE);
  // Shared since: what it consulted is shared with it.
  await db.update(runs).set({ sharedAt: new Date() });
  expect(await of(third)).toEqual({ person: null, shared: true });
});

test("a subscription serves what its person started by hand, and no connected AI app's conversation nor what it consults", async () => {
  const { db, kept, consultOf } = await setup();
  const actor = (run: Facts) => ownActor(db, run, "codex");
  const button = await kept({ conversationId: null });
  expect(await actor(button)).toBe("pat");
  expect(await actor(await kept(consultOf(button)))).toBe("pat");
  const host = await kept(HOST);
  expect(await actor(host)).toBeNull();
  expect(await actor(await kept(consultOf(host)))).toBeNull();
});

test("a subscription serves a trial its person started, on anyone's trigger, and never a colleague's trial nor a saved case's run", async () => {
  const { db, kept, consultOf } = await setup();
  const actor = (run: Facts) => ownActor(db, run, "codex");
  // Its cause is its trigger's, and no trigger of Pat's stands behind it: a trial is its presser's start whoever's trigger it is.
  const trial = (ownerId: string, mark: { case?: string; byOther?: true } = {}) =>
    kept({
      ownerId,
      conversationId: null,
      cause: { kind: "schedule", scheduledFor: at, depth: 0 },
      trigger: { type: "schedule", scheduledFor: at, trial: true, ...mark },
    });
  const mine = await trial("pat");
  expect(await actor(mine)).toBe("pat");
  expect(await actor(await kept(consultOf(mine)))).toBe("pat");
  // Only a model's API runs a case (`cases.runner`): no rule may pick a runner for it.
  expect(await actor(await trial("pat", { case: "case_1" }))).toBeNull();
  // A colleague's trial is theirs: never Pat's, nor what Pat's Job consults from it.
  const theirs = await trial("sam");
  expect(await actor(theirs)).toBe("sam");
  expect(await actor(await kept(consultOf(theirs, "pat")))).toBeNull();
  // A trial someone else ran again is still nobody's own.
  expect(await actor(await trial("pat", { byOther: true }))).toBeNull();
});
