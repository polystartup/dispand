import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "./client.ts";
import { migrateTo } from "./upgrade-fixture.ts";
import { readableRun } from "../workspace/access.ts";
import { runs } from "./schema.ts";

type Db = Awaited<ReturnType<typeof openDb>>;
const read = async (db: Db, query: ReturnType<typeof sql>) => ((await db.execute(query)) as unknown as { rows: Record<string, unknown>[] }).rows;

const HOUR = 3600_000;
const chat = (agentId: string) => ({
  trigger: { type: "manual", field: { id: "f_chat", key: "chat", label: "Chat", type: "chat", agentId, prompt: "" } },
  steps: [],
  edges: [],
});
const button = { trigger: { type: "manual", field: { id: "f_go", key: "go", label: "Go", type: "button" } }, steps: [], edges: [] };
const scheduled = { trigger: { type: "manual", field: { id: "f_sched", key: "sched", label: "Daily", type: "schedule" } }, steps: [], edges: [] };
const consult = (questionId: string, jobId: string, depth: number) => ({
  trigger: JSON.stringify({ type: "consult", questionId, outputs: {} }),
  cause: JSON.stringify({ kind: "consult", questionId, jobId, depth }),
});

/**
 * At 0176: Ana's chat with an ordinary agent, which consulted an expert, which consulted again; her chat with her Stem;
 * a workflow she opened by its chat and one by its button; a schedule's Job and an event's Job; a consult of the
 * schedule's Job; a consult whose asker was deleted, with its own consult below it; an ended chat whose person was
 * deleted, with a consult, and two still going (the chat itself, or only its consult).
 */
async function seed(db: Db) {
  await db.execute(sql`insert into "user" (id, name, email) values ('ana', 'Ana', 'ana@example.com'), ('bo', 'Bo', 'bo@example.com')`);
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org')`);
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind, model, api_key_sealed) values
    ('harness', 'space', 'Cloud', 'cloud', 'anthropic', 'claude-sonnet', 'sealed-key')`);
  await db.execute(sql`insert into agents (id, workspace_id, owner_id, name, harness_id, system_prompt, built_in) values
    ('clerk', 'space', 'bo', 'Clerk', 'harness', '', null),
    ('expert', 'space', 'bo', 'Expert', 'harness', '', null),
    ('stem', 'space', 'ana', 'Stem', 'harness', '', 'assistant')`);
  await db.execute(sql`insert into workflows (id, workspace_id, owner_id, name, current_version) values
    ('wf_chat', 'space', 'bo', 'Talk', 1), ('wf_button', 'space', 'bo', 'Go', 1)`);
  await db.execute(sql`insert into workflow_versions (workflow_id, version, def) values
    ('wf_chat', 1, ${JSON.stringify(chat("clerk"))}::jsonb), ('wf_button', 1, ${JSON.stringify(button)}::jsonb)`);
  const job = async (
    id: string,
    owner: string | null,
    agentId: string,
    def: object,
    { status, ...more }: { status: string; trigger?: string; cause?: string },
  ) =>
    db.execute(sql`insert into runs (id, workspace_id, owner_id, source, version, agent_id, def, trigger, cause, status, finished_at) values
      (${id}, 'space', ${owner}, 'agent', 0, ${agentId}, ${JSON.stringify(def)}::jsonb, ${more.trigger ?? '{"type":"manual"}'}::jsonb,
       ${more.cause ?? '{"kind":"user","depth":0}'}::jsonb, ${status}, ${status === "running" ? null : new Date()})`);
  await job("chat", "ana", "clerk", chat("clerk"), { status: "running" });
  await job("consult_1", "ana", "expert", scheduled, { status: "running", ...consult("ask_1", "chat", 1) });
  await job("consult_2", "ana", "clerk", scheduled, { status: "succeeded", ...consult("ask_2", "consult_1", 2) });
  await job("stem_chat", "ana", "stem", chat("stem"), { status: "succeeded" });
  await job("schedule_job", "ana", "clerk", scheduled, { status: "succeeded", trigger: '{"type":"schedule","scheduledFor":"2026-01-01T09:00:00Z"}' });
  await job("schedule_consult", "ana", "expert", scheduled, { status: "succeeded", ...consult("ask_s", "schedule_job", 1) });
  await job("event_job", "bo", "clerk", scheduled, {
    status: "succeeded",
    trigger: '{"type":"event","eventId":"evt","outputs":{}}',
    cause: '{"kind":"event","eventId":"evt","jobId":"consult_1","depth":2}',
  });
  // Its asker was deleted: a conversation of its own, and what it consulted follows it.
  await job("orphan", "ana", "expert", scheduled, { status: "succeeded", ...consult("ask_gone", "deleted_job", 1) });
  await job("orphan_below", "ana", "clerk", scheduled, { status: "succeeded", ...consult("ask_o", "orphan", 2) });
  // Conversations whose person was deleted, all erased: one ended, an ended consult whose asker is gone too, one going, one ended whose consult goes on.
  await job("gone_orphan", null, "expert", scheduled, { status: "succeeded", ...consult("ask_go", "deleted_job", 1) });
  await job("gone_ended", null, "clerk", chat("clerk"), { status: "succeeded" });
  await job("gone_ended_consult", null, "expert", scheduled, { status: "failed", ...consult("ask_e", "gone_ended", 1) });
  await job("gone_going", null, "clerk", chat("clerk"), { status: "running" });
  await job("gone_held", null, "clerk", chat("clerk"), { status: "succeeded" });
  await job("gone_held_consult", null, "expert", scheduled, { status: "running", ...consult("ask_h", "gone_held", 1) });
  await db.execute(sql`insert into runs (id, workspace_id, owner_id, source, version, workflow_id, status) values
    ('flow_chat', 'space', 'ana', 'workflow', 1, 'wf_chat', 'running'), ('flow_button', 'space', 'ana', 'workflow', 1, 'wf_button', 'succeeded')`);
  await db.execute(sql`insert into roots (id, workspace_id, owner_id, kind, run_id, state) values ('root_chat', 'space', 'ana', 'chat', 'chat', 'paused')`);
  const permission = JSON.stringify({ kind: "permission", toolName: "Bash", input: {}, canAlwaysAllow: false });
  const route = (hop: number, reason: string, tried: string[]) => JSON.stringify({ hop, reason, tried });
  const lapses = new Date(Date.now() + HOUR);
  await db.execute(sql`insert into questions (id, owner_id, run_id, root_id, placement, kind, payload, status, addressee_id, addressee_agent_id, route, answer_by) values
    ('to_creator', 'bo', 'consult_1', null, 'notifications', 'question', ${JSON.stringify({ kind: "free", question: "Which?" })}::jsonb, 'pending', 'bo', null,
      ${route(2, "creator", ["bo"])}::jsonb, ${lapses}),
    ('unrouted', 'bo', 'consult_2', null, 'notifications', 'approval', ${permission}::jsonb, 'pending', 'bo', null, null, null),
    ('to_ana', 'ana', 'consult_1', null, 'notifications', 'approval', ${permission}::jsonb, 'pending', 'ana', null, ${route(0, "starter", ["ana"])}::jsonb, ${lapses}),
    ('answered', 'bo', 'consult_1', null, 'notifications', 'question', ${JSON.stringify({ kind: "free", question: "Which?" })}::jsonb, 'answered', 'bo', null,
      ${route(2, "creator", ["bo"])}::jsonb, ${lapses}),
    ('ask_1', 'ana', 'chat', null, 'chat', 'consult', ${JSON.stringify({ kind: "consult", agentId: "expert", question: "Which?" })}::jsonb, 'pending', null, 'expert', null, null),
    ('checkpoint', 'bo', 'chat', 'root_chat', 'notifications', 'approval', ${permission}::jsonb, 'pending', 'bo', null, ${route(2, "creator", ["bo"])}::jsonb, ${lapses}),
    ('of_gone', 'bo', 'gone_going', null, 'chat', 'approval', ${permission}::jsonb, 'pending', 'bo', null, null, null),
    ('of_schedule', 'bo', 'schedule_consult', null, 'notifications', 'question', ${JSON.stringify({ kind: "free", question: "Which?" })}::jsonb, 'pending', 'bo', null,
      ${route(2, "creator", ["bo"])}::jsonb, ${lapses})`);
  // Bo's trigger on Jobs: events still to match, one held back, and one long since handled.
  await db.execute(sql`insert into triggers (id, owner_id, agent_id, kind, name, config) values
    ('watch', 'bo', 'clerk', 'primitive', 'Watch', '{}'::jsonb)`);
  const event = (id: string, tableId: string, rowId: string, processed: boolean) =>
    db.execute(sql`insert into events (id, workspace_id, owner_id, table_id, row_id, operation, changed_field_ids, before, after, actor, processed_at) values
      (${id}, 'space', 'ana', ${tableId}, ${rowId}, 'finished', '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{"type":"user"}'::jsonb, ${processed ? new Date() : null})`);
  await event("evt_chat", "job", "chat", false);
  await event("evt_consult", "job", "consult_1", false);
  await event("evt_gone", "job", "gone_ended", false);
  await event("evt_held", "job", "consult_2", true);
  await event("evt_handled", "job", "stem_chat", true);
  await event("evt_workspace", "job", "schedule_job", false);
  await event("evt_row", "tbl_1", "chat", false);
  await db.execute(sql`insert into event_fires (id, owner_id, trigger_id, event_id, status, created_at) values
    ('fire_held', 'bo', 'watch', 'evt_held', 'deferred', now()), ('fire_handled', 'bo', 'watch', 'evt_handled', 'started', now())`);
  return { lapses };
}

const pointers = async (db: Db) =>
  Object.fromEntries((await read(db, sql`select id, conversation_id from runs order by id`)).map((r) => [r.id, r.conversation_id]));

test("0177 places every past run in its conversation, erases a deleted person's, gives questions back and refuses a chat without one", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0176_review_ordinary_trigger");
  const { lapses } = await seed(db);
  await migrateTo(db, "0177_private_conversations");

  expect(await pointers(db)).toEqual({
    chat: "chat",
    consult_1: "chat",
    consult_2: "chat",
    stem_chat: "stem_chat",
    flow_chat: "flow_chat",
    flow_button: null,
    schedule_job: null,
    schedule_consult: null,
    // Set off by a row a consult wrote: the consults, never the root, carry a conversation.
    event_job: null,
    orphan: "orphan",
    orphan_below: "orphan",
  });
  expect(await read(db, sql`select count(*)::int as n from runs where shared_at is not null`)).toEqual([{ n: 0 }]);

  const questions = Object.fromEntries(
    (await read(db, sql`select id, owner_id, addressee_id, route, (extract(epoch from answer_by) * 1000)::float8 as answer_by from questions order by id`)).map(
      ({ id, ...q }) => [id, q],
    ),
  );
  // Waiting for the consulted agent's creator: back to the conversation's person, with a new 72 hours.
  const given = questions.to_creator!;
  expect(given).toMatchObject({ owner_id: "ana", addressee_id: "ana", route: { hop: 0, reason: "starter", tried: ["ana"] } });
  expect(Math.abs((given.answer_by as number) - (Date.now() + 72 * HOUR))).toBeLessThan(5 * 60_000);
  // A deleted person's conversation goes with its questions, live or not.
  expect(questions.of_gone).toBeUndefined();
  // Unrouted, it gets no deadline.
  expect(questions.unrouted).toEqual({ owner_id: "ana", addressee_id: "ana", route: null, answer_by: null });
  // Already hers, answered, a consult, a checkpoint's Approval, and a question of a Job in no conversation stay as they were.
  expect(questions.to_ana).toEqual({ owner_id: "ana", addressee_id: "ana", route: { hop: 0, reason: "starter", tried: ["ana"] }, answer_by: lapses.getTime() });
  for (const id of ["answered", "checkpoint", "of_schedule"])
    expect(questions[id], id).toEqual({ owner_id: "bo", addressee_id: "bo", route: { hop: 2, reason: "creator", tried: ["bo"] }, answer_by: lapses.getTime() });
  expect(questions.ask_1).toEqual({ owner_id: "ana", addressee_id: null, route: null, answer_by: null });

  // A conversation's Job events start nothing more; the workspace's and a row's still may, and what one already started stays.
  expect((await read(db, sql`select id from events where processed_at is null order by id`)).map((e) => e.id)).toEqual(["evt_row", "evt_workspace"]);
  expect((await read(db, sql`select id from event_fires`)).map((f) => f.id)).toEqual(["fire_handled"]);

  await expect(
    db.execute(sql`insert into runs (id, workspace_id, owner_id, source, version, agent_id, def, status) values
      ('new_chat', 'space', 'ana', 'agent', 0, 'clerk', ${JSON.stringify(chat("clerk"))}::jsonb, 'running')`),
  ).rejects.toThrow();
  await db.execute(sql`insert into runs (id, workspace_id, owner_id, source, version, agent_id, def, status, conversation_id) values
    ('new_chat', 'space', 'ana', 'agent', 0, 'clerk', ${JSON.stringify(chat("clerk"))}::jsonb, 'running', 'new_chat')`);
});

test("after the whole upgrade, a colleague, and a Job of his, read the past runs of the workspace and none of a past conversation, Stem's Jobs included", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0176_review_ordinary_trigger");
  await seed(db);
  // A past review of Ana's Stem; Bo is a member of the workspace.
  await db.execute(sql`insert into runs (id, workspace_id, owner_id, source, version, agent_id, def, trigger, cause, status, finished_at) values
    ('stem_review', 'space', 'ana', 'agent', 0, 'stem', ${JSON.stringify(scheduled)}::jsonb, '{"type":"schedule","scheduledFor":"2026-01-01T09:00:00Z"}'::jsonb,
     '{"kind":"schedule","scheduledFor":"2026-01-01T09:00:00Z","depth":0}'::jsonb, 'succeeded', now())`);
  for (const id of ["ana", "bo"]) {
    await db.execute(sql`insert into organization_members (organization_id, user_id, role) values ('org', ${id}, 'member')`);
    await db.execute(sql`insert into workspace_members (workspace_id, user_id, role) values ('space', ${id}, 'member')`);
  }
  // 0177, then 0186, which makes a Stem's past Job its person's private conversation.
  await migrateDb(db);
  const read = async (ownerId: string, job?: { runId: string; agentId: string }) =>
    (
      await db
        .select({ id: runs.id })
        .from(runs)
        .where(readableRun({ db, ownerId, ...(job ? { job: { ...job, ownerId, workspaceId: "space" } } : {}) }))
        .orderBy(runs.id)
    ).map((r) => r.id);
  const workspaces = ["event_job", "flow_button", "schedule_consult", "schedule_job"];
  expect(await read("bo")).toEqual(workspaces);
  expect(await read("bo", { runId: "event_job", agentId: "clerk" })).toEqual(workspaces);
  const conversations = ["chat", "consult_1", "consult_2", "flow_chat", "orphan", "orphan_below", "stem_chat"];
  expect(await read("ana")).toEqual([...conversations, ...workspaces, "stem_review"].sort());
});

test("after 0177, deleting a person deletes their conversations that aren't shared and what those consulted; their shared ones and workspace Jobs stay", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0176_review_ordinary_trigger");
  await seed(db);
  await migrateTo(db, "0177_private_conversations");
  await db.execute(sql`insert into runs (id, workspace_id, owner_id, source, version, agent_id, def, status, conversation_id, shared_at) values
    ('shared_chat', 'space', 'ana', 'agent', 0, 'clerk', ${JSON.stringify(chat("clerk"))}::jsonb, 'succeeded', 'shared_chat', now())`);
  await db.execute(sql`insert into runs (id, workspace_id, owner_id, source, version, agent_id, def, status, cause, trigger, conversation_id) values
    ('shared_consult', 'space', 'ana', 'agent', 0, 'expert', ${JSON.stringify(scheduled)}::jsonb, 'succeeded',
      ${consult("ask_sh", "shared_chat", 1).cause}::jsonb, ${consult("ask_sh", "shared_chat", 1).trigger}::jsonb, 'shared_chat')`);

  await db.execute(sql`delete from "user" where id = 'ana'`);
  expect(await read(db, sql`select id, owner_id from runs order by id`)).toEqual([
    { id: "event_job", owner_id: "bo" },
    { id: "flow_button", owner_id: null },
    { id: "schedule_consult", owner_id: null },
    { id: "schedule_job", owner_id: null },
    { id: "shared_chat", owner_id: null },
    { id: "shared_consult", owner_id: null },
  ]);
});
