// @module-tag long-running
import { readdirSync, readFileSync } from "node:fs";
import { getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { expect, test } from "vitest";
import * as schema from "../db/schema.ts";
import { KINDS } from "./format.ts";
import { type Place, TABLES } from "./tables.ts";

/** The tables a source declares, and how many times it calls `pgTable`: a call whose name isn't written there is one too many. */
function declaredIn(source: string): { names: string[]; calls: number } {
  return { names: [...source.matchAll(/\bpgTable\(\s*"([^"]+)"/g)].map((m) => m[1]!), calls: [...source.matchAll(/\bpgTable\w*\(/g)].length };
}
const missing = (declared: string[]) => declared.filter((name) => !Object.hasOwn(TABLES, name));

test("every table the schema declares has its place in the map, and the map names no other", () => {
  const folder = new URL("../db/", import.meta.url);
  const sources = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
  const found = sources.map((name) => declaredIn(readFileSync(new URL(name, folder), "utf8")));
  const declared = found.flatMap((f) => f.names);
  expect(declared.length).toBe(found.reduce((n, f) => n + f.calls, 0));
  // What the sources say is what the database is made from.
  const made = Object.values(schema).flatMap((value) => (is(value, PgTable) ? [getTableName(value)] : []));
  expect(declared.toSorted()).toEqual(made.toSorted());

  expect(
    missing(declared),
    `a table without its place: give it one in TABLES (archive/tables.ts), carried or staying with why $(see docs/architecture/workspace-archive.md#adding-a-table-or-a-field)`,
  ).toEqual([]);
  expect(Object.keys(TABLES).filter((name) => !declared.includes(name))).toEqual([]);
  // One added later has none.
  expect(missing([...declared, ...declaredIn('export const later = pgTable(\n  "added_later",').names])).toEqual(["added_later"]);
});

test("a table in two places says what splits it, one that stays says why, and every kind comes from a table", () => {
  const places = Object.entries(TABLES);
  const split = places.filter(([, to]) => to.length > 1);
  expect(split.map(([name]) => name).sort()).toEqual(["events", "fields", "memories", "pages", "spending_limits", "tables", "workflow_versions", "workflows"]);
  for (const [name, to] of split) {
    expect(new Set(to.map((p) => p.to)).size, name).toBe(to.length);
    for (const place of to) expect("which" in place && place.which, name).toBeTruthy();
  }
  for (const [name, [place]] of places) if (place?.to === "stays") expect(place.because.length, name).toBeGreaterThan(20);
  const kinds = places.flatMap(([, to]) => to.flatMap((p) => ("as" in p && p.as !== "manifest" ? p.as : [])));
  // A long text is of whichever record names it; an older file's `assertions` are read and dropped.
  expect([...new Set(kinds), "texts", "assertions"].sort()).toEqual([...KINDS].sort());
});

test("the document lists each table where the map puts it", () => {
  const text = readFileSync(new URL("../../../../docs/architecture/workspace-archive.md", import.meta.url), "utf8");
  const section = text.split("## Where each table goes\n")[1]!.split("\n## ")[0]!;
  const HEADS: Record<Place["to"], string> = {
    format: "- **Format",
    setup: "- **Setup",
    history: "- **History and private records",
    install: "- **Bound to the install",
    stays: "- **Stay",
  };
  for (const [to, head] of Object.entries(HEADS)) {
    const item = section.split(`\n${head}`)[1]!.split("\n- **")[0]!;
    const named = new Set([...item.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!).filter((name) => Object.hasOwn(TABLES, name)));
    const placed = Object.entries(TABLES).flatMap(([name, places]) => (places.some((p) => p.to === to) ? [name] : []));
    expect(
      [...named].sort(),
      `${to}: list each table where TABLES puts it, in "Where each table goes" $(see docs/architecture/workspace-archive.md#adding-a-table-or-a-field)`,
    ).toEqual(placed.sort());
  }
});
