import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "./client.ts";
import { migrateTo } from "./upgrade-fixture.ts";

const rowsOf = (result: unknown) => (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows);

test("0309: an agent whose owner changed what its template locks, or a private one, is unlinked with its plugin's triggers; the others follow with the tables their template gave; agents' conflicts go", async () => {
  const { entries } = JSON.parse(readFileSync(new URL("../../drizzle/meta/_journal.json", import.meta.url), "utf8")) as { entries: { tag: string }[] };
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, entries[entries.findIndex((e) => e.tag === "0309_agent_templates") - 1]!.tag);
  await db.execute(sql`insert into "user" (id, name, email) values ('u', 'Owner', 'owner@example.com')`);
  await db.execute(sql`insert into organizations (id) values ('o')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('w', 'o')`);
  await db.execute(sql`insert into harnesses (id, workspace_id, owner_id, name, type, kind) values ('h', 'w', 'u', 'API', 'cloud', 'anthropic')`);
  // Its template names two tables: the owner renamed the second since.
  await db.execute(sql`insert into plugins (id, workspace_id, owner_id, name, description, components, definitions) values
    ('p', 'w', 'u', 'law-firm', '', '{"skills":[],"mcpServers":[],"agents":[]}', ${JSON.stringify({ agents: [{ name: "Drafting", tables: ["Contacts", "Leads"] }], primitives: [], triggers: [] })}::jsonb)`);
  await db.execute(sql`insert into skill_packages (id, workspace_id, owner_id, name, description, plugin_id) values ('pkg', 'w', 'u', 'law-firm', '', 'p')`);
  // Its instructions changed, its plugin's skill taken off, private, an extra skill only, nothing changed but its name; and the owner's own.
  const agent = (id: string, overridden: string[], access = "workspace") =>
    sql`(${id}, 'w', 'u', ${id}, 'h', 'Typed.', 'p', 'Drafting', ${JSON.stringify({ systemPrompt: "Draft.", skillPackageIds: ["pkg"], dataTables: ["tb_given", "tb_renamed"] })}::jsonb, ${JSON.stringify(overridden)}::jsonb, ${access})`;
  await db.execute(sql`insert into agents (id, workspace_id, owner_id, name, harness_id, system_prompt, plugin_id, plugin_component, upstream, overridden, access) values
    ${agent("a_prompt", ["systemPrompt"])}, ${agent("a_skill", ["skillPackageIds"])}, ${agent("a_private", [], "private")},
    ${agent("a_extra", ["skillPackageIds"])}, ${agent("a_named", ["name"])}`);
  await db.execute(sql`insert into agents (id, workspace_id, owner_id, name, harness_id, system_prompt) values ('a_own', 'w', 'u', 'Mine', 'h', 'Mine.')`);
  await db.execute(sql`insert into agent_skills (agent_id, package_id) values ('a_extra', 'pkg'), ('a_named', 'pkg'), ('a_prompt', 'pkg')`);
  // A table its template gave and one its owner gave, on one that follows and on one unlinked here.
  await db.execute(
    sql`insert into tables (id, workspace_id, name) values ('tb_given', 'w', 'Contacts'), ('tb_own', 'w', 'Notes'), ('tb_renamed', 'w', 'Prospects')`,
  );
  await db.execute(
    sql`insert into agent_tables (agent_id, table_id) values ('a_named', 'tb_given'), ('a_named', 'tb_own'), ('a_named', 'tb_renamed'), ('a_prompt', 'tb_given')`,
  );
  // A trigger of the plugin on an agent that follows, and one on an agent unlinked here, each with a conflict.
  await db.execute(sql`insert into triggers (id, owner_id, agent_id, kind, name, config, plugin_id, plugin_component, overridden) values
    ('t', 'u', 'a_named', 'manual', 'Go', '{"kind":"manual","placement":"button"}', 'p', 'Go', '["instructions"]'),
    ('t_freed', 'u', 'a_prompt', 'manual', 'Draft', '{"kind":"manual","placement":"button"}', 'p', 'Draft', '["instructions"]')`);
  await db.execute(sql`insert into plugin_conflicts (id, owner_id, plugin_id, kind, element_id, field, status) values
    ('c_agent', 'u', 'p', 'agent', 'a_named', 'name', 'open'), ('c_trigger', 'u', 'p', 'trigger', 't', 'instructions', 'open'),
    ('c_freed', 'u', 'p', 'trigger', 't_freed', 'instructions', 'open')`);
  await migrateDb(db);

  expect(rowsOf(await db.execute(sql`select id, plugin_id, plugin_component, system_prompt, extra_instructions from agents order by id`))).toEqual([
    { id: "a_extra", plugin_id: "p", plugin_component: "Drafting", system_prompt: "Typed.", extra_instructions: "" },
    { id: "a_named", plugin_id: "p", plugin_component: "Drafting", system_prompt: "Typed.", extra_instructions: "" },
    { id: "a_own", plugin_id: null, plugin_component: null, system_prompt: "Mine.", extra_instructions: "" },
    { id: "a_private", plugin_id: null, plugin_component: null, system_prompt: "Typed.", extra_instructions: "" },
    { id: "a_prompt", plugin_id: null, plugin_component: null, system_prompt: "Typed.", extra_instructions: "" },
    { id: "a_skill", plugin_id: null, plugin_component: null, system_prompt: "Typed.", extra_instructions: "" },
  ]);
  expect(rowsOf(await db.execute(sql`select agent_id, table_id, template_name from agent_tables order by agent_id, table_id`))).toEqual([
    { agent_id: "a_named", table_id: "tb_given", template_name: "Contacts" },
    { agent_id: "a_named", table_id: "tb_own", template_name: null },
    { agent_id: "a_named", table_id: "tb_renamed", template_name: "Leads" },
    { agent_id: "a_prompt", table_id: "tb_given", template_name: null },
  ]);
  expect(rowsOf(await db.execute(sql`select id from plugin_conflicts`))).toEqual([{ id: "c_trigger" }]);
  expect(rowsOf(await db.execute(sql`select id, plugin_id, plugin_component, overridden from triggers order by id`))).toEqual([
    { id: "t", plugin_id: "p", plugin_component: "Go", overridden: ["instructions"] },
    { id: "t_freed", plugin_id: null, plugin_component: null, overridden: [] },
  ]);
});
