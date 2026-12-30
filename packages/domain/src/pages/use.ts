import { call, ORPCError } from "@orpc/server";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { accessible, type Caller } from "../access/check.ts";
import type { AuditDetails } from "../audit/model.ts";
import { type AuditEntry, calledBy, recordAudit, recordAuditAfter } from "../audit/record.ts";
import { auditResource } from "../audit/resource.ts";
import type { Db, Tx } from "../db/client.ts";
import { pages, pageVersions } from "../db/schema.ts";
import { readerOwnsNot } from "./built.ts";
import { hiddenTables, reachOf, tableCaller } from "../data/table-access.ts";
import { message } from "../messages/index.ts";
import type { PlatformTool } from "../platform/tools.ts";
import { readerProcedure, validationKey } from "../rpc/context.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import { triggerReader } from "../triggers/access.ts";
import { permissionOf, powerOf, tableIdsOf } from "./powers.ts";
import { can } from "../workspace/permissions.ts";

type Call = Pick<PlatformTool, "name" | "path" | "input" | "tables" | "filter" | "write" | "grant">;

/** A call that starts what `key` names, with nothing else a person may choose in the app (a model, a skill). `tables`: what its power must name. */
const starting = (name: string, path: string, key: string): Call => ({
  name,
  path,
  input: z.strictObject({ [key]: z.string().max(64) }),
  tables: async (_db, _workspaceId, input) => [(input as Record<string, string>)[key]!],
  write: true,
});

/** What a page starts, with the procedures of the app's own buttons: no tool of an agent's, which starts no Job but by asking another agent. */
export const START_CALLS: Call[] = [starting("jobs_start", "jobs.start", "triggerId"), starting("runs_start", "runs.start", "workflowId")];

/**
 * A call the code of a built page makes, as the person who has it open: only one that the version
 * they were given declares, on the tables it declares, and only while that version is the page's.
 * The procedure behind it then runs with that person's own rights, so a page never gives one.
 * A call that changes something leaves one `page.used` Audit row, a refused or failed one included:
 * who, on which page, and what it changed, by id. The procedure writes it in the transaction that makes
 * the change (`auditCall`), so a change never stands without it; a refused or failed call changed
 * nothing, and its row is written after it.
 */
export const use = readerProcedure
  .input(
    z.object({
      id: z.string(),
      version: z.number().int(),
      call: z.string().max(64),
      input: z.record(z.string(), z.unknown()),
      // The app's word that its person clicked in the page (`clickedOnly`): an act needs it, so an app that doesn't check can't make one.
      clicked: z.literal(true).optional(),
    }),
  )
  .handler(async ({ input, context }): Promise<unknown> => {
    const { db, access } = context;
    // Loaded here: the tools are read from the router, which holds this procedure.
    const [{ PLATFORM_TOOLS, procedureOf }, { router }, { PAGE_READS }, { PAGE_ACTS }] = await Promise.all([
      import("../platform/tools.ts"),
      import("../rpc/router.ts"),
      import("./reads.ts"),
      import("./acts.ts"),
    ]);
    const [latest] = await latestOf(db, input.id, access.workspaceId, triggerReader(context), access.role === "reader");
    // One that names a table the person may not open answers them as if it weren't there.
    if (!latest || (await hiddenTables(db, tableCaller(context), tableIdsOf(latest.powers))).size > 0)
      throw new ORPCError("NOT_FOUND", message("pages.notFound"));
    // An act of a page in Dispand itself (`acts.ts`) is no agent's tool.
    const act = PAGE_ACTS.find((a) => a.name === input.call);
    // A read of Dispand itself answers what a page may hold of it, not what a tool of the same name gives an agent.
    const read = act ? undefined : PAGE_READS.find((r) => r.name === input.call);
    const tool: Call | undefined = act || read ? undefined : [...START_CALLS, ...PLATFORM_TOOLS].find((t) => t.name === input.call);
    const changes = !!act || (!!tool && !!(tool.write || tool.grant));
    // `jobId`: the Job or the run it started.
    const entry = (result: "ok" | "refused" | "failed", changed: AuditDetails = {}, jobId: string | null = null): AuditEntry => ({
      ...calledBy(context),
      jobId,
      action: "page.used",
      resource: { type: "page", id: input.id },
      result,
      details: { tool: act?.name ?? tool!.name, ...changed },
    });
    // Its ok row is written: a failure after it (a start's first steps, once its run committed) gets no second row.
    let written = false;
    try {
      if (latest.version !== input.version) throw new ORPCError("CONFLICT", message("pages.newVersion"));
      const notAllowed = () => new ORPCError("FORBIDDEN", message("pages.notAllowed"));
      const power = powerOf(input.call);
      const given = power && latest.powers[power];
      if (!given || !(tool || act || read)) throw notAllowed();
      // A power that uses a permission goes through only for an opener who holds it now, read at each call; every other power
      // runs with a member's reach, whoever opens the page.
      const needs = permissionOf(power);
      if (needs && !(await can(db, access.workspaceId, context.actorId, needs))) throw new ORPCError("FORBIDDEN", message("pages.managersOnly"));
      const { role } = access;
      if (act) {
        const parsedAct = act.input.safeParse(input.input);
        if (!parsedAct.success) {
          const { key, values } = validationKey(parsedAct.error.issues[0] as Parameters<typeof validationKey>[0]);
          throw new ORPCError("BAD_REQUEST", message(key, values));
        }
        // A member's act: a person who only reads the workspace is told so.
        if (role === "reader") throw new ORPCError("FORBIDDEN", message("workspace.readOnly"));
        if (!input.clicked) throw new ORPCError("FORBIDDEN", message("pages.needsClick"));
        // Its row is written in the transaction that makes the change: once that commits (`committed`), what fails after it
        // (reading back what changed) gets no second row.
        const ok = (tx: Tx, jobId: string | null, changed: AuditDetails = {}) => recordAudit(tx, entry("ok", changed, jobId));
        const committed = () => {
          written = true;
        };
        // A new version or a deletion takes the page's row for update (`holdPage`): one waits for the act, or the act sees it and is refused.
        // Its version read in a statement of its own, after the lock: one that waited for it sees what committed meanwhile.
        const hold = async (tx: Tx) => {
          const page = and(eq(pages.id, input.id), eq(pages.workspaceId, access.workspaceId));
          const [held] = await tx.select({ id: pages.id }).from(pages).where(page).for("share");
          const [now] = held ? await latestOf(tx, input.id, access.workspaceId, triggerReader(context), access.role === "reader") : [];
          if (!now) throw new ORPCError("NOT_FOUND", message("pages.notFound"));
          if (now.version !== input.version) throw new ORPCError("CONFLICT", message("pages.newVersion"));
        };
        const actor = { ...context, access: { ...access, role }, given };
        // Its own span, as a read's: the call's name, never what it was given.
        return await inSpan(tracer("pages"), "page.act", { "dispand.page.call": act.name }, errorKind, () =>
          act.act(actor, parsedAct.data as never, { id: input.id, version: input.version, hold, ok, committed }),
        );
      }
      if (read) {
        const parsedRead = read.input.safeParse(input.input);
        if (!parsedRead.success) {
          const { key, values } = validationKey(parsedRead.error.issues[0] as Parameters<typeof validationKey>[0]);
          throw new ORPCError("BAD_REQUEST", message(key, values));
        }
        // A member's read: a person who only reads the workspace is told so.
        if (role === "reader") throw new ORPCError("FORBIDDEN", message("workspace.readOnly"));
        const reader = { db, secrets: context.secrets, actorId: context.actorId, access: { ...access, role }, given, pageId: input.id };
        // Its own span, as a procedure's call is: the call's name, never what it was given or answers.
        return await inSpan(tracer("pages"), "page.read", { "dispand.page.call": read.name }, errorKind, async () =>
          read.output.parse(await read.read(reader, parsedRead.data as never)),
        );
      }
      if (!tool) throw notAllowed();
      // Creating tables names none of them; past reads and acts, a power names tables.
      const scope = given === true ? [] : (given as string[] | "all");
      const starts = START_CALLS.includes(tool);
      // By the procedure's own input, never the tool's stricter one (`strictInput`): a published page may send fields it ignores.
      const own = starts ? undefined : procedureOf(router, tool.path)["~orpc"].inputSchema;
      const parsed = (own ?? tool.input).safeParse(input.input);
      if (!parsed.success) {
        const { key, values } = validationKey(parsed.error.issues[0] as Parameters<typeof validationKey>[0]);
        throw new ORPCError("BAD_REQUEST", message(key, values));
      }
      const touched = await tool.tables(db, access.workspaceId, parsed.data);
      // A table that is gone, one the page doesn't declare and one the person may not open: the same answer. What a start names is no table.
      const { within, known } = await reachOf(db, tableCaller(context), scope, touched);
      if (!within || !(known || starts)) throw notAllowed();
      // `id`: what the change made or changed, a start's run.
      const auditCall = async (tx: Tx, id?: string) => {
        await recordAudit(tx, starts ? entry("ok", {}, id ?? null) : entry("ok", changedBy(tool as PlatformTool, parsed.data, id, touched[0])));
        written = true;
      };
      const output: unknown = await call(procedureOf(router, tool.path) as never, parsed.data as never, {
        // Its tables go along: what the call writes beyond them (a delete's cleared references) is checked as it writes.
        context: { ...context, fromPage: input.id, pageTables: scope, ...(changes ? { auditCall } : {}) } as never,
        path: tool.path.split("."),
      });
      if (starts) return { id: (output as { runId: string }).runId };
      if (changes) return answerOf(tool.name, parsed.data, output);
      return tool.filter ? tool.filter(output, scope) : output;
    } catch (err) {
      if (changes && !written) await recordAuditAfter(db, entry(err instanceof ORPCError ? "refused" : "failed"));
      throw err;
    }
  });

/**
 * What a change answers: the id of what it made, changed or deleted, and how many cells a new type converts and
 * clears and files it deletes, as the rest may be data the page doesn't read. A table it made holds nothing else.
 */
function answerOf(name: string, input: unknown, output: unknown): unknown {
  if (name === "tables_create") return output;
  const { id, converted, cleared, files } = (output ?? {}) as { id?: string; converted?: number; cleared?: number; files?: number };
  return { id: id ?? (input as { id?: string }).id, converted, cleared, files };
}

/**
 * What a call that went through changed, by id (`made`: the id its procedure gave, of what it made or changed). Only
 * then: what the page's code sends may be any text, and the Audit holds none.
 */
export function changedBy(tool: PlatformTool, input: unknown, made: string | undefined, tableId: string | null | undefined): AuditDetails {
  const { type, id } = auditResource(tool, input, made === undefined ? undefined : { id: made });
  const { ids } = input as { ids?: string[] };
  return {
    ...(tableId ? { tableId } : type === "table" && id ? { tableId: id } : {}),
    ...(type === "row" && id ? { rowId: id } : {}),
    ...(ids ? { items: ids.length } : {}),
  };
}

/** A page's latest version, which is the page, with what it was approved for: none when `caller` may not open the page (a reader, as `pages.get` decides). */
const latestOf = (db: Db | Tx, id: string, workspaceId: string, caller: Caller, reader: boolean) =>
  db
    .select({ version: pageVersions.version, powers: pageVersions.powers })
    .from(pageVersions)
    .innerJoin(pages, eq(pages.id, pageVersions.pageId))
    .where(
      and(
        eq(pages.id, id),
        eq(pages.workspaceId, workspaceId),
        accessible("page", { ...caller, db }, "view"),
        reader ? readerOwnsNot(caller.ownerId) : undefined,
      ),
    )
    .orderBy(desc(pageVersions.version))
    .limit(1);

/** A failed read's kind for its span: an oRPC code, never the error's words. */
const errorKind = (err: unknown): string => (err instanceof ORPCError ? String(err.code) : "error");
