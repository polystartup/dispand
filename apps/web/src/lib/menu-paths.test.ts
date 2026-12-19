import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const src = join(import.meta.dirname, "..");
const catalogs = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? catalogs(join(dir, e.name)) : e.name.endsWith(".json") ? [join(dir, e.name)] : [],
  );

// The account menu lists Plugins, Harnesses, Spending…: there is no "Settings" page to name in a path.
test("no message sends people to a Settings page that the menu doesn't have", () => {
  const files = [...catalogs(join(src, "locales")), ...catalogs(join(src, "../../../packages/domain/src/messages"))];
  expect(files.length).toBeGreaterThan(40);
  const offenders = files.filter((file) => /(Settings|Réglages|Paramètres) ?[→›]/.test(readFileSync(file, "utf8")));
  expect(offenders).toEqual([]);
});
