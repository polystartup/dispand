import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, openDb } from "./client.ts";
import { agents } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("every existing Stem consults every agent and escalates to nobody on upgrade; other agents keep their modes", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0163_conversation_selection");
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org')`);
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind, model, api_key_sealed) values
    ('harness', 'space', 'Cloud', 'cloud', 'anthropic', 'claude-sonnet', 'sealed-key')`);
  await db.execute(sql`insert into agents (id, workspace_id, name, harness_id, system_prompt, built_in, consult_mode, escalate_mode, prefer_agents) values
    ('stem_off', 'space', 'Assistant', 'harness', '', 'assistant', 'disabled', 'auto', true),
    ('stem_picked', 'space', 'Assistant', 'harness', '', 'assistant', 'whitelist', 'disabled', false),
    ('agent', 'space', 'Notes', 'harness', '', null, 'whitelist', 'auto', true)`);

  await migrateTo(db, "0164_stem_consults_every_agent");
  expect(
    await db
      .select({ id: agents.id, consult: agents.consultMode, escalate: agents.escalateMode, prefer: agents.preferAgents, revision: agents.revision })
      .from(agents)
      .orderBy(agents.id),
  ).toEqual([
    { id: "agent", consult: "whitelist", escalate: "auto", prefer: true, revision: 0 },
    { id: "stem_off", consult: "auto", escalate: "disabled", prefer: false, revision: 1 },
    { id: "stem_picked", consult: "auto", escalate: "disabled", prefer: false, revision: 1 },
  ]);
});
