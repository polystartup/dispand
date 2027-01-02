import { ORPCError } from "@orpc/server";
import { and, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { ID } from "@dispand/runner-protocol";
import { accessible } from "../access/check.ts";
import { notThereFor } from "../access/cant-open.ts";
import { everyone } from "../access/kinds.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  type AccessLevel,
  agents,
  artifacts,
  fields,
  pagePins,
  pages,
  pageVersions,
  questions,
  stepRuns,
  tables,
  teams,
  triggers,
  workflows,
  workflowVersions,
} from "../db/schema.ts";
import { questionView, runBound } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { errorKind } from "../log.ts";
import { message, say, sentence } from "../messages/index.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "../platform/call.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import { hiddenTables } from "../data/table-access.ts";
import { pagePermissions, type PageShown, Powers, tableIdsOf, withoutAddresses } from "./powers.ts";
import { roleIn } from "../workspace/authorize.ts";
import { holdsAll } from "../workspace/permissions.ts";
import { MAX_PAGES, PageTitle } from "./procedures.ts";
import { isBuilt } from "./built.ts";
import { addVersion, holdPage, missingTable, startedBy } from "./versions.ts";
import { jobReader, openTrigger } from "../triggers/access.ts";
import { switchable, type Switched } from "./acts.ts";

// `pages_build`: an agent proposes a page it showed in its conversation, and once a person
// approves it, its code is the workspace's page. The approval is the consent: what they approved
// is the artifact, which never changes, so the page is exactly the code their card showed.

const traces = tracer("pages");

export const BuildInput = z.object({
  artifactId: z.string().min(1).max(ID).describe("The artifact artifact_show gave you in this conversation, in the html format: its code is the page"),
  title: PageTitle.describe("The page's name in the sidebar. One you change keeps the name it has"),
  changes: z
    .strictObject({ pageId: z.string().max(ID), version: z.number().int() })
    .optional()
    .describe("To change a page agents built: its id and the version you changed, as pages_get gave them. This becomes its next version, for everyone"),
  powers: Powers.default({}).describe(
    "What its code may do, each on the tables it needs and no more: the card says so to the person, and every other call is refused",
  ),
});

export const BUILD_DESCRIPTION =
  'Makes a page of an HTML artifact you showed in this conversation, or the next version of one (changes): every member of the workspace can open it, and it is pinned in the sidebar of the person who approves it. Show the finished page with artifact_show first, then propose it: the person can try it on the card. Its code reads and changes tables, and starts agents and workflows, with genframe.callTool, once you declare that in powers: read references/pages.md of the dispand-platform skill first. A page runs only its own <script> elements: set handlers with addEventListener, as attributes such as onclick="…" never run.';

export const ReadPageInput = z.strictObject({ id: z.string().max(ID).describe("The page's id, from pages_list") });

/** The pages agents built in the workspace that the Job has `level` on as its person (`accessible`), at their latest version. */
const latest = (db: Db, job: JobIdentity, level: AccessLevel = "view") =>
  db
    .selectDistinctOn([pages.id], { id: pages.id, title: pages.title, version: pageVersions.version, code: pageVersions.code, powers: pageVersions.powers })
    .from(pages)
    .innerJoin(pageVersions, eq(pageVersions.pageId, pages.id))
    .where(and(eq(pages.workspaceId, job.workspaceId), accessible("page", jobReader(db, job), level)))
    .orderBy(pages.id, desc(pageVersions.version))
    .as("latest");

/** `pages_list`: a person's own pages, of widgets, aren't told. */
export function listPagesTool(app: PlatformApp, job: JobIdentity): Promise<ToolResult> {
  return inSpan(traces, "pages.tool_list", { "dispand.job.id": job.runId }, errorKind, async () => {
    const l = latest(app.db, job);
    return { ok: true, output: await app.db.select({ id: l.id, title: l.title, version: l.version }).from(l).orderBy(l.title, l.id) };
  });
}

/** `pages_get`: a page with its code and powers, for the agent that is to change it. */
export function readPageTool(app: PlatformApp, job: JobIdentity, input: unknown): Promise<ToolResult> {
  return inSpan(traces, "pages.tool_get", { "dispand.job.id": job.runId }, errorKind, async () => {
    const l = latest(app.db, job);
    const [page] = await app.db
      .select()
      .from(l)
      .where(eq(l.id, (input as z.infer<typeof ReadPageInput>).id));
    if (!page) return { ok: false, error: await notThereFor(app.db, job, NO_PAGE) };
    // Its code may say what a table holds: one the Job may not open isn't there for it.
    const hidden = await hiddenTables(app.db, { type: "job", runId: job.runId, workspaceId: job.workspaceId }, tableIdsOf(page.powers));
    // The addresses it invites are managers' to see: a Job is told only that there are some, with their roles.
    return hidden.size > 0 ? { ok: false, error: "Not found" } : { ok: true, output: { ...page, powers: withoutAddresses(page.powers) } };
  });
}

const NO_PAGE = "This is no page an agent built here: pages_list gives their ids";
const CHANGED_SINCE =
  "The page changed since you read it, and this would undo that change: read it again with pages_get, make yours in that code, and propose it again";

/** A handler written as an attribute: a page's policy never runs it, whoever wrote it. */
const INLINE_HANDLER = /<[a-z][^<>]*\son[a-z]+\s*=/i;

/** A handler of a form's `submit`: the frame's sandbox allows no forms, so the browser never fires it and says nothing. */
const SUBMIT_HANDLER = /addEventListener\(\s*["'`]submit["'`]|\.onsubmit\s*=/;

/** A page's markup without what its scripts hold: a handler written in a string there is text. */
const markup = (code: string) =>
  code
    .split(/<script/i)
    .map((part, i) => (i === 0 ? part : part.slice(part.toLowerCase().indexOf("</script"))))
    .join("");

/** The code of the artifact a page is made of, or why it can't be one. */
async function pageCode(db: Db | Tx, job: JobIdentity, artifactId: string): Promise<{ code: string } | { refused: string }> {
  const [made] = await db
    .select({ format: artifacts.format, code: artifacts.code })
    .from(artifacts)
    .where(and(eq(artifacts.id, artifactId), eq(artifacts.runId, job.runId)));
  if (!made) return { refused: "artifactId names no artifact of this Job: show the page with artifact_show first" };
  if (made.format !== "html") return { refused: "A page is made of an html artifact, and this one is an svg" };
  if (INLINE_HANDLER.test(markup(made.code)))
    return { refused: 'A handler attribute such as onclick="…" never runs on a page: set it with addEventListener, show the page again and propose that one' };
  if (SUBMIT_HANDLER.test(made.code))
    return { refused: 'A form\'s submit never fires on a page: use <button type="button"> with a click handler, show the page again and propose that one' };
  return { code: made.code };
}

/** What the card says of a page beyond its powers (`PageShown`), or why it can't be proposed: a string, as `PlatformTool.shown` refuses. */
export async function pageShown(app: PlatformApp, job: JobIdentity, input: unknown): Promise<PageShown | string | undefined> {
  const { artifactId, powers, changes } = input as z.infer<typeof BuildInput>;
  const found = await pageCode(app.db, job, artifactId);
  if ("refused" in found) return found.refused;
  const l = latest(app.db, job, "edit");
  if (changes) {
    const [now] = await app.db.select({ version: l.version }).from(l).where(eq(l.id, changes.pageId));
    if (!now) return notThereFor(app.db, job, NO_PAGE);
    if (now.version !== changes.version) return CHANGED_SINCE;
  }
  const missing = await missingTable(app.db, job.workspaceId, powers);
  if (missing) return `powers names ${missing}, which is no table of this workspace: make its tables first, and give the ids they have`;
  const unstartable = await notStartable(app.db, job, powers.startAgents ?? [], powers.startWorkflows ?? []);
  if (unstartable) return unstartable;
  const unswitchable = powers.switchTriggers && (await notSwitchable(app.db, job.workspaceId, powers.switchTriggers));
  if (unswitchable) return unswitchable;
  // Whom it asks answers Approvals in the workspace now: never a read-only person, nor one who left; or is one of its teams.
  for (const to of powers.askApproval?.to ?? [])
    if (to.startsWith("team_")) {
      const [team] = await app.db
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.id, to), eq(teams.workspaceId, job.workspaceId), isNull(teams.builtin)));
      if (!team) return `powers.askApproval.to names ${to}, which is no team of this workspace: give the ids workspace_teams lists`;
    } else if (!(await roleIn(app.db, job.workspaceId, to)))
      return `powers.askApproval.to names ${to}, who doesn't approve in this workspace: give ids of its members or teams, as workspace_teams lists them, or ask the person whom to name; never a read-only person`;
  for (const deleteRows of [powers.deleteRows, powers.askApproval?.changes.deleteRows]) {
    if (!Array.isArray(deleteRows)) continue;
    const referring = await app.db
      .select({ id: tables.id })
      .from(fields)
      .innerJoin(tables, eq(tables.id, fields.tableId))
      .where(and(inArray(fields.referencesTableId, deleteRows), eq(tables.workspaceId, job.workspaceId)));
    // Which one isn't said: the agent may not work on that table.
    if (referring.some((table) => !deleteRows.includes(table.id)))
      return "Deleting these rows clears the cells of another table that name them: add to powers.deleteRows (or powers.askApproval.changes.deleteRows) each table with a reference field to one of these (look at your other tables with tables_get, and ask the person when you find none)";
  }
  const plugins = powers.installPlugins && (await shownPlugins(app, job, powers.installPlugins.plugins));
  if (typeof plugins === "string") return plugins;
  const [started] = await startedBy(app.db, job.workspaceId, [powers], jobReader(app.db, job));
  const shown = { ...started!, ...(plugins ? { plugins } : {}) };
  return shown.starts.length || shown.privateStarts || shown.plugins ? shown : undefined;
}

/** Each entry a page may install, as its token binds it (marketplace, commit and files), or why it can't be proposed. */
async function shownPlugins(app: PlatformApp, job: JobIdentity, offered: NonNullable<Powers["installPlugins"]>["plugins"]) {
  const { readForReview } = await import("../plugins/procedures.ts");
  const shown: NonNullable<PageShown["plugins"]> = [];
  for (const p of offered) {
    const found = await readForReview(app.db, job.workspaceId, p, !!app.gitFileUrls).catch(() => null);
    if (!found)
      return `powers.installPlugins names ${p.entryName}, which no marketplace of this workspace lists as marketplaceId ${p.marketplaceId}: give them as plugins_preview took them`;
    if (found.preview.reviewed !== p.reviewed) return "The plugin changed since you read it: read it again with plugins_preview and propose again";
    // Its skills' files and scripts are shown on a Job's install item, never on a page's card: installed in Plugins, or by that item.
    if (found.preview.community)
      return `${p.entryName} comes from a repository the skill directory found: a page can't install it; propose plugins_install instead`;
    const unknown = p.skills.find((name) => !found.read.contents.skills.some((s) => s.name === name));
    if (unknown) return `powers.installPlugins names the skill ${unknown}, which ${p.entryName} doesn't have: give names plugins_preview listed`;
    // The repository its token binds, where the marketplace lists one held elsewhere.
    const source = found.read.url !== found.market.url ? { source: found.read.url } : {};
    shown.push({ marketplaceId: p.marketplaceId, entryName: p.entryName, marketplace: found.market.url, ...source, sha: found.read.sha, skills: p.skills });
  }
  return shown;
}

/** Why a page can't start one of these: it isn't there, or it opens a chat, which a page has no place for. */
async function notStartable(db: Db, job: JobIdentity, triggerIds: string[], workflowIds: string[]): Promise<string | undefined> {
  const { workspaceId } = job;
  const buttons = triggerIds.length
    ? await db
        .select({ id: triggers.id })
        .from(triggers)
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(
          and(
            inArray(triggers.id, triggerIds),
            eq(agents.workspaceId, workspaceId),
            openTrigger(jobReader(db, job)),
            sql`${triggers.config}->>'placement' = 'button'`,
          ),
        )
    : [];
  const trigger = triggerIds.find((id) => !buttons.some((b) => b.id === id));
  if (trigger) return `powers.startAgents names ${trigger}, which is no button of an agent: give ids of triggers of kind manual, with placement button`;
  const found = workflowIds.length
    ? await db
        .select({ id: workflows.id, def: workflowVersions.def })
        .from(workflows)
        .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
        // A page agents build is for everyone: a Private workflow would start for nobody else (`access.set` refuses it there too).
        .where(and(inArray(workflows.id, workflowIds), eq(workflows.workspaceId, workspaceId), everyone("workflow"), isNull(workflows.archivedAt)))
    : [];
  const workflow = workflowIds.find((id) => !found.some((w) => w.id === id && w.def.trigger.field.type !== "chat"));
  return (
    workflow &&
    `powers.startWorkflows names ${workflow}, which is no workflow a page can start: give ids of workflows_list open to everyone, never a Private one, and none that opens a chat`
  );
}

/** Why a page can't turn these on and off: one isn't a trigger or an agent of the workspace open to everyone. */
async function notSwitchable(db: Db, workspaceId: string, on: Switched): Promise<string | undefined> {
  const found = await db
    .select({ id: triggers.id, agentId: triggers.agentId })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(switchable(workspaceId, on));
  const trigger = on.triggers?.find((id) => !found.some((t) => t.id === id));
  if (trigger)
    return `powers.switchTriggers.triggers names ${trigger}, which is no trigger of this workspace open to everyone: give ids of triggers_list, never a private one`;
  const agent = on.agents?.find((id) => !found.some((t) => t.agentId === id));
  return (
    agent &&
    `powers.switchTriggers.agents names ${agent}, which is no agent of this workspace open to everyone with a trigger: give ids of agents_list, never a private one`
  );
}

export function buildPageTool(app: PlatformApp, job: JobIdentity, input: unknown, approvedBy: string | undefined): Promise<ToolResult> {
  const { artifactId, title, powers, changes } = input as z.infer<typeof BuildInput>;
  return inSpan(traces, "pages.build", { "dispand.job.id": job.runId }, errorKind, async () => {
    const result = await app.db.transaction(async (tx): Promise<ToolResult> => {
      const found = await pageCode(tx, job, artifactId);
      if ("refused" in found) return { ok: false, error: found.refused };
      if (!approvedBy) return { ok: false, error: "Nobody approved this page: propose it again" };
      // A page that uses permissions stands only on the approval of someone who holds them all now, read in this transaction.
      if (!(await holdsAll(tx, job.workspaceId, approvedBy, pagePermissions(powers))))
        return { ok: false, error: "Only someone who may do what this page does approves it: propose it again to one of them" };
      const { workspaceId, agentId } = job;
      // To name a table only managers open is a manager's act: its approver's.
      const hidden = await hiddenTables(tx, { type: "user", userId: approvedBy, workspaceId }, tableIdsOf(powers));
      if (hidden.size > 0) return { ok: false, error: sentence(say("data.table.managersOnlyPage")) };
      if (changes) return changePage(tx, job, { ...changes, workspaceId, code: found.code, powers, agentId, approvedBy });
      return { ok: true, output: await buildPage(tx, { workspaceId, title, code: found.code, powers, agentId, approvedBy, ownerId: job.ownerId }) };
    });
    // A new version withdrew the requests of the page that still waited (`addVersion`): the Inbox counts again.
    if (changes && result.ok) app.engine.questionChanged(job.workspaceId);
    return result;
  });
}

/** Tells the open chat that the page its card proposed is made, once the proposal says so: the card then opens it. */
export async function tellPageMade(app: PlatformApp, proposalId: string): Promise<void> {
  const [asked] = await app.db
    .select({ q: questions, step: stepRuns })
    .from(questions)
    .leftJoin(stepRuns, eq(stepRuns.id, questions.stepRunId))
    .where(eq(questions.proposalId, proposalId));
  if (asked?.q.runId) app.engine.settled([{ type: "question", question: questionView(runBound(asked.q), asked.step) }]);
}

/** Makes a page of what a person approved, open to the workspace, in its pages and their own sidebar. Its owner is the Job's person. */
export async function buildPage(
  tx: Tx,
  page: { workspaceId: string; title: string; code: string; powers: Powers; agentId: string; approvedBy: string; ownerId?: string },
) {
  const { workspaceId, title, code, powers, agentId, approvedBy, ownerId } = page;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dispand:pages:${workspaceId}`}))`);
  const [n] = await tx
    .select({ n: count() })
    .from(pages)
    .where(and(isBuilt, eq(pages.workspaceId, workspaceId)));
  if (n!.n >= MAX_PAGES) throw new ORPCError("BAD_REQUEST", message("pages.tooMany", { max: MAX_PAGES }));
  const id = newId("page");
  await tx.insert(pages).values({ id, workspaceId, title, ownerId, access: "workspace" });
  await tx.insert(pageVersions).values({ pageId: id, version: 1, code, powers, agentId, approvedBy });
  await tx.insert(pagePins).values({ pageId: id, userId: approvedBy });
  return { id, title };
}

/** Makes what a person approved the page's next version, if it is still at the one that was changed (`version`). */
async function changePage(
  tx: Tx,
  job: JobIdentity,
  page: { pageId: string; version: number; workspaceId: string; code: string; powers: Powers; agentId: string; approvedBy: string },
): Promise<ToolResult> {
  const { pageId, workspaceId, code, powers, agentId, approvedBy } = page;
  // As whoever approved it: it changes the page only while they may still edit it.
  const now = await holdPage(tx, workspaceId, pageId, { db: tx, ownerId: job.ownerId, job, approvedBy });
  if (!now) return { ok: false, error: "The page was deleted since: propose it as a new one if the person still wants it" };
  if (now.version !== page.version) return { ok: false, error: CHANGED_SINCE };
  await addVersion(tx, workspaceId, { pageId, version: now.version + 1, code, powers, agentId, approvedBy });
  return { ok: true, output: { id: pageId, title: now.title } };
}
