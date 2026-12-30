import { z } from "zod";
import { MAX_AGENT_TABLES } from "../platform/bundles.ts";
import type { ROW_OPERATIONS } from "../triggers/model.ts";
import type { Permission } from "../db/schema.ts";

// Pure: what a page an agent builds may do, for its approval, the server and the web app.

/**
 * Every power a page may declare, with the calls it gives: each an existing platform tool
 * (`platform/tools.ts`), one of `START_CALLS` (`pages/use.ts`) or one of `PAGE_READS` (`pages/reads.ts`), run as the person who has the page open. A power here needs its line on
 * the approval card, in each language (`questions:proposal.page.powers`): a test fails without it.
 * In the card's order. `destroys`: it can lose data, so the card opens on it, in red. `fires`: the
 * changes of rows it makes, which start the agents that wait for them. `reads`: it changes nothing.
 * `clicks`: its calls that change Dispand itself, so go through only on the person's click in the page (`apps/web/src/lib/page-calls.ts`);
 * its other calls read.
 * `dispand`: it reaches Dispand itself, beyond tables and starts, so the page runs with its exits closed (`closesExits`).
 * `permission`: it uses the opener's right to do what the permission covers, so only someone who holds it approves or restores a
 * version holding it, and its calls go through only for an opener who holds it now. Every other power runs with a member's reach.
 */
export const PAGE_POWERS = {
  deleteTables: { calls: ["tables_delete"], destroys: true },
  deleteRows: { calls: ["rows_delete"], destroys: true, fires: ["deleted", "updated"] },
  changeTables: { calls: ["tables_rename", "fields_create", "fields_update", "fields_reorder", "fields_retype", "fields_delete"], destroys: true },
  createTables: { calls: ["tables_create"] },
  addRows: { calls: ["rows_create"], fires: ["created"] },
  changeRows: { calls: ["rows_update"], fires: ["updated"] },
  startAgents: { calls: ["jobs_start"] },
  startWorkflows: { calls: ["runs_start"] },
  switchTriggers: { calls: ["triggers_status", "triggers_switch"], dispand: true, clicks: ["triggers_switch"] },
  askApproval: { calls: ["approvals_ask", "approvals_withdraw", "approvals_mine"], dispand: true, clicks: ["approvals_ask", "approvals_withdraw"] },
  seeJobs: { calls: ["jobs_list"], reads: true, dispand: true },
  seeSpending: { calls: ["spending_month"], reads: true, dispand: true },
  seeWorkLists: { calls: ["work_list"], reads: true, dispand: true },
  seeTriggerEvents: { calls: ["trigger_events"], reads: true, dispand: true },
  seeTimeline: { calls: ["row_timeline"], reads: true, dispand: true },
  stopJobs: { calls: ["jobs_stop"], dispand: true, clicks: ["jobs_stop"] },
  stopAnyJobs: { calls: ["jobs_stop_any"], dispand: true, permission: "budgets", clicks: ["jobs_stop_any"] },
  readAudit: { calls: ["audit_list"], reads: true, dispand: true, permission: "audit" },
  deleteAgents: { calls: ["agents_remove"], destroys: true, dispand: true, permission: "oversee", clicks: ["agents_remove"] },
  changeAgents: {
    calls: ["agents_overview", "agents_add", "agents_change"],
    dispand: true,
    permission: "settings",
    clicks: ["agents_add", "agents_change"],
  },
  setBudgets: {
    calls: ["budgets_overview", "budgets_set", "job_limits_set", "time_zone_set"],
    dispand: true,
    permission: "budgets",
    clicks: ["budgets_set", "job_limits_set", "time_zone_set"],
  },
  setPrices: { calls: ["prices_overview", "prices_set"], dispand: true, permission: "budgets", clicks: ["prices_set"] },
  removePeople: { calls: ["people_list", "people_remove"], destroys: true, dispand: true, permission: "people", clicks: ["people_remove"] },
  changeTeams: {
    calls: ["teams_overview", "teams_add", "teams_change", "teams_remove"],
    destroys: true,
    dispand: true,
    permission: "teams",
    clicks: ["teams_add", "teams_change", "teams_remove"],
  },
  changeToolPermissions: {
    calls: ["tool_permissions", "tool_permissions_set"],
    destroys: true,
    dispand: true,
    permission: "settings",
    clicks: ["tool_permissions_set"],
  },
  managePlugins: {
    calls: ["plugins_installed", "plugin_removal", "plugins_update", "plugins_uninstall"],
    destroys: true,
    dispand: true,
    permission: "plugins",
    clicks: ["plugins_update", "plugins_uninstall"],
  },
  installPlugins: { calls: ["plugins_available", "plugin_add"], dispand: true, permission: "plugins", clicks: ["plugin_add"] },
  invitePeople: {
    calls: ["invitations_status", "people_invite"],
    dispand: true,
    permission: "people",
    clicks: ["people_invite"],
  },
  read: { calls: ["tables_list", "tables_get", "rows_list", "rows_get", "rows_summary"], reads: true },
} as const satisfies Record<
  string,
  {
    calls: readonly string[];
    destroys?: true;
    reads?: true;
    dispand?: true;
    permission?: Permission;
    clicks?: readonly string[];
    fires?: readonly (typeof ROW_OPERATIONS)[number][];
  }
>;

export type PagePower = keyof typeof PAGE_POWERS;

const Ids = z.array(z.string().min(1).max(64)).min(1).max(MAX_AGENT_TABLES);
const Tables = z.union([z.literal("all"), Ids]);

/** The changes a page may ask a person to approve (`askApproval`): rows only, as the powers of the same names name them. */
// shortcut: rows only, as the design's first example; other powers join once their card lines say what an approver makes.
export const ASKABLE = ["addRows", "changeRows", "deleteRows"] as const;
const AskedChanges = z
  .strictObject({ addRows: Tables.optional(), changeRows: Tables.optional(), deleteRows: Tables.optional() })
  .refine((on) => ASKABLE.some((power) => on[power]), "Name the changes it may ask for");

/** An address as the app's invitations take it (`workspace/invitations.ts`). */
const Email = z.string().trim().max(254).toLowerCase().pipe(z.email());

/** What a version of a page may do, as a person approved it. A power left out is one it doesn't have. */
export const Powers = z.strictObject({
  deleteTables: Tables.optional().describe('The tables it can delete with all their rows, by id, or "all"'),
  deleteRows: Tables.optional().describe('The tables whose rows it deletes, by id, or "all": name the tables that refer to them too, whose cells it clears'),
  changeTables: Tables.optional().describe('The tables it renames and whose fields it adds, changes and deletes, by id, or "all"'),
  createTables: z.literal(true).optional().describe('It creates tables. To work on those it made, its other powers must be on "all"'),
  addRows: Tables.optional().describe('The tables it adds rows to, by id, or "all"'),
  changeRows: Tables.optional().describe('The tables whose rows it changes, by id, or "all"'),
  // Never "all": what can cost money is named, one by one.
  startAgents: Ids.optional().describe("The agents' buttons it presses: ids of manual triggers placed as a button"),
  startWorkflows: Ids.optional().describe("The workflows it starts, by id"),
  switchTriggers: z
    .strictObject({ triggers: Ids.optional(), agents: Ids.optional() })
    .refine((on) => on.triggers || on.agents, "Name triggers, agents or both")
    .optional()
    .describe(
      "The workspace's triggers it turns on and off, on its person's click: by id (`triggers`), and every trigger of the agents named (`agents`). Never a private one. Turning one on can cost money",
    ),
  askApproval: z
    .strictObject({
      to: Ids.describe(
        "The people and teams it may ask, by id (as workspace_teams lists them): members of the workspace who answer Approvals, never a read-only person; a team's id asks those of its people who can, and the first answer settles it",
      ),
      changes: AskedChanges.describe(
        "What it may ask them to approve, as its own powers would name it: made with the rights of whoever approves, never the page's",
      ),
    })
    .optional()
    .describe(
      "It asks the people or teams named to approve a change of rows, on its person's click: each sees it in their Inbox, and the change is made with the approver's rights if they approve. The page itself needs no power for that change",
    ),
  seeJobs: z
    .literal(true)
    .optional()
    .describe("It lists the workspace's Jobs with how each goes, never a conversation's, and never what a Job was told or said"),
  seeSpending: z
    .literal(true)
    .optional()
    .describe("It reads what the workspace spent this month, in total and by agent, as a member does: the opener's own private agents in one unnamed line"),
  seeWorkLists: Tables.optional().describe(
    'The tables whose work lists it reads, by id, or "all": what is next, what is being worked on since when, and why rows wait, never a private trigger\'s',
  ),
  seeTriggerEvents: z
    .literal(true)
    .optional()
    .describe(
      "It reads what the workspace's triggers did: each change, due time, poll item and delivery they received, and whether it started a Job, waited, or was skipped, refused or stopped; never a private trigger's, nor what came",
    ),
  seeTimeline: Tables.optional().describe(
    "The tables whose rows it follows from start to end, by id, or \"all\": a row's changes, what triggers did with them, its takes, the Jobs they started and who answered their Questions and Approvals, and when; never what changed, nor a question's words",
  ),
  stopJobs: z.literal(true).optional().describe("It stops Jobs the person who has it open started, never another's, and only on their click"),
  stopAnyJobs: z
    .literal(true)
    .optional()
    .describe(
      "Manager rights: it stops any of the workspace's Jobs but a conversation's, only on its person's click and when they manage the workspace. Only a manager approves it",
    ),
  readAudit: z
    .literal(true)
    .optional()
    .describe("Manager rights: it reads the workspace's Audit as a manager does, never people's sign-ins and password changes. Only a manager approves it"),
  deleteAgents: z
    .literal(true)
    .optional()
    .describe(
      "Manager rights: it deletes the workspace's agents (never a private one, Stem or a plugin's), only on its person's click and when they manage the workspace. Give changeAgents too, to list them. Only a manager approves it",
    ),
  changeAgents: z
    .literal(true)
    .optional()
    .describe(
      "Manager rights: it lists the workspace's agents (never a private one, Stem or a plugin's), makes new ones with no table, tool or skill, and changes their name, model and instructions, only on its person's click and when they manage the workspace. Only a manager approves it",
    ),
  setBudgets: z
    .literal(true)
    .optional()
    .describe(
      "Manager rights: it reads and sets the workspace's monthly budget, limit per Job and time zone, and the budgets and limits per Job of the workspace's own agents (never a private one's, Stem's or a plugin's, nor a trigger's), only on its person's click and when they manage the workspace; never what anything spent. Only a manager approves it",
    ),
  setPrices: z
    .literal(true)
    .optional()
    .describe(
      "Manager rights: it reads the prices of the models of the workspace's cloud harnesses and sets them, only on its person's click and when they manage the workspace; never a private agent's model nor a harness's address. Only a manager approves it",
    ),
  removePeople: z
    .literal(true)
    .optional()
    .describe(
      "Manager rights: it lists the workspace's people by name and role, never an email, and removes one from the workspace as People does, only on its person's click and when they manage the workspace. Only a manager approves it",
    ),
  changeTeams: z
    .literal(true)
    .optional()
    .describe(
      "Manager rights: it lists the workspace's teams and people by name, never an email, and makes, changes and deletes teams (a deleted team is gone, with who was in it and the requests that waited on it), only on its person's click and when they manage the workspace. Only a manager approves it",
    ),
  changeToolPermissions: z
    .literal(true)
    .optional()
    .describe(
      "Manager rights: it lists what each of the workspace's agents (never a private one, Stem or a plugin's) may do with its tools, and sets an action to Run (without asking), Ask or Off, only on its person's click and when they manage the workspace; never a tool's set-up, keys or sign-in. Only a manager approves it",
    ),
  managePlugins: z
    .literal(true)
    .optional()
    .describe(
      "Manager rights: it lists the workspace's plugins, updates one to the newer version Dispand offers only when that needs no decision (as update by itself would), and uninstalls one with a stated keep or delete for each of its elements (what is deleted is gone, its rows and memory with it), only on its person's click and when they manage the workspace; never an install. Only a manager approves it",
    ),
  installPlugins: z
    .strictObject({
      plugins: z
        .array(
          z.strictObject({
            marketplaceId: z.string().min(1).max(64),
            entryName: z.string().min(1).max(200),
            /** `plugins_preview`'s token: the commit and the files the card shows, all the page installs. */
            reviewed: z.string().min(1).max(64),
            skills: z.array(z.string().min(1).max(64)).min(1).max(200),
          }),
        )
        .min(1)
        .max(10)
        .refine((plugins) => new Set(plugins.map((p) => `${p.marketplaceId}/${p.entryName}`)).size === plugins.length, "Name each plugin once"),
    })
    .optional()
    .describe(
      "Manager rights: it installs the skills named of the marketplace entries named, each exactly as plugins_preview read it (give its reviewed token), only on its person's click and when they manage the workspace, and only with a clean scan where Dispand scans plugins; never its MCP servers, agent files, setup or a native install. Name every entry it may install, from a marketplace of this workspace. Only a manager approves it",
    ),
  invitePeople: z
    .strictObject({
      people: z
        .array(z.strictObject({ email: Email, role: z.enum(["manager", "member", "reader"]) }))
        .min(1)
        .max(50)
        .refine((people) => new Set(people.map((p) => p.email)).size === people.length, "Name each address once"),
    })
    .optional()
    .describe(
      "Manager rights: it invites to the workspace the people named, by address, each with the role given, only on its person's click and when they manage the workspace; only a new invitation goes out, never one again while one waits. Name every address it may invite: it can invite no other. Only a manager approves it",
    ),
  read: Tables.optional().describe('The tables it reads, by id, or "all": every table of the workspace, those made later included'),
} satisfies Record<PagePower, z.ZodType>);
export type Powers = z.infer<typeof Powers>;

/** The powers these declare, in the card's order. */
export const declared = (powers: Powers): PagePower[] => (Object.keys(PAGE_POWERS) as PagePower[]).filter((power) => powers[power] !== undefined);

/**
 * These powers as someone who doesn't manage the workspace may read them: the addresses a page invites (`invitePeople`) are
 * managers' to see, as the invitations People lists. Each keeps its role, its address left empty.
 */
export const withoutAddresses = (powers: Powers): Powers =>
  powers.invitePeople ? { ...powers, invitePeople: { people: powers.invitePeople.people.map((p) => ({ ...p, email: "" })) } } : powers;

/** The tables these powers name, by id. */
export const tableIdsOf = ({ startAgents: _agents, startWorkflows: _workflows, switchTriggers: _switched, askApproval, ...onTables }: Powers): string[] =>
  [...Object.values(onTables), ...Object.values(askApproval?.changes ?? {})].flatMap((on) => (Array.isArray(on) ? on : []));

/** Whether these powers reach the table, by id or as one of all. */
export const reachesTable = (powers: Powers, tableId: string): boolean =>
  tableIdsOf(powers).includes(tableId) || [...Object.values(powers), ...Object.values(powers.askApproval?.changes ?? {})].some((on) => on === "all");

/** Whether a page with these powers runs with its exits closed: it holds one that reaches Dispand itself. */
export const closesExits = (powers: Powers): boolean => declared(powers).some((power) => "dispand" in PAGE_POWERS[power]);

/** Whether a call goes through only on the person's click in the page. */
export const clicked = (call: string): boolean => {
  const power = powerOf(call);
  return !!power && "clicks" in PAGE_POWERS[power] && (PAGE_POWERS[power].clicks as readonly string[]).includes(call);
};

/** Whether a call changes something: none of a power that reads, and of one with `clicks`, only those. */
export const changes = (call: string): boolean => {
  const power = powerOf(call);
  return !!power && !reads(power) && (!("clicks" in PAGE_POWERS[power]) || clicked(call));
};

/** The permission a power uses of its opener's, if any. */
export const permissionOf = (power: PagePower): Permission | undefined => (PAGE_POWERS[power] as { permission?: Permission }).permission;

/** Whether a power uses a permission of its opener's. */
export const manager = (power: PagePower): boolean => permissionOf(power) !== undefined;

/** The permissions these powers use, each once: only someone who holds them all approves or restores such a version. */
export const pagePermissions = (powers: Powers): Permission[] => [...new Set(declared(powers).flatMap((power) => permissionOf(power) ?? []))];

/** Whether these powers use any permission of their opener's. */
export const managerPage = (powers: Powers): boolean => pagePermissions(powers).length > 0;

/** Whether a power changes nothing. */
export const reads = (power: PagePower): boolean => "reads" in PAGE_POWERS[power];

/** Of a power that also changes Dispand on a click, its calls that go through with none. */
type Unclicked<P> = P extends { calls: readonly (infer C)[]; clicks: readonly (infer K)[] } ? Exclude<C, K> : never;

/**
 * A power's calls that go through with no click, of one that also changes Dispand on a click: what the page's code reads as
 * soon as it opens, which its card says too.
 */
export const unclicked = (power: PagePower): Unclicked<(typeof PAGE_POWERS)[PagePower]>[] => {
  const p: { calls: readonly string[]; clicks?: readonly string[] } = PAGE_POWERS[power];
  return (p.clicks ? p.calls.filter((call) => !p.clicks!.includes(call)) : []) as Unclicked<(typeof PAGE_POWERS)[PagePower]>[];
};

/** Whether a power can lose data. */
export const destroys = (power: PagePower): boolean => "destroys" in PAGE_POWERS[power];

/**
 * The agents a page starts without calling them, for its card: those waiting for a change of rows it can make, with the tables they watch.
 * `privateStarts`: someone's private trigger may start too; which, on which agent and table, is told to nobody.
 */
export type PageShown = {
  starts: { agentId: string; tableIds: string[] }[];
  privateStarts?: true;
  /**
   * What `installPlugins` installs: each entry's marketplace (null: removed since) and commit, as its token binds them, read when
   * it was proposed. A page's history has no commit (`sha`): its token still installs that one or nothing.
   */
  plugins?: { marketplaceId: string; entryName: string; marketplace: string | null; source?: string; sha?: string; skills: string[] }[];
};

/** The power that gives a call, if any does. */
export const powerOf = (call: string): PagePower | undefined =>
  (Object.keys(PAGE_POWERS) as PagePower[]).find((power) => (PAGE_POWERS[power].calls as readonly string[]).includes(call));
