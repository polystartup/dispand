import { ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { ID } from "@dispand/runner-protocol";
import { artifactConsents, artifacts as table, workspaces } from "../db/schema.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { message } from "../messages/index.ts";
import { inReadableRun } from "../workspace/access.ts";
import { refuseHeld } from "../workspace/gate.ts";
import { type InitialContext, notJob, signedInProcedure } from "../rpc/context.ts";

// The chat fetches generated code when its reader opens the artifact.
// Not a tool: a Job shows artifacts with `artifact_show` and never reads them back this way.

const notFound = () => new ORPCError("NOT_FOUND", message("artifacts.notFound"));

const One = z.object({ id: z.string().min(1).max(ID) });

/** `read`, of an artifact in a Job the reader can open. */
async function inReadableArtifact<T>(
  context: InitialContext & { ownerId: string },
  id: string,
  read: (run: { workspaceId: string }) => Promise<T>,
): Promise<T> {
  // The artifact's run, under SYSTEM: the reader then enters that run as any other.
  const [made] = await inScope(SYSTEM, () => context.db.select({ runId: table.runId }).from(table).where(eq(table.id, id)));
  return inReadableRun(context, made?.runId, read, notFound);
}

/** The generated code of an artifact in a Job the reader can open. */
const get = signedInProcedure.input(One).handler(({ input, context }) =>
  inReadableArtifact(context, input.id, async () => {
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
  }),
);

/** Whether the caller let this artifact run by itself: their own say, never a colleague's nor the conversation's person's. */
const consent = signedInProcedure
  .use(notJob)
  .input(One)
  .handler(({ input, context }) =>
    inReadableArtifact(context, input.id, async () => {
      const given = await context.db
        .select({ userId: artifactConsents.userId })
        .from(artifactConsents)
        .where(and(eq(artifactConsents.artifactId, input.id), eq(artifactConsents.userId, context.ownerId)));
      return given.length > 0;
    }),
  );

/** Gives it (Run) or takes it back (Stop), for the caller alone. */
const setConsent = signedInProcedure
  .use(notJob)
  .input(One.extend({ given: z.boolean() }))
  .handler(({ input, context }) =>
    inReadableArtifact(context, input.id, async (run) => {
      await refuseHeld(context.db, eq(workspaces.id, run.workspaceId));
      const own = { artifactId: input.id, userId: context.ownerId };
      if (input.given) await context.db.insert(artifactConsents).values(own).onConflictDoNothing();
      else await context.db.delete(artifactConsents).where(and(eq(artifactConsents.artifactId, own.artifactId), eq(artifactConsents.userId, own.userId)));
    }),
  );

export const artifacts = { get, consent, setConsent };
