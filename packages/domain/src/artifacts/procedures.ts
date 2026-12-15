import { ORPCError } from "@orpc/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { ID } from "@dispand/runner-protocol";
import { artifacts as table } from "../db/schema.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { message } from "../messages/index.ts";
import { inReadableRun } from "../workspace/access.ts";
import { signedInProcedure } from "../rpc/context.ts";

// The chat fetches generated code when its reader opens the artifact.
// Not a tool: a Job shows artifacts with `artifact_show` and never reads them back this way.

const notFound = () => new ORPCError("NOT_FOUND", message("artifacts.notFound"));

/** The generated code of an artifact in a Job the reader can open. */
const get = signedInProcedure.input(z.object({ id: z.string().min(1).max(ID) })).handler(async ({ input, context }) => {
  // The artifact's run, under SYSTEM: the reader then enters that run as any other.
  const [made] = await inScope(SYSTEM, () => context.db.select({ runId: table.runId }).from(table).where(eq(table.id, input.id)));
  return inReadableRun(
    context,
    made?.runId,
    async () => {
      const [row] = await context.db
        .select({
          id: table.id,
          runId: table.runId,
          title: table.title,
          format: table.format,
          code: table.code,
          replaces: table.replaces,
          createdAt: table.createdAt,
        })
        .from(table)
        .where(eq(table.id, input.id));
      if (!row) throw notFound();
      return row;
    },
    notFound,
  );
});

export const artifacts = { get };
