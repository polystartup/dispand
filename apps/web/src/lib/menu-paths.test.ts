import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const src = join(import.meta.dirname, "..");
const root = join(src, "../../..");
const walk = (dir: string, keep: (name: string) => boolean): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name === "node_modules" ? [] : e.isDirectory() ? walk(join(dir, e.name), keep) : keep(e.name) ? [join(dir, e.name)] : [],
  );
const json = (name: string) => name.endsWith(".json");
const code = (name: string) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name);

// A path through a Settings page, or "in Settings", "(Settings)", "Settings, Memory", "the image Settings names".
const SETTINGS_PLACE =
  /(?:Settings|Réglages|Paramètres) ?[→›]|\b(?:Settings|Réglages|Paramètres), \p{Lu}|\b(?:in|on|from|open) (?:the )?(?:Settings|Réglages|Paramètres)\b|\((?:Settings|Réglages|Paramètres)\)|\bSettings (?:names|shows)\b|\brunner settings\b|\bparamètres du runner\b/u;

// The account menu lists Plugins, Harnesses, Spending…: there is no "Settings" page to name. What people
// and agents read is checked: message catalogs, the strings of the domain and the runner (tool
// descriptions, refusals), the platform skill, and the guides. Code comments and design docs are not.
test("no message, agent text or guide sends people to a Settings page that the menu doesn't have", () => {
  const catalogs = [...walk(join(src, "locales"), json), ...walk(join(root, "packages/domain/src/messages"), json)];
  expect(catalogs.length).toBeGreaterThan(40);
  const files = [
    ...catalogs,
    ...walk(join(root, "packages/domain/src"), code),
    ...walk(join(root, "apps/runner/src"), code),
    ...walk(join(root, "packages/domain/src/assistant/skill"), (name) => name.endsWith(".md")),
    ...walk(join(root, "docs/services"), (name) => name.endsWith(".md")),
    ...walk(join(root, "deploy"), (name) => name === "README.md"),
    join(root, "apps/runner/README.md"),
  ];
  expect(files.length).toBeGreaterThan(1000);
  const offenders = files.flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line, i) =>
        (/\.tsx?$/.test(file) && /^\s*(?:\/\/|\/?\*)/.test(line)) || !SETTINGS_PLACE.test(line) ? [] : [`${file.slice(root.length + 1)}:${i + 1}`],
      ),
  );
  expect(offenders).toEqual([]);
});
