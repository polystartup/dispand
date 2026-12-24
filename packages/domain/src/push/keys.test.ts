import { onTestFinished, expect, test } from "vitest";
import { setTenancy, shared } from "../db/scope.ts";
import { testDb } from "../runners/test-support.ts";
import { adoptsPushKeys } from "./keys.ts";

test("an install takes an archive's notification keys only when it holds one organization, as it does by default", async () => {
  const db = await testDb();
  onTestFinished(() => setTenancy(db, shared));
  expect(adoptsPushKeys(db)).toBe(true);
  setTenancy(db, { ...shared, severalOrganizations: true });
  expect(adoptsPushKeys(db)).toBe(false);
});
