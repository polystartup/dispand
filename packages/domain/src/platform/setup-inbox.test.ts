import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { ownerContext } from "../runners/test-support.ts";
import { setupCards } from "./setup-inbox.ts";

test("the bell's count finds its person's setup cards through their own index, never by reading every message of their conversations", async () => {
  const { db, ownerId, workspaceId } = await ownerContext();
  const plan = await db.transaction(async (tx) => {
    // On empty tables a scan costs less than any index: the plan is read as it would be with many messages.
    await tx.execute(sql`set local enable_seqscan = off`);
    return tx.execute(sql`explain ${setupCards(tx, ownerId, workspaceId)}`);
  });
  expect(JSON.stringify(plan)).toContain("messages_setup_card_idx");
});
