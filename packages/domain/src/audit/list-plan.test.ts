import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { expect, test } from "vitest";
import { jobIdentity, ownerContext, personContext } from "../runners/test-support.ts";
import { personScope } from "../data/table-access.ts";
import { teamMembers, teamPermissions, teams } from "../db/schema.ts";
import type { TableScope } from "../platform/bundles.ts";
import { readableRun } from "../workspace/access.ts";
import { firstPage } from "./list.ts";

type Node = { "Relation Name"?: string; "Subplan Name"?: string; Plans?: Node[] };

/** `reader`'s first page's plan. */
async function planOf(reader: Parameters<typeof firstPage>[0], workspaceId: string, tables?: TableScope) {
  const { rows } = (await reader.db.execute(sql`explain (verbose, format json) ${firstPage(reader, workspaceId, tables)}`)) as unknown as {
    rows: { "QUERY PLAN": [{ Plan: Node }] | string }[];
  };
  const plan = rows[0]!["QUERY PLAN"];
  return (typeof plan === "string" ? (JSON.parse(plan) as [{ Plan: Node }]) : plan)[0].Plan;
}

/** What says who may open an item: read for each Audit row, they made a page of a few hundred rows take seconds. */
const ACCESS = ["access_grants", "team_members", "teams", "organization_members", "workspace_members", "tables"];

/** The tables of `ACCESS` that `reader`'s first page reads in a subplan run again for each Audit row it considers. */
async function readPerRow(reader: Parameters<typeof firstPage>[0], workspaceId: string, tables?: TableScope) {
  const root = await planOf(reader, workspaceId, tables);
  // A subplan the plan uses hashed (said in what uses it: `verbose`) is run once, as an InitPlan is; any other runs for each row of the plan it is in.
  const hashed = new Set([...JSON.stringify(root).matchAll(/hashed SubPlan (\d+)/g)].map((m) => `SubPlan ${m[1]}`));
  const found = new Set<string>();
  // Under a subplan run once, the rest runs for its own rows, never for the page's.
  const walk = (node: Node, perRow: boolean) => {
    const name = node["Subplan Name"] ?? "";
    if (name.startsWith("InitPlan") || hashed.has(name)) return;
    const here = perRow || name.startsWith("SubPlan");
    if (here && ACCESS.includes(node["Relation Name"] ?? "")) found.add(node["Relation Name"]!);
    for (const child of node.Plans ?? []) walk(child, here);
  };
  walk(root, false);
  return [...found];
}

test("who may open an agent or a trigger is decided once for an Audit page, never for each of its rows", async () => {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  const manager = await personContext(owner, "mia", "manager");
  const identity = await jobIdentity(owner);
  expect(await readPerRow({ db, ownerId: manager.ownerId, job: undefined }, workspaceId)).toEqual([]);
  expect(await readPerRow({ db, ownerId: owner.ownerId, job: identity }, workspaceId)).toEqual([]);
});

test("which tables a member who reads the Audit by a permission may see is decided once for an Audit page, never for each of its rows", async () => {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  const member = await personContext(owner, "mel", "member");
  await db.insert(teams).values({ id: "team_audit", workspaceId, name: "Audit" });
  await db.insert(teamMembers).values({ teamId: "team_audit", userId: member.ownerId });
  await db.insert(teamPermissions).values({ teamId: "team_audit", permission: "audit" });
  const scope = await personScope(db, workspaceId, member.ownerId);
  expect(scope).toBe("all");
  expect(await readPerRow({ db, ownerId: member.ownerId, job: undefined }, workspaceId, scope)).toEqual([]);
});

/** How many times `part` is in `text`. */
const times = (text: string, part: string) => text.split(part).length - 1;

test("an Audit page writes each access check once, not once for each id a row names: its statement took longer to plan than to run", async () => {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  const identity = await jobIdentity(owner);
  const reader = { db, ownerId: owner.ownerId, job: identity };
  const page = firstPage(reader, workspaceId).toSQL().sql;
  // What a Job may read of a run (`readableRun`), checked over the six runs a row may name.
  const readable = new PgDialect().sqlToQuery(readableRun(reader)!).sql;
  const conversation = 'from "runs" "run_conversation"';
  expect(times(readable, conversation)).toBeGreaterThan(0);
  expect(times(page, conversation)).toBe(times(readable, conversation));
  // Whether an agent a row names was deleted while private, over its five agents.
  expect(times(firstPage({ db, ownerId: owner.ownerId, job: undefined }, workspaceId).toSQL().sql, "'agent.deleted'")).toBe(1);
});

test("an Audit page reads the run of each row it shows by its id, never every run of the workspace in a join", async () => {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  const identity = await jobIdentity(owner);
  // Every relation the plan reads outside a subplan: the page's own joins.
  const joined = (node: Node): string[] =>
    node["Subplan Name"] ? [] : [...(node["Relation Name"] ? [node["Relation Name"]] : []), ...(node.Plans ?? []).flatMap(joined)];
  for (const job of [undefined, identity]) expect(joined(await planOf({ db, ownerId: owner.ownerId, job }, workspaceId))).not.toContain("runs");
});
