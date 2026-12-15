import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { STARTING_INSTRUCTIONS } from "../agents/builtin.ts";
import { closeDb, openDb } from "./client.ts";
import { agents, runs, spendingCalls } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("on upgrade a Stem's row gets the name the app showed and the instructions its Jobs ran with; an agent a person named Assistant stays theirs", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0174_community_plugins");
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org')`);
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind, model, api_key_sealed) values
    ('harness', 'space', 'Cloud', 'cloud', 'anthropic', 'claude-sonnet', 'sealed-key')`);
  await db.execute(sql`insert into agents (id, workspace_id, name, harness_id, system_prompt, built_in, revision) values
    ('bare', 'space', 'Assistant', 'harness', '', 'assistant', 3),
    ('blank', 'space', 'Assistant', 'harness', E' \\n', 'assistant', 0),
    ('own', 'space', 'Concierge', 'harness', E'We are a law firm.\\nBe brief.', 'assistant', 0),
    ('clerk', 'space', 'Assistant', 'harness', 'Answer the phone.', null, 0)`);
  const def = (name: string) => JSON.stringify({ name: "Chat", steps: [{ id: "job", name, prompt: "" }] });
  const snapshot = (name: string) => JSON.stringify({ name, systemPrompt: "As it was then." });
  await db.execute(sql`insert into runs (id, workspace_id, agent_id, version, status, source, def, snapshot) values
    ('of_stem', 'space', 'own', 1, 'succeeded', 'agent', ${def("Concierge")}::jsonb, ${snapshot("Concierge")}::jsonb),
    ('of_clerk', 'space', 'clerk', 1, 'succeeded', 'agent', ${def("Assistant")}::jsonb, ${snapshot("Assistant")}::jsonb),
    ('bare_run', 'space', 'bare', 1, 'succeeded', 'agent', '{"name":"Chat","steps":[]}'::jsonb, null)`);
  await db.execute(sql`insert into spending_calls
    (id, workspace_id, at, run_id, step_run_id, model, agent_id, agent_name, stem, input_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, output_tokens, cost_micros) values
    ('of_stem', 'space', now(), 'of_stem', 'step', 'claude-sonnet', 'own', 'Concierge', true, 1, 0, 0, 0, 1, 1),
    ('of_clerk', 'space', now(), 'of_clerk', 'step', 'claude-sonnet', 'clerk', 'Assistant', false, 1, 0, 0, 0, 1, 1)`);

  await migrateTo(db, "0175_stem_row_settings");
  expect(await db.select({ id: agents.id, name: agents.name, prompt: agents.systemPrompt, revision: agents.revision }).from(agents).orderBy(agents.id)).toEqual(
    [
      { id: "bare", name: "Stem", prompt: STARTING_INSTRUCTIONS, revision: 3 },
      { id: "blank", name: "Stem", prompt: STARTING_INSTRUCTIONS, revision: 0 },
      { id: "clerk", name: "Assistant", prompt: "Answer the phone.", revision: 0 },
      { id: "own", name: "Stem", prompt: `${STARTING_INSTRUCTIONS}\n\nWe are a law firm.\nBe brief.`, revision: 0 },
    ],
  );
  const jobs = await db.select({ id: runs.id, def: runs.def, snapshot: runs.snapshot }).from(runs).orderBy(runs.id);
  expect(jobs).toEqual([
    { id: "bare_run", def: { name: "Chat", steps: [] }, snapshot: null },
    { id: "of_clerk", def: JSON.parse(def("Assistant")), snapshot: JSON.parse(snapshot("Assistant")) },
    // What it was told stays as it was.
    { id: "of_stem", def: JSON.parse(def("Stem")), snapshot: JSON.parse(snapshot("Stem")) },
  ]);
  expect(await db.select({ id: spendingCalls.id, name: spendingCalls.agentName }).from(spendingCalls).orderBy(spendingCalls.id)).toEqual([
    { id: "of_clerk", name: "Assistant" },
    { id: "of_stem", name: "Stem" },
  ]);
});
