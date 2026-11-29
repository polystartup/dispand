import { eq, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { testDb } from "../runners/test-support.ts";
import { prepared } from "./prepared.ts";
import { organizations } from "./schema.ts";

test("a prepared statement is built once, and runs with each call's values on the caller's session, its transaction included", async () => {
  const db = await testDb();
  let builds = 0;
  const named = prepared("test.organization", (on) => {
    builds += 1;
    return on
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, sql.placeholder("id")));
  });
  await db.insert(organizations).values({ id: "org_a" });
  expect(await named(db, { id: "org_a" })).toEqual([{ id: "org_a" }]);
  expect(await named(db, { id: "org_b" })).toEqual([]);
  // Inside a transaction, it sees the transaction's own write (run elsewhere, it wouldn't, or would wait on it), which goes with its rollback.
  await expect(
    db.transaction(async (tx) => {
      await tx.insert(organizations).values({ id: "org_b" });
      expect(await named(tx, { id: "org_b" })).toEqual([{ id: "org_b" }]);
      throw new Error("rolled back");
    }),
  ).rejects.toThrow("rolled back");
  expect(await named(db, { id: "org_b" })).toEqual([]);
  expect(builds).toBe(1);
});
