// @vitest-environment jsdom
import { beforeEach, expect, test } from "vitest";
import { dropAllEdits, dropEdits, keepEdits, loadEdits, parseRecipients, sameAs } from "./draft-edits.ts";

beforeEach(() => localStorage.clear());
const fields = { to: "a@example.com", cc: "", bcc: "", subject: "S", body: "B" };

test("edits are kept per draft, the latest base wins, and dropping forgets only that draft's", () => {
  keepEdits("d1", 1, fields);
  keepEdits("d2", 3, { ...fields, subject: "Other" });
  expect(loadEdits("d1")).toMatchObject({ base: 1, fields });
  expect(loadEdits("d2")?.fields.subject).toBe("Other");
  dropEdits("d1");
  expect(loadEdits("d1")).toBeNull();
  expect(loadEdits("d2")).not.toBeNull();
  dropAllEdits();
  expect(loadEdits("d2")).toBeNull();
  expect(localStorage.length).toBe(0);
});

test("recipients are compared as lists, so spacing alone is no edit", () => {
  const content = { to: ["a@example.com", "b@example.com"], cc: [], bcc: [], subject: "S", body: "B\n" };
  expect(parseRecipients("a@example.com;b@example.com,\n")).toEqual(content.to);
  expect(sameAs({ ...fields, to: "a@example.com ,b@example.com", body: "B" }, content)).toBe(true);
  expect(sameAs({ ...fields, to: "a@example.com" }, content)).toBe(false);
});
