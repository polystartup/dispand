import { call, ORPCError } from "@orpc/server";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "../db/client.ts";
import { teams, user } from "../db/schema.ts";
import { canRead } from "../workspace/authorize.ts";
import { can } from "../workspace/permissions.ts";
import { message } from "../messages/index.ts";
import { workspacePeopleRows } from "../workspace/people.ts";
import { teamPeople } from "../workspace/teams.ts";
import type { ActPage, PageAct } from "./acts.ts";
import type { PageRead } from "./reads.ts";

// What a page with manager rights changes of who is in the workspace (`changeTeams`, `removePeople`): through the app's own
// procedures and every check they make, as the manager who has the page open, on their click. Names only, never an email:
// inviting people waits until a page's exits are proven closed in every browser. Roles stay the organization owner's.

/** The workspace's people, by name and role, the organization's owner as owner: who can open it now, as People lists them. */
const peopleNow = async (context: Parameters<PageRead["read"]>[0]) => {
  const { organizationId, workspaceId } = context.access;
  const rows = await workspacePeopleRows(context.db, { organizationId, workspaceId }, canRead(context.db, user.id, workspaceId));
  return rows.map((r) => ({ userId: r.userId, name: r.name, role: r.organizationRole === "owner" ? "owner" : r.workspaceRole! }));
};

const Person = z.object({ userId: z.string(), name: z.string() });

/** The workspace's teams with their people, and the people a team may take: what every member reads on People, by name. */
export const teamsOverview: PageRead = {
  name: "teams_overview",
  input: z.object({}),
  output: z.object({
    teams: z.array(z.object({ id: z.string(), name: z.string(), description: z.string().nullable(), people: z.array(Person) })),
    people: z.array(Person),
  }),
  read: async (context) => {
    const { workspaceId } = context.access;
    // As People lists them (`workspace.teams`), with who is in each: only people who can open the workspace now.
    const [rows, members, people] = await Promise.all([
      context.db
        .select({ id: teams.id, name: teams.name, description: teams.description })
        .from(teams)
        .where(and(eq(teams.workspaceId, workspaceId), isNull(teams.builtin)))
        .orderBy(asc(sql`lower(${teams.name})`), asc(teams.id)),
      teamPeople(context.db, workspaceId),
      peopleNow(context),
    ]);
    return {
      teams: rows.map((t) => ({ ...t, people: members.filter((m) => m.id === t.id).map(({ userId, name }) => ({ userId, name })) })),
      people: people.map(({ userId, name }) => ({ userId, name })),
    };
  },
};

/** The workspace's people with their roles, for removing one. */
export const peopleList: PageRead = {
  name: "people_list",
  input: z.object({}),
  output: z.array(z.object({ userId: z.string(), name: z.string(), role: z.string() })),
  read: peopleNow,
};

/**
 * Its procedure's call, as the person who has the page open, with the page's Audit row in the procedure's transaction, its last
 * statement; then the act is told committed.
 */
async function through(
  context: Parameters<PageAct["act"]>[0],
  path: ["workspace", "createTeam" | "updateTeam" | "deleteTeam" | "removePerson"],
  input: object,
  page: Pick<ActPage, "hold" | "ok" | "committed">,
  details: (id: string) => Record<string, string | number>,
): Promise<{ id: string }> {
  const { router } = await import("../rpc/router.ts");
  let saved: string | undefined;
  const pageAct = async (tx: Tx, id: string) => {
    await page.hold(tx);
    // Read with the write's locks held: whoever has the page open still holds the power's permission. One leaving gives up rights,
    // and by then its removal took the membership the permission is read from.
    const needs = path[1] === "removePerson" ? "people" : "teams";
    if (id !== context.actorId && !(await can(tx, context.access.workspaceId, context.actorId, needs)))
      throw new ORPCError("FORBIDDEN", message("pages.managersOnly"));
    await page.ok(tx, null, details(id));
    saved = id;
  };
  // shortcut: told committed once the procedure returns, as an agent's change is (`agent-acts.ts`).
  await call(router.workspace[path[1]] as never, input as never, { context: { ...context, pageAct } as never, path });
  page.committed();
  return { id: saved! };
}

/** A team's name as the page's Audit row names it, read before the change (it may rename or delete it). */
async function teamNameOf(context: Parameters<PageAct["act"]>[0], teamId: string): Promise<Record<string, string>> {
  const [found] = await context.db
    .select({ name: teams.name })
    .from(teams)
    .where(and(eq(teams.id, teamId), eq(teams.workspaceId, context.access.workspaceId), isNull(teams.builtin)));
  return found ? { teamName: found.name } : {};
}

const Name = z.string().trim().min(1).max(80);
const Description = z.string().trim().max(500);
const People = z.array(z.string().max(64)).max(200);

/** Makes a team of the workspace's people. */
const teamsAdd: PageAct = {
  name: "teams_add",
  applies: "names",
  input: z.object({ name: Name, description: Description.optional(), people: People }),
  act: (context, input: { name: string; description?: string; people: string[] }, page) =>
    through(context, ["workspace", "createTeam"], input, page, () => ({ teamName: input.name })),
};

/** Renames a team, changes its description, adds and removes people: what it names alone, never a whole list. */
const teamsChange: PageAct = {
  name: "teams_change",
  applies: "names",
  input: z.object({ teamId: z.string().max(64), name: Name.optional(), description: Description.nullish(), add: People.optional(), remove: People.optional() }),
  act: async (context, { teamId, ...change }: { teamId: string; name?: string; description?: string | null; add?: string[]; remove?: string[] }, page) => {
    const named = await teamNameOf(context, teamId);
    return through(context, ["workspace", "updateTeam"], { id: teamId, ...change }, page, () => named);
  },
};

/** Deletes a team: the requests that waited on it close. */
const teamsRemove: PageAct = {
  name: "teams_remove",
  applies: "names",
  input: z.object({ teamId: z.string().max(64) }),
  act: async (context, { teamId }: { teamId: string }, page) => {
    const named = await teamNameOf(context, teamId);
    return through(context, ["workspace", "deleteTeam"], { id: teamId }, page, () => named);
  },
};

/** Removes someone from this workspace, as People does: their access, teams, subscriptions and tokens here end. */
const peopleRemove: PageAct = {
  name: "people_remove",
  applies: "names",
  input: z.object({ userId: z.string().max(64) }),
  act: async (context, { userId }: { userId: string }, page) => {
    const { organizationId, workspaceId } = context.access;
    await through(context, ["workspace", "removePerson"], { organizationId, workspaceId, userId }, page, () => ({ userId }));
    return { id: userId };
  },
};

export const PEOPLE_ACTS: PageAct[] = [teamsAdd, teamsChange, teamsRemove, peopleRemove];
