import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { jobIdentity, ownerContext, personContext } from "../runners/test-support.ts";
import { personScope } from "../data/table-access.ts";
import { teamMembers, teamPermissions, teams } from "../db/schema.ts";
import type { TableScope } from "../platform/bundles.ts";
import { firstPage } from "./list.ts";

type Node = { "Relation Name"?: string; "Subplan Name"?: string; Plans?: Node[] };

/** What says who may open an item: read for each Audit row, they made a page of a few hundred rows take seconds. */
const ACCESS = ["access_grants", "team_members", "teams", "organization_members", "workspace_members", "tables"];

/** The tables of `ACCESS` that `reader`'s first page reads in a subplan run again for each Audit row it considers. */
async function readPerRow(reader: Parameters<typeof firstPage>[0], workspaceId: string, tables?: TableScope) {
  const { rows } = (await reader.db.execute(sql`explain (verbose, format json) ${firstPage(reader, workspaceId, tables)}`)) as unknown as {
    rows: { "QUERY PLAN": [{ Plan: Node }] | string }[];
  };
  const plan = rows[0]!["QUERY PLAN"];
  const root = (typeof plan === "string" ? (JSON.parse(plan) as [{ Plan: Node }]) : plan)[0].Plan;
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
