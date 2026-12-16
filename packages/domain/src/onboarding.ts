import { count, eq } from "drizzle-orm";
import { findAssistant } from "./agents/builtin.ts";
import { harnesses } from "./db/schema.ts";
import { memberProcedure } from "./rpc/context.ts";

/**
 * What first launch needs: the workspace's Stem, if it was made, and whether a harness exists for it to run on.
 * Until there is one, a new conversation starts with making it.
 */
const status = memberProcedure.handler(async ({ context }) => {
  const [assistant, [row]] = await Promise.all([
    findAssistant(context.db, context.access.workspaceId),
    context.db.select({ n: count() }).from(harnesses).where(eq(harnesses.workspaceId, context.access.workspaceId)),
  ]);
  return { assistant: assistant && { agentId: assistant.agentId }, hasHarness: (row?.n ?? 0) > 0 };
});

export const onboarding = { status };
