import { call, ORPCError } from "@orpc/server";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { pages, pageVersions } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { memberProcedure, validationKey } from "../rpc/context.ts";
import { powerOf } from "./powers.ts";

/**
 * A call the code of a built page makes, as the person who has it open: only one that the version
 * they were given declares, on the tables it declares, and only while that version is the page's.
 * The procedure behind it then runs with that person's own rights, so a page never gives one.
 */
export const use = memberProcedure
  .input(z.object({ id: z.string(), version: z.number().int(), call: z.string().max(64), input: z.record(z.string(), z.unknown()) }))
  .handler(async ({ input, context }): Promise<unknown> => {
    const { db, access } = context;
    // Loaded here: the tools are read from the router, which holds this procedure.
    const [{ PLATFORM_TOOLS, procedureOf }, { router }] = await Promise.all([import("../platform/tools.ts"), import("../rpc/router.ts")]);
    const [latest] = await db
      .select({ version: pageVersions.version, powers: pageVersions.powers })
      .from(pageVersions)
      .innerJoin(pages, eq(pages.id, pageVersions.pageId))
      .where(and(eq(pages.id, input.id), eq(pages.workspaceId, access.workspaceId)))
      .orderBy(desc(pageVersions.version))
      .limit(1);
    if (!latest) throw new ORPCError("NOT_FOUND", message("pages.notFound"));
    if (latest.version !== input.version) throw new ORPCError("CONFLICT", message("pages.newVersion"));
    const notAllowed = () => new ORPCError("FORBIDDEN", message("pages.notAllowed"));
    const power = powerOf(input.call);
    const scope = power && latest.powers[power];
    const tool = PLATFORM_TOOLS.find((t) => t.name === input.call);
    if (!scope || !tool) throw notAllowed();
    const parsed = tool.input.safeParse(input.input);
    if (!parsed.success) {
      const { key, values } = validationKey(parsed.error.issues[0] as Parameters<typeof validationKey>[0]);
      throw new ORPCError("BAD_REQUEST", message(key, values));
    }
    const touched = await tool.tables(db, access.workspaceId, parsed.data);
    // A table that is gone and one the page doesn't declare: the same answer.
    if (touched.some((id) => id === null || (scope !== "all" && !scope.includes(id)))) throw notAllowed();
    const output: unknown = await call(procedureOf(router, tool.path) as never, parsed.data as never, {
      context: context as never,
      path: tool.path.split("."),
    });
    return tool.filter ? tool.filter(output, scope) : output;
  });
