import { ORPCError } from "@orpc/server";
import { and, count, desc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { ID } from "@dispand/runner-protocol";
import type { Db, Tx } from "../db/client.ts";
import { agents, artifacts, fields, pagePins, pages, pageVersions, questions, stepRuns, tables, triggers, workflows, workflowVersions } from "../db/schema.ts";
import { questionView, runBound } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { errorKind } from "../log.ts";
import { message } from "../messages/index.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "../platform/call.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import { JOB } from "../triggers/model.ts";
import { declared, PAGE_POWERS, type PageShown, Powers } from "./powers.ts";
import { MAX_PAGES, PageTitle } from "./procedures.ts";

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

/** The versions of a page that are kept, its latest included. */
export const KEPT_VERSIONS = 20;

export const ReadPageInput = z.strictObject({ id: z.string().max(ID).describe("The page's id, from pages_list") });

/** The pages agents built in the workspace, at their latest version. */
const latest = (db: Db | Tx, workspaceId: string) =>
  db
    .selectDistinctOn([pages.id], { id: pages.id, title: pages.title, version: pageVersions.version, code: pageVersions.code, powers: pageVersions.powers })
    .from(pages)
    .innerJoin(pageVersions, eq(pageVersions.pageId, pages.id))
    .where(and(isNull(pages.ownerId), eq(pages.workspaceId, workspaceId)))
    .orderBy(pages.id, desc(pageVersions.version))
    .as("latest");

/** `pages_list`: a person's own pages, of widgets, aren't told. */
export function listPagesTool(app: PlatformApp, job: JobIdentity): Promise<ToolResult> {
  return inSpan(traces, "pages.tool_list", { "dispand.job.id": job.runId }, errorKind, async () => {
    const l = latest(app.db, job.workspaceId);
    return { ok: true, output: await app.db.select({ id: l.id, title: l.title, version: l.version }).from(l).orderBy(l.title, l.id) };
  });
}

/** `pages_get`: a page with its code and powers, for the agent that is to change it. */
export function readPageTool(app: PlatformApp, job: JobIdentity, input: unknown): Promise<ToolResult> {
  return inSpan(traces, "pages.tool_get", { "dispand.job.id": job.runId }, errorKind, async () => {
    const l = latest(app.db, job.workspaceId);
    const [page] = await app.db
      .select()
      .from(l)
      .where(eq(l.id, (input as z.infer<typeof ReadPageInput>).id));
    return page ? { ok: true, output: page } : { ok: false, error: NO_PAGE };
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
  const l = latest(app.db, job.workspaceId);
  if (changes) {
    const [now] = await app.db.select({ version: l.version }).from(l).where(eq(l.id, changes.pageId));
    if (!now) return NO_PAGE;
    if (now.version !== changes.version) return CHANGED_SINCE;
  }
  const { startAgents = [], startWorkflows = [], ...onTables } = powers;
  const named = Object.values(onTables).flatMap((on) => (Array.isArray(on) ? on : []));
  const known = named.length
    ? await app.db
        .select({ id: tables.id })
        .from(tables)
        .where(and(inArray(tables.id, named), eq(tables.workspaceId, job.workspaceId)))
    : [];
  const missing = named.find((id) => !known.some((table) => table.id === id));
  if (missing) return `powers names ${missing}, which is no table of this workspace: make its tables first, and give the ids they have`;
  const unstartable = await notStartable(app.db, job.workspaceId, startAgents, startWorkflows);
  if (unstartable) return unstartable;
  const { deleteRows } = powers;
  if (Array.isArray(deleteRows)) {
    const referring = await app.db
      .select({ id: tables.id })
      .from(fields)
      .innerJoin(tables, eq(tables.id, fields.tableId))
      .where(and(inArray(fields.referencesTableId, deleteRows), eq(tables.workspaceId, job.workspaceId)));
    // Which one isn't said: the agent may not work on that table.
    if (referring.some((table) => !deleteRows.includes(table.id)))
      return "Deleting these rows clears the cells of another table that name them: add to powers.deleteRows each table with a reference field to one of these (look at your other tables with tables_get, and ask the person when you find none)";
  }
  const starts = await startedBy(app.db, job.workspaceId, powers);
  return starts.length ? { starts } : undefined;
}

/** Why a page can't start one of these: it isn't there, or it opens a chat, which a page has no place for. */
async function notStartable(db: Db, workspaceId: string, triggerIds: string[], workflowIds: string[]): Promise<string | undefined> {
  const buttons = triggerIds.length
    ? await db
        .select({ id: triggers.id })
        .from(triggers)
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(and(inArray(triggers.id, triggerIds), eq(agents.workspaceId, workspaceId), sql`${triggers.config}->>'placement' = 'button'`))
    : [];
  const trigger = triggerIds.find((id) => !buttons.some((b) => b.id === id));
  if (trigger) return `powers.startAgents names ${trigger}, which is no button of an agent: give ids of triggers of kind manual, with placement button`;
  const found = workflowIds.length
    ? await db
        .select({ id: workflows.id, def: workflowVersions.def })
        .from(workflows)
        .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
        .where(and(inArray(workflows.id, workflowIds), eq(workflows.workspaceId, workspaceId), isNull(workflows.archivedAt)))
    : [];
  const workflow = workflowIds.find((id) => !found.some((w) => w.id === id && w.def.trigger.field.type !== "chat"));
  return workflow && `powers.startWorkflows names ${workflow}, which is no workflow a page can start: give ids of workflows_list, and none that opens a chat`;
}

/** The agents whose triggers, turned on now, wait for a change of rows these powers can make. */
async function startedBy(db: Db, workspaceId: string, powers: Powers): Promise<PageShown["starts"]> {
  const makes = (tableId: string, operations: string[]) =>
    declared(powers).some((power) => {
      const entry = PAGE_POWERS[power];
      const on = powers[power];
      return "fires" in entry && entry.fires.some((o) => operations.includes(o)) && (on === "all" || (Array.isArray(on) && on.includes(tableId)));
    });
  const waiting = await db
    .select({ agentId: triggers.agentId, config: triggers.config })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(eq(agents.workspaceId, workspaceId), eq(triggers.enabled, true), sql`${triggers.config}->>'kind' = 'primitive'`));
  const starts = new Map<string, Set<string>>();
  for (const { agentId, config } of waiting)
    if (config.kind === "primitive" && config.tableId !== JOB && makes(config.tableId, config.operations))
      starts.set(agentId, (starts.get(agentId) ?? new Set()).add(config.tableId));
  return [...starts].map(([agentId, on]) => ({ agentId, tableIds: [...on] }));
}

export function buildPageTool(app: PlatformApp, job: JobIdentity, input: unknown, approvedBy: string | undefined): Promise<ToolResult> {
  const { artifactId, title, powers, changes } = input as z.infer<typeof BuildInput>;
  return inSpan(traces, "pages.build", { "dispand.job.id": job.runId }, errorKind, () =>
    app.db.transaction(async (tx): Promise<ToolResult> => {
      const found = await pageCode(tx, job, artifactId);
      if ("refused" in found) return { ok: false, error: found.refused };
      if (!approvedBy) return { ok: false, error: "Nobody approved this page: propose it again" };
      const { workspaceId, agentId } = job;
      if (changes) return changePage(tx, { ...changes, workspaceId, code: found.code, powers, agentId, approvedBy });
      return { ok: true, output: await buildPage(tx, { workspaceId, title, code: found.code, powers, agentId, approvedBy }) };
    }),
  );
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

/** Makes a page of what a person approved, in the workspace's pages and their own sidebar. */
export async function buildPage(tx: Tx, page: { workspaceId: string; title: string; code: string; powers: Powers; agentId: string; approvedBy: string }) {
  const { workspaceId, title, code, powers, agentId, approvedBy } = page;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dispand:pages:${workspaceId}`}))`);
  const [n] = await tx
    .select({ n: count() })
    .from(pages)
    .where(and(isNull(pages.ownerId), eq(pages.workspaceId, workspaceId)));
  if (n!.n >= MAX_PAGES) throw new ORPCError("BAD_REQUEST", message("pages.tooMany", { max: MAX_PAGES }));
  const id = newId("page");
  await tx.insert(pages).values({ id, workspaceId, title });
  await tx.insert(pageVersions).values({ pageId: id, version: 1, code, powers, agentId, approvedBy });
  await tx.insert(pagePins).values({ pageId: id, userId: approvedBy });
  return { id, title };
}

/** Makes what a person approved the page's next version, if it is still at the one that was changed (`version`). */
async function changePage(
  tx: Tx,
  page: { pageId: string; version: number; workspaceId: string; code: string; powers: Powers; agentId: string; approvedBy: string },
): Promise<ToolResult> {
  const { pageId: id, workspaceId, code, powers, agentId, approvedBy } = page;
  // One change at a time: the page's row is held until this one is in.
  const [row] = await tx
    .select({ title: pages.title })
    .from(pages)
    .where(and(eq(pages.id, id), isNull(pages.ownerId), eq(pages.workspaceId, workspaceId)))
    .for("update");
  if (!row) return { ok: false, error: "The page was deleted since: propose it as a new one if the person still wants it" };
  const [now] = await tx
    .select({ version: pageVersions.version })
    .from(pageVersions)
    .where(eq(pageVersions.pageId, id))
    .orderBy(desc(pageVersions.version))
    .limit(1);
  if (now!.version !== page.version) return { ok: false, error: CHANGED_SINCE };
  const version = page.version + 1;
  await tx.insert(pageVersions).values({ pageId: id, version, code, powers, agentId, approvedBy });
  await tx.delete(pageVersions).where(and(eq(pageVersions.pageId, id), lte(pageVersions.version, version - KEPT_VERSIONS)));
  return { ok: true, output: { id, title: row.title } };
}
