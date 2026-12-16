import { like, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, openDb } from "./client.ts";
import { agentEscalations, agents, audit, questions, runs } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("on upgrade Stem's first-consult Approvals go, with their Audit rows but the general ones, the Jobs they held or whose person refused consult nobody any more, nor does a scheduled Stem's that nobody let, a scheduled Stem's question stays its person's, and a Stem that asked no one may ask that person", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0181_private_memory");
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org')`);
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind, model, api_key_sealed) values
    ('harness', 'space', 'Cloud', 'cloud', 'anthropic', 'claude-sonnet', 'sealed-key')`);
  await db.execute(sql`insert into agents (id, workspace_id, name, harness_id, system_prompt, built_in, escalate_mode, revision) values
    ('stem', 'space', 'Stem', 'harness', '', 'assistant', 'disabled', 2),
    ('stem_picked', 'space', 'Stem', 'harness', '', 'assistant', 'whitelist', 0),
    ('clerk', 'space', 'Clerk', 'harness', '', null, 'disabled', 0)`);
  await db.execute(sql`insert into "user" (id, name, email, email_verified) values ('ada', 'Ada', 'ada@example.com', true)`);
  await db.execute(sql`insert into agent_escalations (agent_id, user_id) values ('stem', 'ada'), ('stem_picked', 'ada'), ('clerk', 'ada')`);
  await db.execute(sql`insert into runs (id, workspace_id, agent_id, version, status, source, consult_decision) values
    ('waits', 'space', 'stem', 0, 'waiting', 'agent', null), ('declined', 'space', 'stem', 0, 'running', 'agent', 'decline')`);
  await db.execute(sql`insert into runs (id, workspace_id, agent_id, version, status, source, cause) values
    ('weekly', 'space', 'stem', 0, 'waiting', 'agent', '{"kind":"schedule","depth":0}'), ('by_hand', 'space', 'stem', 0, 'waiting', 'agent', '{"kind":"user","depth":0}')`);
  const confirm = JSON.stringify({ kind: "permission", toolName: "consult_confirm", input: { consultId: "consult" }, canAlwaysAllow: false });
  await db.execute(sql`insert into questions (id, run_id, placement, kind, payload, status, session_id) values
    ('consult', 'waits', 'chat', 'consult', '{"kind":"consult","agentId":"clerk","question":"Which plan?"}', 'pending', 'session'),
    ('held', 'waits', 'chat', 'approval', ${confirm}::jsonb, 'pending', null),
    ('answered', 'declined', 'chat', 'approval', ${confirm}::jsonb, 'answered', null),
    ('named_so', 'waits', 'chat', 'approval', ${confirm}::jsonb, 'pending', 'session')`);
  const choice = JSON.stringify({ kind: "choice", questions: [] });
  const starter = JSON.stringify({ hop: 0, reason: "starter", tried: ["ada"] });
  await db.execute(sql`insert into questions (id, run_id, placement, kind, payload, status, route) values
    ('of_weekly', 'weekly', 'notifications', 'question', ${choice}::jsonb, 'pending', ${starter}::jsonb),
    ('of_hand', 'by_hand', 'notifications', 'question', ${choice}::jsonb, 'pending', ${starter}::jsonb)`);
  await db.execute(sql`insert into audit (id, workspace_id, actor, action, resource_type, resource_id, result, details) values
    ('a1', 'space', '{"type":"job","runId":"waits"}', 'question.asked', 'question', 'held', 'ok', '{}'),
    ('a2', 'space', '{"type":"job","runId":"waits"}', 'consult.confirmAsked', 'consult', 'consult', 'ok', '{}'),
    ('a3', 'space', '{"type":"job","runId":"waits"}', 'consult.continued', 'consult', 'consult', 'ok', '{}'),
    ('a4', 'space', '{"type":"job","runId":"waits"}', 'consult.declined', 'consult', 'consult', 'ok', '{}'),
    ('a5', 'space', '{"type":"job","runId":"waits"}', 'consult.asked', 'consult', 'consult', 'ok', '{}')`);

<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
  await migrateTo(db, "0182_consults_any_configure");
||||||| 018aaf210
  await migrateDb(db);
=======
  // Whom each Job may still consult after it: one more Job of each kind, a chat pointing to itself.
  const held = JSON.stringify({ consults: [{ agentId: "clerk", name: "Clerk" }], name: "Stem" });
  await db.execute(sql`insert into runs (id, workspace_id, agent_id, version, status, source, conversation_id, consult_decision, snapshot) values
    ('s_chat', 'space', 'stem', 0, 'waiting', 'agent', 's_chat', null, ${held}::jsonb),
    ('s_chat_declined', 'space', 'stem', 0, 'waiting', 'agent', 's_chat_declined', 'decline', ${held}::jsonb),
    ('s_chat_declined_over', 'space', 'stem', 0, 'succeeded', 'agent', 's_chat_declined_over', 'decline', ${held}::jsonb),
    ('s_chat_held', 'space', 'stem', 0, 'waiting', 'agent', 's_chat_held', null, ${held}::jsonb),
    ('s_chat_second_held', 'space', 'stem', 0, 'waiting', 'agent', 's_chat_second_held', 'continue', ${held}::jsonb),
    ('s_clerk', 'space', 'clerk', 0, 'waiting', 'agent', null, null, ${held}::jsonb),
    ('s_over', 'space', 'stem', 0, 'succeeded', 'agent', null, null, ${held}::jsonb),
    ('s_weekly', 'space', 'stem', 0, 'running', 'agent', null, null, ${held}::jsonb),
    ('s_weekly_agreed', 'space', 'stem', 0, 'running', 'agent', null, 'continue-steering', ${held}::jsonb),
    ('s_weekly_agreed_half', 'space', 'stem', 0, 'waiting', 'agent', null, 'continue', ${held}::jsonb),
    ('s_weekly_declined', 'space', 'stem', 0, 'running', 'agent', null, 'decline', ${held}::jsonb),
    ('s_weekly_held', 'space', 'stem', 0, 'waiting', 'agent', null, null, ${held}::jsonb)`);
  for (const id of ["s_chat_held", "s_chat_second_held", "s_weekly_held"])
    await db.execute(
      sql`insert into questions (id, run_id, placement, kind, payload, status) values (${`q_${id}`}, ${id}, 'chat', 'approval', ${confirm}::jsonb, 'pending')`,
    );

  await migrateDb(db);
  // Not one whose question was held, nor one whose person refused, even over, nor a Stem's Job outside any chat whose person didn't let it consult every agent: the engine refuses them.
  const snapshots = await db.select({ id: runs.id, snapshot: runs.snapshot }).from(runs).where(like(runs.id, "s\\_%")).orderBy(runs.id);
  expect(Object.fromEntries(snapshots.map((r) => [r.id, r.snapshot!.consults!.length]))).toEqual({
    s_chat: 1,
    s_chat_declined: 0,
    s_chat_declined_over: 0,
    s_chat_held: 0,
    s_chat_second_held: 0,
    s_clerk: 1,
    s_over: 1,
    s_weekly: 0,
    s_weekly_agreed: 1,
    s_weekly_agreed_half: 0,
    s_weekly_declined: 0,
    s_weekly_held: 0,
  });
  expect(snapshots.map((r) => r.snapshot!.name)).toEqual(snapshots.map(() => "Stem"));
  await db.delete(runs).where(like(runs.id, "s\\_%"));
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
  // A session's own permission that happens to bear the name is an ordinary one.
  expect(await db.select({ id: questions.id, status: questions.status, route: questions.route }).from(questions).orderBy(questions.id)).toEqual([
    { id: "consult", status: "pending", route: null },
    { id: "named_so", status: "pending", route: null },
    { id: "of_hand", status: "pending", route: { hop: 0, reason: "starter", tried: ["ada"] } },
    // Its person didn't start it: they keep the question as the Stem's creator.
    { id: "of_weekly", status: "pending", route: { hop: 2, reason: "noFit", tried: ["ada"] } },
  ]);
  expect((await db.select({ action: audit.action }).from(audit).orderBy(audit.id)).map((r) => r.action)).toEqual(["question.asked", "consult.asked"]);
  expect((await db.select({ id: runs.id }).from(runs).orderBy(runs.id)).map((r) => r.id)).toEqual(["by_hand", "declined", "waits", "weekly"]);
  expect(await db.select({ id: agents.id, escalate: agents.escalateMode, revision: agents.revision }).from(agents).orderBy(agents.id)).toEqual([
    { id: "clerk", escalate: "disabled", revision: 0 },
    { id: "stem", escalate: "whitelist", revision: 3 },
    { id: "stem_picked", escalate: "whitelist", revision: 0 },
  ]);
  // Whom a Stem that asked no one once listed isn't asked again.
  expect((await db.select({ agentId: agentEscalations.agentId }).from(agentEscalations).orderBy(agentEscalations.agentId)).map((r) => r.agentId)).toEqual([
    "clerk",
    "stem_picked",
  ]);
});
